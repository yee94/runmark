import type { Database } from "bun:sqlite";
import { DEFAULT_PRICING, hasPricing, type ModelPricing } from "@agent-tracker/shared";
import { getPricing } from "../db";
import { backfillGap, extractJobSessionIds, type BackfillKind } from "./backfill";

const SESSION_SUMMARY_AGENT_ID = "agent-session-summary";
const MATTER_ARCHIVE_AGENT_ID = "agent-matter-archive";

/**
 * 对账中心：把「账对不对得上」从人工脚本变成 API。
 *
 * 五个维度：
 * 1. coverage   摘要 / 事项覆盖率（离线补账缺口 + 补偿吞吐）
 * 2. failures   失败队列按原因归并（决定该重试还是该放弃）
 * 3. pricing    定价覆盖（多少 token 因为没有价格被计为 0）
 * 4. integrity  数据完整性（0-token turn、孤儿会话等脏数据）
 * 5. progress   补账进度（在跑/已完成/失败/待补）
 */

export type ReconcileDimension = "coverage" | "failures" | "pricing" | "integrity";

export type CoverageStat = {
  kind: BackfillKind;
  total_sessions: number;
  covered: number;
  /** 真缺口：无产物 + 不在归档队列中 → 需要关注 */
  missing: number;
  /** 正在归档：有 running 的 agent_job 覆盖的会话数 → 不需要干预 */
  in_progress: number;
  /** 分母为 0 时返回 100，表示无需补 */
  percent: number;
  /** 业务性跳过（有明确原因，不再重试） */
  skipped: number;
  /** 跳过原因拆解，用于解释「业务性跳过」到底是什么 */
  skipped_reasons: Array<{ reason: string; count: number; label: string }>;
};

export type FailureBucket = {
  kind: BackfillKind;
  reason: string;
  count: number;
  /** 最近一次发生时间 */
  last_seen: string | null;
  /** 建议动作：retry=重试可能成功；skip=内容性问题，重试无意义 */
  action: "retry" | "skip";
  /** 该原因桶关联的仍未补齐会话 ID（供一键重试或标记跳过） */
  session_ids: string[];
};

export type PricingGap = {
  provider: string;
  model: string;
  turn_count: number;
  total_tokens: number;
  /** route-alias：组合路由/智能路由的别名残留（无独立价格，应归到实际模型）；unknown-model：真实模型但缺价 */
  kind: "route-alias" | "unknown-model";
};

/**
 * 路由别名：智能路由/分组路由在历史数据里留下的占位名，不是具体计费模型。
 * 将它们与真实缺价模型分开展示，避免把路由占位当成普通缺价。
 */
const ROUTE_ALIAS_PATTERNS: RegExp[] = [
  /^auto(-|$)/,            // auto, auto-smart, auto-*
  /^group\//,              // group/*
  /^(default|unknown)$/,
];

/** 判断是否为路由别名（而非真实模型名） */
export function isRouteAlias(model: string): boolean {
  const value = String(model || "").trim().toLowerCase();
  if (!value) return true;
  return ROUTE_ALIAS_PATTERNS.some((pattern) => pattern.test(value));
}

export type IntegrityIssue = {
  code: string;
  label: string;
  count: number;
  /** 影响说明（写给人看，含修复建议） */
  detail: string;
  /** 是否影响金额/统计口径：false 表示只是数据整洁度，可不处理 */
  affects_billing: boolean;
  /** 建议动作 */
  action: string;
};

