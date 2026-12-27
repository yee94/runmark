/**
 * Grok Build 本地 session 目录重建（与 packages/plugin-grok/src/session.ts 口径对齐）
 *
 * 目录：~/.grok/sessions/<url-encoded-cwd>/<sessionId>/
 * - summary.json：title / model / git / directory
 * - chat_history.jsonl：user / assistant / tool_calls
 * - updates.jsonl：turn_completed.usage（含 costUsdTicks）
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { inferProvider } from "./provider.mjs";

function obj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

function str(v) {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const p = obj(part);
      return p && typeof p.text === "string" ? p.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function usageFromObject(raw) {
  const u = obj(raw);
  if (!u) return null;
  const inputTokens = num(u.inputTokens) ?? num(u.input_tokens) ?? num(u.promptTokens) ?? num(u.prompt_tokens) ?? 0;
  const outputTokens = num(u.outputTokens) ?? num(u.output_tokens) ?? num(u.completionTokens) ?? num(u.completion_tokens) ?? 0;
  const cachedReadTokens = num(u.cachedReadTokens) ?? num(u.cached_read_tokens) ?? num(u.cacheReadTokens) ?? num(u.cache_read_tokens) ?? num(u.cachedInputTokens) ?? num(u.cached_input_tokens) ?? 0;
  const reasoningTokens = num(u.reasoningTokens) ?? num(u.reasoning_tokens) ?? 0;
  const totalTokens = num(u.totalTokens) ?? num(u.total_tokens) ?? 0;
  const costUsdTicks = num(u.costUsdTicks) ?? num(u.cost_usd_ticks);
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0 && cachedReadTokens === 0 && reasoningTokens === 0 && !costUsdTicks) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    reasoningTokens,
    totalTokens,
    costUsdTicks,
    modelId: str(u.modelId) ?? str(u.model_id) ?? str(u.model),
  };
}

function extractTurnUsage(record) {
  const params = obj(record?.params);
  const update = obj(params?.update);
  if (!update) return null;
  const sessionUpdate = str(update.sessionUpdate) ?? str(update.session_update);
  const usage = usageFromObject(update.usage ?? record.usage);
  if (!usage) return null;
  const isTurnCompleted = sessionUpdate === "turn_completed"
    || sessionUpdate === "turnCompleted"
    || sessionUpdate === "agent_turn_complete";
  const hasNativeCost = typeof usage.costUsdTicks === "number" && usage.costUsdTicks > 0;
  if (!isTurnCompleted && !hasNativeCost) return null;
  const promptId = str(update.prompt_id) ?? str(update.promptId) ?? str(params?.prompt_id);
  const eventId = str(obj(record._meta)?.eventId) ?? str(obj(params?._meta)?.eventId) ?? str(obj(update._meta)?.eventId);
  const ts = str(record.timestamp) ?? str(update.timestamp) ?? str(params?.timestamp);
  return { usage, promptId, eventId, ts };
}

function turnKeyOf(rec) {
  if (rec.promptId) return `prompt:${rec.promptId}`;
  if (rec.eventId) return `event:${rec.eventId}`;
  const u = rec.usage;
  return `usage:${u.totalTokens}:${u.inputTokens}:${u.outputTokens}:${u.cachedReadTokens}:${u.costUsdTicks ?? 0}`;
}

function stableTurnId(sessionId, rec, index) {
  if (rec.promptId) return `grok-turn-${sessionId}-${rec.promptId}`;
  if (rec.eventId) return `grok-turn-${sessionId}-${rec.eventId.slice(-24)}`;
  return `grok-turn-${sessionId}-${index}-${turnKeyOf(rec).slice(0, 48)}`;
}

export function rebuildGrokSession(sessionDir, fs, util, opts = {}) {
  const { safeJson, iso } = util;
  const sessionId = path.basename(sessionDir);
  const summaryPath = path.join(sessionDir, "summary.json");
  let summary = {};
  if (fs.existsSync(summaryPath)) {
    try { summary = safeJson(fs.readFileSync(summaryPath, "utf8")) || {}; } catch { summary = {}; }
  }
  const encodedCwd = path.basename(path.dirname(sessionDir));
  let decodedCwd;
  try { decodedCwd = decodeURIComponent(encodedCwd); } catch { decodedCwd = undefined; }
  const directory = str(summary.directory) ?? str(summary.cwd) ?? (decodedCwd && path.isAbsolute(decodedCwd) ? decodedCwd : undefined);
  const fallbackModel = str(summary.model) ?? str(summary.model_id) ?? "grok-4.5";

  const stat = fs.statSync(sessionDir);
  const fallbackStart = iso(summary.created_at ?? summary.createdAt ?? stat.birthtimeMs ?? stat.mtimeMs) || new Date(0).toISOString();
  const fallbackEnd = iso(summary.updated_at ?? summary.updatedAt ?? stat.mtimeMs) || fallbackStart;

  const events = [{
    type: "session.created",
    session_id: sessionId,
    agent: "grok",
    title: str(summary.title),
    model: fallbackModel,
    provider: inferProvider(fallbackModel, "xai"),
    repo_url: str(summary.repoUrl) ?? str(summary.repo_url),
    branch: str(summary.branch),
    directory,
    metadata: { compensated: true },
    started_at: fallbackStart,
    created_at: fallbackStart,
  }];

  const emittedMsgs = new Set();
  const chatPath = path.join(sessionDir, "chat_history.jsonl");
  let earliest = fallbackStart;
  let latest = fallbackEnd;
  const touchTime = (t) => {
    if (!t) return;
    if (t < earliest) earliest = t;
    if (t > latest) latest = t;
  };

  if (fs.existsSync(chatPath)) {
    const lines = fs.readFileSync(chatPath, "utf8").split("\n").filter(Boolean);
    let userIdx = 0;
    let assistantIdx = 0;
    for (const line of lines) {
      const rec = safeJson(line);
      if (!rec) continue;
      const type = str(rec.type) ?? str(rec.role);
      const at = iso(rec.timestamp ?? rec.created_at) || fallbackStart;
      touchTime(at);
      if (type === "user") {
        const text = contentText(rec.content);
        if (!text.trim()) continue;
        const messageId = str(rec.id) ?? `grok-user-${sessionId}-${userIdx}-${createHash("sha1").update(text).digest("hex").slice(0, 8)}`;
        userIdx += 1;
        if (emittedMsgs.has(messageId)) continue;
        emittedMsgs.add(messageId);
        events.push({
          type: "message",
          session_id: sessionId,
          message_id: messageId,
          role: "user",
          content: text.slice(0, 20_000),
          model: fallbackModel,
          provider: inferProvider(fallbackModel, "xai"),
          created_at: at,
        });
      } else if (type === "assistant") {
        const model = str(rec.model_id) ?? str(rec.model) ?? fallbackModel;
        const text = contentText(rec.content);
        if (!text.trim()) continue;
        const messageId = str(rec.id) ?? `grok-assistant-${sessionId}-${assistantIdx}`;
        assistantIdx += 1;
        if (emittedMsgs.has(messageId)) continue;
        emittedMsgs.add(messageId);
        events.push({
          type: "message",
          session_id: sessionId,
          message_id: messageId,
          role: "assistant",
          content: text.slice(0, 20_000),
          model,
          provider: inferProvider(model, "xai"),
          created_at: at,
        });
      }
    }
  }

  const emittedTurns = new Set();
  const updatesPath = path.join(sessionDir, "updates.jsonl");
  let turns = 0;
  if (fs.existsSync(updatesPath)) {
    const lines = fs.readFileSync(updatesPath, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      const rec = extractTurnUsage(safeJson(line));
      if (!rec) continue;
      const key = turnKeyOf(rec);
      if (emittedTurns.has(key)) continue;
      emittedTurns.add(key);
      turns += 1;
      const u = rec.usage;
      const model = u.modelId ?? fallbackModel;
      const nonCacheInput = Math.max(0, u.inputTokens - u.cachedReadTokens);
      const costUsd = typeof u.costUsdTicks === "number" && u.costUsdTicks > 0 ? u.costUsdTicks / 1_000_000_000 : undefined;
      const at = iso(rec.ts) || fallbackEnd;
      touchTime(at);
      events.push({
        type: "turn.completed",
        session_id: sessionId,
        turn_id: stableTurnId(sessionId, rec, turns),
        model,
        provider: inferProvider(model, "xai"),
        input_tokens: nonCacheInput,
        output_tokens: u.outputTokens,
        cache_read_tokens: u.cachedReadTokens,
        cache_write_tokens: 0,
        reasoning_tokens: u.reasoningTokens,
        total_tokens: u.totalTokens || nonCacheInput + u.outputTokens + u.cachedReadTokens + u.reasoningTokens,
        cost_usd: costUsd,
        duration_ms: 0,
        finish_reason: "stop",
        created_at: at,
      });
    }
  }

  events[0].started_at = earliest;
  events[0].created_at = earliest;
  if (turns > 0 || emittedMsgs.size > 0) {
    events.push({
      type: "session.idle",
      session_id: sessionId,
      agent: "grok",
      ended_at: latest,
      request_count: turns,
      created_at: latest,
    });
  }
  return events;
}
