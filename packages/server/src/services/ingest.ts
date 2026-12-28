import type { Database } from "bun:sqlite";
import { externalizePayloads, hasPayloadCatalog, payloadBatch } from "../db/payloads";
import type {
  IngestEvent,
  IngestBatchResponse,
  IngestSessionEvent,
  IngestTurnEvent,
  IngestMessageEvent,
  IngestToolResultEvent,
} from "@agent-tracker/shared";
import { isHiddenSessionTitle, parseClientId } from "@agent-tracker/shared";
import { costService } from "./cost";
import { enrichForkSessionMetadata, parseSessionMetadataJson } from "./fork";
import { ingestWithProvenance, type SourcedEvent, type AppliedIngestResult } from "./provenance";

/** 规范化有效 ISO 时间戳，非法值返回 null */
function validIsoTimestamp(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** 采集没取到模型名时的占位串，不是真实模型 */
export function isPlaceholderModel(model: string | null | undefined): boolean {
  const name = String(model || "").trim().toLowerCase();
  return !name || name === "unknown";
}

/** 将 sessions.model 按逗号拆成去重列表（大小写不敏感，保留首次写法，丢掉 unknown 占位） */
export function splitSessionModels(value: string | null | undefined): string[] {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const raw of String(value || "").split(",")) {
    const name = raw.trim();
    if (isPlaceholderModel(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(name);
  }
  return parts;
}

/** 合并已有 model 与新上报 model，去重后用 ", " 连接存储 */
export function mergeSessionModels(
  existing: string | null | undefined,
  incoming: string | null | undefined,
): string | null {
  const parts = splitSessionModels(
    [existing, incoming].filter((v) => v != null && String(v).trim() !== "").join(","),
  );
  return parts.length ? parts.join(", ") : null;
}

class IngestService {
  ingestBatch(db: Database, events: SourcedEvent[], source: "native" | "otlp" = "native"): AppliedIngestResult {
    const apply = (batch: SourcedEvent[]) => ingestWithProvenance(db, batch, source, rows => this.applyBatch(db, rows, source));
    try { return payloadBatch(db, () => apply(events)); }
    catch {
      // 月库提交失败时，按原有逐事件路径隔离错误并返回准确的事件下标。
      return apply(events);
    }
  }

  private applyBatch(db: Database, events: IngestEvent[], source: "native" | "otlp"): IngestBatchResponse {
    const result: IngestBatchResponse = { ingested: 0, errors: [] };

    const insertSessionStmt = db.query(`
      INSERT OR IGNORE INTO sessions
      (id, agent, title, provider, model, project_name, repo_url, branch, user_email, hostname, worktree, directory, parent_session_id, started_at, request_count, total_input_tokens, total_output_tokens, total_tokens, total_cost_usd, metadata)
      VALUES ($id, $agent, $title, $provider, $model, $project_name, $repo_url, $branch, $user_email, $hostname, $worktree, $directory, $parent_session_id, $started_at, 0, 0, 0, 0, 0, $metadata)
    `);

    const updateSessionStmt = db.query(`
      UPDATE sessions SET
        agent = COALESCE($agent, agent),
        title = CASE
          WHEN title IS NOT NULL AND TRIM(title) != '' THEN title
          ELSE COALESCE($title, title)
        END,
        provider = COALESCE($provider, provider),
        project_name = COALESCE($project_name, project_name),
        repo_url = COALESCE($repo_url, repo_url),
        branch = COALESCE($branch, branch),
        user_email = COALESCE($user_email, user_email),
        hostname = COALESCE($hostname, hostname),
        worktree = COALESCE($worktree, worktree),
        directory = COALESCE($directory, directory),
        parent_session_id = COALESCE($parent_session_id, parent_session_id),
        started_at = CASE
          WHEN $started_at IS NOT NULL AND $started_at < started_at THEN $started_at
          ELSE started_at
        END,
        metadata = COALESCE($metadata, metadata)
      WHERE id = $id
    `);

    const endSessionStmt = db.query(`
      UPDATE sessions SET
        ended_at = CASE
          WHEN $ended_at IS NOT NULL AND (ended_at IS NULL OR $ended_at > ended_at) THEN $ended_at
          ELSE ended_at
        END,
        request_count = CASE
          WHEN $request_count IS NOT NULL AND $request_count > request_count THEN $request_count
          ELSE request_count
        END
      WHERE id = $id
    `);

    const syncSessionTotalsStmt = db.query(`
      UPDATE sessions SET
        total_cost_usd = CASE WHEN $session_cost_usd IS NOT NULL AND $session_cost_usd > total_cost_usd THEN $session_cost_usd ELSE total_cost_usd END,
        total_input_tokens = CASE WHEN $session_input_tokens IS NOT NULL AND $session_input_tokens > total_input_tokens THEN $session_input_tokens ELSE total_input_tokens END,
        total_output_tokens = CASE WHEN $session_output_tokens IS NOT NULL AND $session_output_tokens > total_output_tokens THEN $session_output_tokens ELSE total_output_tokens END,
        total_tokens = CASE WHEN $session_total_tokens IS NOT NULL AND $session_total_tokens > total_tokens THEN $session_total_tokens ELSE total_tokens END
      WHERE id = $id
    `);

    const insertTurnStmt = db.query(`
      INSERT OR IGNORE INTO turns
      (id, session_id, message_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, duration_ms, cost_usd, finish_reason, error, created_at, client_id)
      VALUES ($id, $session_id, $message_id, $model, $provider, $input_tokens, $output_tokens, $cache_read_tokens, $cache_write_tokens, $reasoning_tokens, $total_tokens, $duration_ms, $cost_usd, $finish_reason, $error, $created_at, $client_id)
    `);

    const insertMessageStmt = db.query(`
      INSERT OR IGNORE INTO messages
      (id, session_id, role, content, model, provider, parent_message_id, tool_calls, tool_call_id, created_at, agent_key, client_id)
      VALUES ($id, $session_id, $role, $content, $model, $provider, $parent_message_id, $tool_calls, $tool_call_id, $created_at, $agent_key, $client_id)
    `);

    const insertToolStmt = db.query(`
      INSERT INTO tool_calls
      (id, session_id, turn_id, tool_name, call_id, args, output_title, output_metadata, output_text, file_path, language, additions, deletions, duration_ms, error, created_at)
      VALUES ($id, $session_id, $turn_id, $tool_name, $call_id, $args, $output_title, $output_metadata, $output_text, $file_path, $language, $additions, $deletions, $duration_ms, $error, $created_at)
    `);

    const findToolCallStmt = db.query(`
      SELECT id, tool_name, output_text IS NULL AS missing_output
      FROM tool_calls WHERE session_id = $session_id AND call_id = $call_id LIMIT 1
    `);
    const fillToolOutputStmt = db.query(`
      UPDATE tool_calls SET output_text = ? WHERE id = ?
    `);

    const bumpSessionStmt = db.query(`
      UPDATE sessions SET
        request_count = request_count + $request_count,
        total_input_tokens = total_input_tokens + $input_tokens,
        total_output_tokens = total_output_tokens + $output_tokens,
        total_tokens = total_tokens + $total_tokens,
        total_cost_usd = total_cost_usd + $cost_usd
      WHERE id = $id
    `);

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      try {
        switch (ev.type) {
          case "session.created":
          case "session.updated": {
            const e = ev as IngestSessionEvent;
            // OpenCode SmartFetch 临时会话：与 OpenChamber 一致，不入库
            if (isHiddenSessionTitle(e.title)) break;
            const now = new Date().toISOString();
            const incomingStartedAt = validIsoTimestamp(e.started_at) ?? validIsoTimestamp(e.created_at);
            const forkMeta = enrichForkSessionMetadata(
              db,
              e.session_id,
              e.title ?? null,
              { ...parseSessionMetadataJson(e.metadata), ...e.metadata },
            );
            const metadataJson = forkMeta ? JSON.stringify(forkMeta) : (e.metadata ? JSON.stringify(e.metadata) : null);
            insertSessionStmt.run({
              $id: e.session_id,
              $agent: e.agent,
              $title: e.title ?? null,
              $provider: e.provider ?? null,
              $model: mergeSessionModels(null, e.model ?? null),
              $project_name: e.project_name ?? null,
              $repo_url: e.repo_url ?? null,
              $branch: e.branch ?? null,
              $user_email: e.user_email ?? null,
              $hostname: e.hostname ?? null,
              $worktree: e.worktree ?? null,
              $directory: e.directory ?? null,
              $parent_session_id: e.parent_session_id ?? null,
              $started_at: incomingStartedAt ?? now,
              $metadata: metadataJson,
            });
            updateSessionStmt.run({
              $id: e.session_id,
              $agent: e.agent ?? null,
              $title: e.title ?? null,
              $provider: e.provider ?? null,
              $project_name: e.project_name ?? null,
              $repo_url: e.repo_url ?? null,
              $branch: e.branch ?? null,
              $user_email: e.user_email ?? null,
              $hostname: e.hostname ?? null,
              $worktree: e.worktree ?? null,
              $directory: e.directory ?? null,
              $parent_session_id: e.parent_session_id ?? null,
              $started_at: incomingStartedAt,
              $metadata: metadataJson,
            });
            // model 单独去重追加（逗号分隔），避免 COALESCE 只保留首个模型
            this.appendSessionModel(db, e.session_id, e.model);
            if (
              e.session_cost_usd != null ||
              e.session_input_tokens != null ||
              e.session_output_tokens != null ||
              e.session_total_tokens != null
            ) {
              syncSessionTotalsStmt.run({
                $id: e.session_id,
                $session_cost_usd: e.session_cost_usd ?? null,
                $session_input_tokens: e.session_input_tokens ?? null,
                $session_output_tokens: e.session_output_tokens ?? null,
                $session_total_tokens: e.session_total_tokens ?? null,
              });
            }
            break;
          }

          case "session.idle":
          case "session.compacted": {
            const e = ev as IngestSessionEvent;
            this.ensureSession(db, e.session_id, {
              agent: e.agent,
              title: e.title ?? null,
              provider: e.provider ?? null,
              model: e.model ?? null,
              project_name: e.project_name ?? null,
              repo_url: e.repo_url ?? null,
              branch: e.branch ?? null,
              user_email: e.user_email ?? null,
              hostname: e.hostname ?? null,
              worktree: e.worktree ?? null,
              directory: e.directory ?? null,
              parent_session_id: e.parent_session_id ?? null,
              metadata: e.metadata ? JSON.stringify(e.metadata) : null,
            });
            endSessionStmt.run({
              $id: e.session_id,
              $ended_at: validIsoTimestamp(e.ended_at) ?? validIsoTimestamp(e.created_at) ?? new Date().toISOString(),
              $request_count: e.request_count ?? null,
            });
            if (
              e.session_cost_usd != null ||
              e.session_input_tokens != null ||
              e.session_output_tokens != null ||
              e.session_total_tokens != null
            ) {
              syncSessionTotalsStmt.run({
                $id: e.session_id,
                $session_cost_usd: e.session_cost_usd ?? null,
                $session_input_tokens: e.session_input_tokens ?? null,
                $session_output_tokens: e.session_output_tokens ?? null,
                $session_total_tokens: e.session_total_tokens ?? null,
              });
            }
            break;
          }

          case "turn.completed":
          case "turn.error": {
            const e = ev as IngestTurnEvent;
            this.ensureSession(db, e.session_id, {
              // turn 早于 session.created 时按 provider 推断 agent，避免误标 opencode
              agent: e.provider === "cursor" || e.provider === "codex" ? e.provider : undefined,
              provider: e.provider,
              model: e.model,
              started_at: e.created_at,
            });
            const sessionAgent = db.query("SELECT agent FROM sessions WHERE id = ?").get(e.session_id) as { agent: string };
            const cost = costService.resolveTurnCost(e.provider, e.model, {
              input_tokens: e.input_tokens,
              output_tokens: e.output_tokens + (source === "otlp" ? e.reasoning_tokens ?? 0 : 0),
              cache_read_tokens: e.cache_read_tokens,
              cache_write_tokens: e.cache_write_tokens,
              reasoning_tokens: e.reasoning_tokens,
              output_includes_reasoning: source === "otlp" || sessionAgent.agent === "codex",
            }, e.cost_usd);

            insertTurnStmt.run({
              $id: e.turn_id,
              $client_id: parseClientId(e.client_id) ?? null,
              $session_id: e.session_id,
              $message_id: e.message_id ?? null,
              $model: e.model,
              $provider: e.provider,
              $input_tokens: e.input_tokens,
              $output_tokens: e.output_tokens,
              $cache_read_tokens: e.cache_read_tokens ?? 0,
              $cache_write_tokens: e.cache_write_tokens ?? 0,
              $reasoning_tokens: e.reasoning_tokens ?? 0,
              $total_tokens: e.total_tokens,
              $duration_ms: e.duration_ms,
              $cost_usd: cost,
              $finish_reason: e.finish_reason ?? null,
              $error: e.error ?? null,
              $created_at: e.created_at,
            });

            const inserted = (db.query("SELECT changes() as c").get() as any)?.c === 1;
            if (inserted) {
              bumpSessionStmt.run({
                $id: e.session_id,
                $request_count: 1,
                $input_tokens: e.input_tokens,
                $output_tokens: e.output_tokens,
                $total_tokens: e.total_tokens,
                $cost_usd: cost,
              });
            } else {
              const owner = db.query("SELECT session_id FROM turns WHERE id = ?").get(e.turn_id) as { session_id: string } | null;
              if (owner && owner.session_id !== e.session_id) {
                db.query("UPDATE sessions SET parent_session_id = ? WHERE id = ? AND parent_session_id IS NULL").run(owner.session_id, e.session_id);
                break;
              }
              // 已有 turn：按差值校正 token / cost。
              // OTLP exporter（magpie）流式结束后会用同一 spanId 重发修订版 span，
              // 只用 INSERT OR IGNORE 会把修订版丢掉、token 停在流式中的旧值。
              // 仅在新值严格更大时校正，重复上报同值即为空操作，也不会把已有 token 归零。
              const prior = db.query(
                "SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, cost_usd FROM turns WHERE id = $turn_id",
              ).get({ $turn_id: e.turn_id }) as
                | {
                    input_tokens: number;
                    output_tokens: number;
                    cache_read_tokens: number;
                    cache_write_tokens: number;
                    reasoning_tokens: number;
                    total_tokens: number;
                    cost_usd: number;
                  }
                | null;
              if (prior && e.total_tokens > Number(prior.total_tokens ?? 0)) {
                const delta = {
                  input: e.input_tokens - Number(prior.input_tokens ?? 0),
                  output: e.output_tokens - Number(prior.output_tokens ?? 0),
                  cacheRead: (e.cache_read_tokens ?? 0) - Number(prior.cache_read_tokens ?? 0),
                  cacheWrite: (e.cache_write_tokens ?? 0) - Number(prior.cache_write_tokens ?? 0),
                  reasoning: (e.reasoning_tokens ?? 0) - Number(prior.reasoning_tokens ?? 0),
                  total: e.total_tokens - Number(prior.total_tokens ?? 0),
                  cost: cost - Number(prior.cost_usd ?? 0),
                };
                db.query(`
                  UPDATE turns SET
                    input_tokens = $input_tokens,
                    output_tokens = $output_tokens,
                    cache_read_tokens = $cache_read_tokens,
                    cache_write_tokens = $cache_write_tokens,
                    reasoning_tokens = $reasoning_tokens,
                    total_tokens = $total_tokens,
                    cost_usd = $cost_usd,
                    duration_ms = $duration_ms
                  WHERE id = $turn_id
                `).run({
                  $turn_id: e.turn_id,
                  $input_tokens: e.input_tokens,
                  $output_tokens: e.output_tokens,
                  $cache_read_tokens: e.cache_read_tokens ?? 0,
                  $cache_write_tokens: e.cache_write_tokens ?? 0,
                  $reasoning_tokens: e.reasoning_tokens ?? 0,
                  $total_tokens: e.total_tokens,
                  $cost_usd: cost,
                  $duration_ms: e.duration_ms,
                });
                bumpSessionStmt.run({
                  $id: e.session_id,
                  $request_count: 0,
                  $input_tokens: delta.input,
                  $output_tokens: delta.output,
                  $total_tokens: delta.total,
                  $cost_usd: delta.cost,
                });
              }

              // 已有 turn：回写 Abort / Error 终态（Cursor stop 与 afterAgentResponse 同 turn_id）
              if (e.error || e.finish_reason) {
                db.query(`
                  UPDATE turns
                  SET finish_reason = COALESCE($finish_reason, finish_reason),
                      error = COALESCE($error, error),
                      message_id = COALESCE(message_id, $message_id)
                  WHERE id = $turn_id
                `).run({
                  $turn_id: e.turn_id,
                  $finish_reason: e.finish_reason ?? null,
                  $error: e.error ?? null,
                  $message_id: e.message_id ?? null,
                });
              }
              // 已有 turn 但 cost 为 0：用最新定价回填（如补 glm 定价后重报）
              if (cost > 0) {
                const existingCost = db
                  .query("SELECT cost_usd, provider FROM turns WHERE id = $turn_id")
                  .get({ $turn_id: e.turn_id }) as { cost_usd?: number; provider?: string } | null;
                if (existingCost && Number(existingCost.cost_usd ?? 0) <= 0) {
                  db.query(`
                    UPDATE turns
                    SET cost_usd = $cost_usd,
                        provider = CASE
                          WHEN provider IS NULL OR provider = '' OR provider = 'unknown'
                          THEN $provider ELSE provider END
                    WHERE id = $turn_id
                  `).run({
                    $turn_id: e.turn_id,
                    $cost_usd: cost,
                    $provider: e.provider,
                  });
                  db.query(`
                    UPDATE sessions
                    SET total_cost_usd = total_cost_usd + $cost_usd
                    WHERE id = $id
                  `).run({ $id: e.session_id, $cost_usd: cost });
                }
              }
              const existing = db.query("SELECT session_id FROM turns WHERE id = $turn_id").get({ $turn_id: e.turn_id }) as any;
              if (existing && existing.session_id !== e.session_id) {
                const cur = db.query("SELECT parent_session_id FROM sessions WHERE id = $id").get({ $id: e.session_id }) as any;
                if (cur && cur.parent_session_id === null) {
                  db.query("UPDATE sessions SET parent_session_id = $parent WHERE id = $id").run({ $parent: existing.session_id, $id: e.session_id });
                }
              }
            }
            break;
          }

          case "message": {
            const e = ev as IngestMessageEvent;
            this.ensureSession(db, e.session_id, {
              agent: e.provider === "cursor" || e.provider === "codex" ? e.provider : undefined,
              provider: e.provider ?? null,
              model: e.model ?? null,
              started_at: e.created_at,
            });
            const contentStr =
              typeof e.content === "string" ? e.content : JSON.stringify(e.content ?? {});
            // UserPromptSubmit hook 与 transcript user 行 id 不同；按同 session 同 content 去重
            if (e.dedupe_by_content !== false && e.role === "user" && contentStr && source === "native" && !e.agent_key?.trim()) {
              const dup = db
                .query(
                  `SELECT 1 AS ok FROM messages
                     WHERE session_id = $session_id AND role = 'user' AND content = $content AND COALESCE(agent_key, '') = $agent_key
                     AND COALESCE(client_id, '') = $client_id
                    AND NOT EXISTS (SELECT 1 FROM otlp_projections p WHERE p.kind = 'messages' AND p.entity_id = messages.id AND p.session_id = messages.session_id)
                   LIMIT 1`,
                )
                .get({ $session_id: e.session_id, $content: contentStr, $agent_key: e.agent_key ?? "", $client_id: parseClientId(e.client_id) ?? "" });
              if (dup) break;
            }
            insertMessageStmt.run({
              $client_id: parseClientId(e.client_id) ?? null,
              $agent_key: e.agent_key ?? null,
              $id: e.message_id,
              $session_id: e.session_id,
              $role: e.role,
              $content: contentStr,
              $model: e.model ?? null,
              $provider: e.provider ?? null,
              $parent_message_id: e.parent_message_id ?? null,
              $tool_calls: e.tool_calls ? JSON.stringify(e.tool_calls) : null,
              $tool_call_id: e.tool_call_id ?? null,
              $created_at: e.created_at,
            });
            // Cursor assistant 消息同步占位 turn，供 Usage 对账 UPDATE cost（与 Hook 双路径一致）
            if (e.role === "assistant" && e.provider === "cursor") {
              insertTurnStmt.run({
                $client_id: parseClientId(e.client_id) ?? null,
                $id: e.message_id,
                $session_id: e.session_id,
                $message_id: e.message_id,
                $model: e.model ?? "unknown",
                $provider: e.provider,
                $input_tokens: 0,
                $output_tokens: 0,
                $cache_read_tokens: 0,
                $cache_write_tokens: 0,
                $reasoning_tokens: 0,
                $total_tokens: 0,
                $duration_ms: 0,
                $cost_usd: 0,
                $finish_reason: null,
                $error: null,
                $created_at: e.created_at,
              });
            }
            break;
          }

          case "tool.result": {
            const e = ev as IngestToolResultEvent;
            this.ensureSession(db, e.session_id, {
              agent: e.agent ?? undefined,
              started_at: e.created_at,
            });
            const existing = findToolCallStmt.get({ $session_id: e.session_id, $call_id: e.call_id }) as
              { id: string; tool_name: string; missing_output: number } | null;
            if (existing) {
              if (!e.output_text || !existing.missing_output || existing.tool_name !== e.tool_name) break;
              if (hasPayloadCatalog(db) && db.query(
                "SELECT 1 FROM payload_refs WHERE table_name = 'tool_calls' AND row_id = ? AND field = 'output_text'"
              ).get(existing.id)) break;
              fillToolOutputStmt.run(e.output_text, existing.id);
              externalizePayloads(db, "tool_calls", existing.id);
              break;
            }
            // turn_id 指向不存在的 turns 行时置 null，避免 tool_calls FK 失败留下空 session 壳
            let turnId: string | null = e.turn_id ?? null;
            if (turnId) {
              const turnExists = db.query("SELECT 1 AS ok FROM turns WHERE id = $id LIMIT 1").get({ $id: turnId });
              if (!turnExists) turnId = null;
            }
            const toolId = crypto.randomUUID();
            insertToolStmt.run({
              $id: toolId,
              $session_id: e.session_id,
              $turn_id: turnId,
              $tool_name: e.tool_name,
              $call_id: e.call_id,
              $args: e.args ? JSON.stringify(e.args) : null,
              $output_title: e.output_title ?? null,
              $output_metadata: e.output_metadata ? JSON.stringify(e.output_metadata) : null,
              $output_text: e.output_text ?? null,
              $file_path: e.file_path ?? null,
              $language: e.language ?? null,
              $additions: e.additions ?? 0,
              $deletions: e.deletions ?? 0,
              $duration_ms: e.duration_ms,
              $error: e.error ?? null,
              $created_at: e.created_at,
            });
            externalizePayloads(db, "tool_calls", toolId);
            break;
          }
        }

        result.ingested++;
      } catch (err: any) {
        result.errors.push({ index: i, error: err?.message ?? String(err) });
      }
    }

    return result;
  }

  /** 将新 model 去重追加到 sessions.model（逗号分隔存储） */
  private appendSessionModel(db: Database, sessionId: string, model: string | null | undefined): void {
    const incoming = String(model || "").trim();
    if (!incoming) return;
    const row = db.query("SELECT model FROM sessions WHERE id = $id").get({ $id: sessionId }) as
      | { model?: string | null }
      | null;
    if (!row) return;
    const merged = mergeSessionModels(row.model, incoming);
    if (!merged || merged === (row.model || null)) return;
    db.query("UPDATE sessions SET model = $model WHERE id = $id").run({
      $id: sessionId,
      $model: merged,
    });
  }

  /** Upsert session — child events may arrive before session.created */
  private ensureSession(
    db: Database,
    sessionId: string,
    hints?: {
      agent?: string;
      title?: string | null;
      provider?: string | null;
      model?: string | null;
      project_name?: string | null;
      repo_url?: string | null;
      branch?: string | null;
      user_email?: string | null;
      hostname?: string | null;
      worktree?: string | null;
      directory?: string | null;
      parent_session_id?: string | null;
      started_at?: string;
      metadata?: string | null;
    },
  ): void {
    const existing = db.query("SELECT 1 FROM sessions WHERE id = $id").get({ $id: sessionId });
    const validStartedAt = validIsoTimestamp(hints?.started_at);
    if (existing) {
      if (!hints) return;
      db.query(`
        UPDATE sessions SET
          agent = COALESCE($agent, agent),
          title = CASE
            WHEN title IS NOT NULL AND TRIM(title) != '' THEN title
            ELSE COALESCE($title, title)
          END,
          provider = COALESCE($provider, provider),
          project_name = COALESCE($project_name, project_name),
          repo_url = COALESCE($repo_url, repo_url),
          branch = COALESCE($branch, branch),
          user_email = COALESCE($user_email, user_email),
          hostname = COALESCE($hostname, hostname),
          worktree = COALESCE($worktree, worktree),
          directory = COALESCE($directory, directory),
          parent_session_id = COALESCE($parent_session_id, parent_session_id),
          started_at = CASE
            WHEN $started_at IS NOT NULL AND $started_at < started_at THEN $started_at
            ELSE started_at
          END,
          metadata = COALESCE($metadata, metadata)
        WHERE id = $id
      `).run({
        $id: sessionId,
        $agent: hints.agent ?? null,
        $title: hints.title ?? null,
        $provider: hints.provider ?? null,
        $project_name: hints.project_name ?? null,
        $repo_url: hints.repo_url ?? null,
        $branch: hints.branch ?? null,
        $user_email: hints.user_email ?? null,
        $hostname: hints.hostname ?? null,
        $worktree: hints.worktree ?? null,
        $directory: hints.directory ?? null,
        $parent_session_id: hints.parent_session_id ?? null,
        $started_at: validStartedAt,
        $metadata: hints.metadata ?? null,
      });
      // turn / message 上报的 model 去重追加进 sessions.model
      this.appendSessionModel(db, sessionId, hints.model);
      return;
    }

    const now = validStartedAt ?? new Date().toISOString();
    db.query(`
      INSERT INTO sessions
      (id, agent, title, provider, model, project_name, repo_url, branch, user_email, hostname, worktree, directory, parent_session_id, started_at, request_count, total_input_tokens, total_output_tokens, total_tokens, total_cost_usd, metadata)
      VALUES ($id, $agent, $title, $provider, $model, $project_name, $repo_url, $branch, $user_email, $hostname, $worktree, $directory, $parent_session_id, $started_at, 0, 0, 0, 0, 0, $metadata)
    `).run({
      $id: sessionId,
      // 子事件早到时不得默认成 opencode（Cursor tool.result 曾因此被误标）
      $agent: hints?.agent ?? "unknown",
      $title: hints?.title ?? null,
      $provider: hints?.provider ?? null,
      $model: mergeSessionModels(null, hints?.model ?? null),
      $project_name: hints?.project_name ?? null,
      $repo_url: hints?.repo_url ?? null,
      $branch: hints?.branch ?? null,
      $user_email: hints?.user_email ?? null,
      $hostname: hints?.hostname ?? null,
      $worktree: hints?.worktree ?? null,
      $directory: hints?.directory ?? null,
      $parent_session_id: hints?.parent_session_id ?? null,
      $started_at: now,
      $metadata: hints?.metadata ?? null,
    });
  }
}

export const ingestService = new IngestService();