export type ReconcileReport = {
  generated_at: string;
  /** 只统计顶层会话（subagent 不单独补账） */
  coverage: CoverageStat[];
  failures: FailureBucket[];
  pricing: {
    /** 有 token 但没有定价条目、且客户端也未上报费用的模型 */
    gaps: PricingGap[];
    uncovered_tokens: number;
    uncovered_turns: number;
    /** 这些 token 按最接近的家庭价估算的「漏计金额」 */
    estimated_missing_usd: number;
    /** 其中属于路由别名残留的部分（不是真缺价，需要回填真实模型而不是补价） */
    route_alias_tokens: number;
    /** 真实模型缺价的部分（需要补定价表） */
    unknown_model_tokens: number;
  };
  integrity: IntegrityIssue[];
  progress: {
    summary: BackfillProgressStat;
    matter: BackfillProgressStat;
  };
  /** 结论：ok=账已平；pending=还有缺口在消化；attention=需要人介入 */
  status: "ok" | "pending" | "attention";
  hints: string[];
};

export type BackfillProgressStat = {
  running: number;
  succeeded: number;
  failed: number;
  /** 真缺口：需要关注 */
  pending: number;
  /** 正在归档：有 running job，不需要干预 */
  in_progress: number;
};

/** 会话有内容才需要补（与 backfill 缺口口径保持一致） */
const CONTENT_TOP_LEVEL = `
  s.parent_session_id IS NULL
  AND (s.total_tokens > 0 OR s.request_count > 0)
`;

function percent(covered: number, total: number): number {
  if (total <= 0) return 100;
  return Math.round((covered / total) * 1000) / 10;
}

/** 跳过原因 → 人话解释（让「业务性跳过」有可读含义） */
const SKIP_REASON_LABELS: Record<string, string> = {
  llm_skip: "模型判定无需单独归档（并入已有事项或属于日常产出）",
  routine_content: "定时/例行任务产出（日报、趋势采集等），不构成事项",
  content_unrecoverable: "会话内容无法生成摘要或事项，已手动跳过",
};

function skippedReasonBreakdown(db: Database, table: "matter_skipped_sessions" | "summary_skipped_sessions"): Array<{ reason: string; count: number; label: string }> {
  const rows = db.query(`
    SELECT sk.reason AS reason, COUNT(*) AS count
    FROM ${table} sk
    JOIN sessions s ON s.id = sk.session_id
    WHERE ${CONTENT_TOP_LEVEL}
    GROUP BY sk.reason
    ORDER BY count DESC
  `).all() as Array<{ reason: string; count: number }>;
  return rows.map((r) => ({
    reason: r.reason,
    count: Number(r.count ?? 0),
    label: SKIP_REASON_LABELS[r.reason] ?? r.reason,
  }));
}

function agentIdForKind(kind: BackfillKind): string {
  return kind === "matter" ? MATTER_ARCHIVE_AGENT_ID : SESSION_SUMMARY_AGENT_ID;
}

/** 摘要覆盖率：分母是「有内容的顶层会话」（扣除仅跳过未摘要的会话） */
export function summaryCoverage(db: Database): CoverageStat {
  const row = db.query(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM session_summaries ss WHERE ss.session_id = s.id) THEN 1 ELSE 0 END) AS covered,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM summary_skipped_sessions sk WHERE sk.session_id = s.id) THEN 1 ELSE 0 END) AS skipped,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM summary_skipped_sessions sk WHERE sk.session_id = s.id)
                AND NOT EXISTS (SELECT 1 FROM session_summaries ss WHERE ss.session_id = s.id)
              THEN 1 ELSE 0 END) AS skipped_only
    FROM sessions s
    WHERE ${CONTENT_TOP_LEVEL}
  `).get() as { total?: number; covered?: number; skipped?: number; skipped_only?: number } | null;
  const total = Number(row?.total ?? 0);
  const covered = Number(row?.covered ?? 0);
  const skipped = Number(row?.skipped ?? 0);
  const skippedOnly = Number(row?.skipped_only ?? 0);
  const denominator = Math.max(covered, total - skippedOnly);
  return {
    kind: "summary",
    total_sessions: denominator,
    covered,
    missing: Math.max(0, denominator - covered),
    in_progress: 0,
    percent: percent(covered, denominator),
    skipped,
    skipped_reasons: skippedReasonBreakdown(db, "summary_skipped_sessions"),
  };
}

/** 事项覆盖率：分母同摘要；skipped 是业务性跳过（日报/趋势等），单独列出不占缺口 */
export function matterCoverage(db: Database): CoverageStat {
  const row = db.query(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM matter_sessions ms WHERE ms.session_id = s.id) THEN 1 ELSE 0 END) AS covered,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM matter_skipped_sessions sk WHERE sk.session_id = s.id) THEN 1 ELSE 0 END) AS skipped,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM matter_skipped_sessions sk WHERE sk.session_id = s.id)
                AND NOT EXISTS (SELECT 1 FROM matter_sessions ms WHERE ms.session_id = s.id)
              THEN 1 ELSE 0 END) AS skipped_only
    FROM sessions s
    WHERE ${CONTENT_TOP_LEVEL}
  `).get() as { total?: number; covered?: number; skipped?: number; skipped_only?: number } | null;
  const total = Number(row?.total ?? 0);
  const covered = Number(row?.covered ?? 0);
  const skipped = Number(row?.skipped ?? 0);
  // 分母只剔除「仅被跳过、没有真实事项」的会话：两者都有的说明已归档，跳过记录是残留，
  // 必须继续留在分母里，否则覆盖率会超过 100%（实测 111.5%）。
  const skippedOnly = Number(row?.skipped_only ?? 0);
  const denominator = Math.max(covered, total - skippedOnly);
  return {
    kind: "matter",
    total_sessions: denominator,
    covered,
    missing: Math.max(0, denominator - covered),
    in_progress: 0,
    percent: percent(covered, denominator),
    skipped,
    skipped_reasons: skippedReasonBreakdown(db, "matter_skipped_sessions"),
  };
}

/**
 * 判定失败属于摘要还是事项：优先看错误文本特征（由实际执行的 agent 抛出），其次看 agent_id。
 */
function kindOfFailure(agentId: string, error: string): BackfillKind {
  const text = String(error || "").toLowerCase();
  if (text.includes("matter archive agent") || text.includes("matter.plan.submit") || text.includes("matter.archive.write")) {
    return "matter";
  }
  if (text.includes("session summary") || text.includes("session.summary.write")) {
    return "summary";
  }
  return agentId === MATTER_ARCHIVE_AGENT_ID || String(agentId || "").includes("matter") ? "matter" : "summary";
}

/** 找出给定会话 ID 集合中仍存在且尚未完成/未跳过的会话 */
function filterUnresolvedSessions(db: Database, kind: BackfillKind, sessionIds: string[]): string[] {
  if (!sessionIds.length) return [];
  const placeholders = sessionIds.map(() => "?").join(",");
  const sql = kind === "summary"
    ? `
      SELECT s.id FROM sessions s
      WHERE s.id IN (${placeholders})
        AND NOT EXISTS (SELECT 1 FROM session_summaries ss WHERE ss.session_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM summary_skipped_sessions sk WHERE sk.session_id = s.id)
    `
    : `
      SELECT s.id FROM sessions s
      WHERE s.id IN (${placeholders})
        AND NOT EXISTS (SELECT 1 FROM matter_sessions ms WHERE ms.session_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM matter_skipped_sessions sk WHERE sk.session_id = s.id)
    `;
  const rows = db.query(sql).all(...sessionIds) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/** 统计正在运行中的 backfill job 覆盖的实际会话数（若无 session_ids 则每个 job 计 1） */
function runningInProgressCount(db: Database, kind: BackfillKind): number {
  const rows = db.query(`
    SELECT target_session_id, input_json
    FROM agent_jobs
    WHERE trigger = 'backfill' AND agent_id = $agentId AND status = 'running'
  `).all({ $agentId: agentIdForKind(kind) }) as Array<{ target_session_id: string | null; input_json: string | null }>;
  const sessionIds = new Set<string>();
  let fallbackJobs = 0;
  for (const row of rows) {
    const ids = extractJobSessionIds(row);
    if (ids.length) {
      for (const id of ids) sessionIds.add(id);
    } else {
      fallbackJobs += 1;
    }
  }
  const unresolvedRunning = filterUnresolvedSessions(db, kind, [...sessionIds]).length;
  return unresolvedRunning + fallbackJobs;
}

type UnresolvedJobRow = {
  id: string;
  agent_id: string;
  kind: BackfillKind;
  reason: string;
  finished_at: string | null;
  unresolved_session_ids: string[];
};

/** 查询窗口内仍存在未补齐会话的失败 backfill job（支持多会话批次，不再只看 target_session_id） */
function listUnresolvedFailures(db: Database, sinceIso: string): UnresolvedJobRow[] {
  const rows = db.query(`
    SELECT id, agent_id, COALESCE(error, 'unknown') AS reason, finished_at, target_session_id, input_json
    FROM agent_jobs
    WHERE status = 'failed'
      AND trigger = 'backfill'
      AND finished_at >= $since
    ORDER BY finished_at DESC
  `).all({ $since: sinceIso }) as Array<{
    id: string;
    agent_id: string;
    reason: string;
    finished_at: string | null;
    target_session_id: string | null;
    input_json: string | null;
  }>;

  const out: UnresolvedJobRow[] = [];
  for (const row of rows) {
    const ids = extractJobSessionIds(row);
    if (!ids.length) continue;
    const kind = kindOfFailure(row.agent_id, row.reason);
    const unresolved = filterUnresolvedSessions(db, kind, ids);
    if (!unresolved.length) continue;
    out.push({
      id: row.id,
      agent_id: row.agent_id,
      kind,
      reason: row.reason,
      finished_at: row.finished_at,
      unresolved_session_ids: unresolved,
    });
  }
  return out;
}

/**
 * 失败归并：把仍未补上的失败聚成可操作的原因桶。
 * 已有摘要/事项的历史失败不进队列——重试它们只是重复烧 token。
 * 按错误特征判定 retry / skip：
 * - 超时、重启打断、missing content、未调用工具 → 重试可能成功
 * - 内容性问题（会话太短/无产出）→ 重试无意义，应标 skip
 */
export function failureBuckets(db: Database, options?: { sinceHours?: number; limit?: number }): FailureBucket[] {
  const sinceHours = Math.max(1, options?.sinceHours ?? 24);
  const limit = Math.max(1, options?.limit ?? 20);
  const since = new Date(Date.now() - sinceHours * 3600_000).toISOString();
  const rows = listUnresolvedFailures(db, since);

  // 归并同 kind + 同原因的桶
  const merged = new Map<string, FailureBucket & { sessionSet: Set<string> }>();
  for (const row of rows) {
    const key = `${row.kind}::${row.reason}`;
    const existing = merged.get(key);
    if (existing) {
      existing.count += 1;
      if (row.finished_at && (!existing.last_seen || row.finished_at > existing.last_seen)) existing.last_seen = row.finished_at;
      for (const sid of row.unresolved_session_ids) existing.sessionSet.add(sid);
    } else {
      merged.set(key, {
        kind: row.kind,
        reason: row.reason,
        count: 1,
        last_seen: row.finished_at,
        action: classifyFailure(row.reason),
        session_ids: [],
        sessionSet: new Set(row.unresolved_session_ids),
      });
    }
  }
  return [...merged.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map(({ sessionSet, ...bucket }) => ({
      ...bucket,
      session_ids: [...sessionSet].slice(0, 20),
    }));
}

/**
 * 失败原因 → 建议动作。
 * 只把「内容本身无法产出」的判为 skip，其余都值得重试。
 */
function classifyFailure(reason: string): "retry" | "skip" {
  const text = String(reason || "").toLowerCase();
  // 内容性问题：无用户消息 / 会话过短 / 明确判定跳过
  if (text.includes("no user message") || text.includes("session too short") || text.includes("empty session")) return "skip";
  if (text.includes("no evidence") || text.includes("nothing to archive")) return "skip";
  return "retry";
}

/**
 * 定价覆盖：找出有 token 但没有定价条目、且该 turn 未计费（cost_usd <= 0）的模型。
 * 与计价共用 findPricing 匹配；显式 0 价的免费模型有定价条目，不算盲区。
 * 按 turn 粒度过滤 cost_usd <= 0，避免同模型只要有一条带客户端 cost 就漏检其余未计费 turn。
 */
export function pricingGaps(db: Database, options?: { limit?: number }): ReconcileReport["pricing"] {
  const limit = Math.max(1, options?.limit ?? 30);
  const stored = getPricing(db) as ModelPricing[];
  // 旧库/首次启动时 pricing 表可能还没 seed，回退到代码内置表避免把全部模型误判为盲区
  const table = stored.length > 0 ? stored : DEFAULT_PRICING;
  const rows = db.query(`
    SELECT provider, model, COUNT(*) AS turn_count, SUM(total_tokens) AS total_tokens,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
      SUM(reasoning_tokens) AS reasoning_tokens
    FROM turns
    WHERE model != '' AND total_tokens > 0 AND (cost_usd IS NULL OR cost_usd <= 0)
    GROUP BY provider, model
    ORDER BY total_tokens DESC
  `).all() as Array<{
    provider: string; model: string; turn_count: number; total_tokens: number | null;
    input_tokens: number | null; output_tokens: number | null;
    cache_read_tokens: number | null; cache_write_tokens: number | null; reasoning_tokens: number | null;
  }>;

  const gaps: PricingGap[] = [];
  let uncoveredTokens = 0;
  let uncoveredTurns = 0;
  let estimatedMissing = 0;
  let routeAliasTokens = 0;
  let unknownModelTokens = 0;
  for (const row of rows) {
    const tokens = Number(row.total_tokens ?? 0);
    if (tokens <= 0) continue;
    if (hasPricing(String(row.provider), String(row.model), table)) continue;
    uncoveredTokens += tokens;
    uncoveredTurns += Number(row.turn_count ?? 0);
    // 分开统计：路由别名需要回填真实模型，真实模型才需要补价格
    const alias = isRouteAlias(String(row.model));
    if (alias) routeAliasTokens += tokens;
    else unknownModelTokens += tokens;
    // 粗估：按 claude-sonnet 档（$3/M in、$15/M out）保守计，仅用于量化影响
    const inTok = Number(row.input_tokens ?? 0) + Number(row.cache_read_tokens ?? 0) + Number(row.cache_write_tokens ?? 0);
    const outTok = Number(row.output_tokens ?? 0) + Number(row.reasoning_tokens ?? 0);
    estimatedMissing += (inTok / 1_000_000) * 3 + (outTok / 1_000_000) * 15;
    if (gaps.length < limit) {
      gaps.push({
        provider: String(row.provider),
        model: String(row.model),
        turn_count: Number(row.turn_count ?? 0),
        total_tokens: tokens,
        kind: alias ? "route-alias" : "unknown-model",
      });
    }
  }
  return {
    gaps,
    uncovered_tokens: uncoveredTokens,
    uncovered_turns: uncoveredTurns,
    estimated_missing_usd: Math.round(estimatedMissing * 100) / 100,
    route_alias_tokens: routeAliasTokens,
    unknown_model_tokens: unknownModelTokens,
  };
}

/** 数据完整性：常见脏数据一次列清，并标明是否影响金额 */
export function integrityIssues(db: Database): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const totalTurns = Number((db.query("SELECT COUNT(*) AS c FROM turns").get() as { c?: number } | null)?.c ?? 0);

  const zeroTurns = db.query(`
    SELECT COUNT(*) AS c, COALESCE(SUM(cost_usd), 0) AS cost FROM turns
    WHERE total_tokens = 0 AND (error IS NULL OR error = '')
  `).get() as { c?: number; cost?: number } | null;
  const zeroCount = Number(zeroTurns?.c ?? 0);
  const zeroCost = Number(zeroTurns?.cost ?? 0);
  if (zeroCount > 0) {
    const pct = totalTurns > 0 ? Math.round((zeroCount / totalTurns) * 1000) / 10 : 0;
    issues.push({
      code: "zero_token_turns",
      label: "0 token 的 turn",
      count: zeroCount,
      detail: `占全部 turn 的 ${pct}%。这些是只记录了「发生了一次调用」但没有用量的一次性事件`
        + (zeroCost > 0 ? `，其中已带费用 $${zeroCost.toFixed(2)}` : "，也不带费用")
        + "。对总 token / 总花费无影响，只让 Turn 计数偏高（同一轮可能被记成多条）。",
      affects_billing: false,
      action: "无需处理：只是历史上报粒度问题。若要严格对齐真实调用数，可用补偿脚本重建这些会话。",
    });
  }

  const orphanSessions = db.query(`
    SELECT COUNT(*) AS c FROM sessions s
    WHERE NOT EXISTS (SELECT 1 FROM turns t WHERE t.session_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
  `).get() as { c?: number } | null;
  const orphanCount = Number(orphanSessions?.c ?? 0);
  if (orphanCount > 0) {
    issues.push({
      code: "empty_sessions",
      label: "无消息也无 turn 的空会话",
      count: orphanCount,
      detail: "只有会话壳（session.created 上报后进程退出或中断），没有任何内容。"
        + "不会进入覆盖率分母，也不产生费用；仅让「会话总数」比真实略高。",
      affects_billing: false,
      action: "可忽略。若想让会话总数更准，可清理这些空壳会话。",
    });
  }

  const unknownModel = db.query(`
    SELECT COUNT(*) AS c FROM turns
    WHERE (model IS NULL OR TRIM(model) = '' OR model = 'unknown') AND total_tokens > 0
  `).get() as { c?: number } | null;
  const unknownCount = Number(unknownModel?.c ?? 0);
  if (unknownCount > 0) {
    issues.push({
      code: "missing_model",
      label: "有 token 但缺模型名的 turn",
      count: unknownCount,
      detail: "这些 turn 有真实用量但模型名是 unknown，无法定价，费用会算成 0。",
      affects_billing: true,
      action: "确认对应客户端上报了 model 字段。",
    });
  }

  const staleRunning = db.query(`
    SELECT COUNT(*) AS c FROM agent_jobs
    WHERE status = 'running' AND started_at < $cutoff
  `).get({ $cutoff: new Date(Date.now() - 2 * 3600_000).toISOString() }) as { c?: number } | null;
  const staleCount = Number(staleRunning?.c ?? 0);
  if (staleCount > 0) {
    issues.push({
      code: "stale_agent_jobs",
      label: "超过 2 小时仍在 running 的 job",
      count: staleCount,
      detail: "多为进程重启未收尾，会让「补账进行中」显示不准。",
      affects_billing: false,
      action: "重启服务会自动复位。",
    });
  }

  return issues;
}

/** 补账进度：近 7 天 backfill job 的 running / 已完成 / 仍未补上的失败 */
export function backfillProgress(db: Database, coverage: CoverageStat[]): ReconcileReport["progress"] {
  const since = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const unresolved = listUnresolvedFailures(db, since);
  const stat = (kind: BackfillKind): BackfillProgressStat => {
    const row = db.query(`
      SELECT
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS succeeded
      FROM agent_jobs
      WHERE trigger = 'backfill' AND agent_id = $agentId AND started_at >= $since
    `).get({ $agentId: agentIdForKind(kind), $since: since }) as { running?: number; succeeded?: number } | null;
    const failed = unresolved.filter((item) => item.kind === kind).length;
    const item = coverage.find((c) => c.kind === kind);
    return {
      running: Number(row?.running ?? 0),
      succeeded: Number(row?.succeeded ?? 0),
      failed,
      pending: item?.missing ?? 0,
      in_progress: item?.in_progress ?? 0,
    };
  };
  return { summary: stat("summary"), matter: stat("matter") };
}

/**
 * 生成完整对账报告。
 * status 判定：
 * - ok：无缺口、无定价盲区、无完整性硬伤
 * - pending：有缺口但正在消化（有 running）
 * - attention：有缺口但没有任何进展，或存在定价盲区/硬伤
 */
export function buildReconcileReport(db: Database): ReconcileReport {
  const coverage = [summaryCoverage(db), matterCoverage(db)];
  const failures = failureBuckets(db);
  const pricing = pricingGaps(db);
  const integrity = integrityIssues(db);

  // 缺口判定：与 backfillGap 同口径（排除仍在实时链路上的会话），两者数字必须一致。
  const summaryGap = backfillGap(db, "summary", { batchSize: 1 }).total;
  const matterGap = backfillGap(db, "matter", { batchSize: 1 }).total;

  // 正在归档 vs 真缺口：按 running backfill job 覆盖的实际会话数统计，避免 10 个会话的批次只算 1
  const runningSummary = runningInProgressCount(db, "summary");
  const runningMatter = runningInProgressCount(db, "matter");

  for (const item of coverage) {
    const gap = item.kind === "summary" ? summaryGap : matterGap;
    const inProgress = Math.min(gap, item.kind === "summary" ? runningSummary : runningMatter);
    // in_progress 是 running 中的会话数；missing 是真缺口（无产物 + 不在归档中）
    item.in_progress = inProgress;
    item.missing = Math.max(0, gap - inProgress);
    item.percent = percent(item.covered, item.covered + gap);
  }

  // coverage 已更新，现在算 progress（包含 pending/in_progress）
  const progress = backfillProgress(db, coverage);

  const running = progress.summary.running + progress.matter.running;

  // 真缺口 = missing（不包括正在归档）
  const summaryMissing = coverage.find((c) => c.kind === "summary")?.missing ?? 0;
  const matterMissing = coverage.find((c) => c.kind === "matter")?.missing ?? 0;

  let status: ReconcileReport["status"] = "ok";
  if (pricing.gaps.length > 0 || integrity.some((i) => i.affects_billing)) {
    status = "attention";
  } else if (summaryMissing + matterMissing > 0 || running > 0) {
    status = running > 0 ? "pending" : "attention";
  }

  const hints: string[] = [];
  // 只提示真缺口（missing），正在归档的不提示
  if (summaryMissing + matterMissing > 0) {
    const parts: string[] = [];
    if (summaryMissing > 0) parts.push(`摘要 ${summaryMissing}`);
    if (matterMissing > 0) parts.push(`事项 ${matterMissing}`);
    hints.push(`待补缺口：${parts.join("、")} 个会话`);
  }
  if (pricing.gaps.length > 0) {
    const realModels = pricing.gaps.filter((g) => g.kind !== "route-alias");
    const aliasModels = pricing.gaps.filter((g) => g.kind === "route-alias");
    if (realModels.length > 0) {
      hints.push(`${realModels.length} 个真实模型缺定价（${realModels.slice(0, 3).map((g) => g.model).join("、")}${realModels.length > 3 ? " 等" : ""}），共 ${pricing.unknown_model_tokens.toLocaleString()} tokens 计为 0`);
    }
    if (aliasModels.length > 0) {
      hints.push(`${aliasModels.length} 个是旧路由别名（${aliasModels.slice(0, 3).map((g) => g.model).join("、")}${aliasModels.length > 3 ? " 等" : ""}），需回填真实模型而非补价`);
    }
  }
  if (status === "ok") hints.push("账已平：摘要与事项全覆盖，定价无盲区");

  return {
    generated_at: new Date().toISOString(),
    coverage,
    failures,
    pricing,
    integrity,
    progress,
    status,
    hints,
  };
}
