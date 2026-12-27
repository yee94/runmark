import type { Database } from "bun:sqlite";

/** 离线补偿的两类缺口：会话摘要（逐会话）与事项归档（跨会话聚类） */
export type BackfillKind = "summary" | "matter";

export type BackfillGap = {
  kind: BackfillKind;
  /** 缺口总量 */
  total: number;
  /** 本批建议处理的会话（从最旧开始，补偿按会话时间顺序重建） */
  sessionIds: string[];
  /** 本批之后剩余 */
  remaining: number;
};

/** 有内容的顶层会话：有 token 或有请求轮次，且非 subagent */
const CONTENT_TOP_LEVEL = `
  s.parent_session_id IS NULL
  AND (s.total_tokens > 0 OR s.request_count > 0)
`;

/**
 * 仍在实时链路上的会话不算缺口：刚结束不久的会话由 chat_event 触发器处理，
 * 补账若抢跑会重复生成。
 * 用各来源时间戳的最大值与 ISO 格式 cutoff 比较，避免 SQLite datetime() 空格格式
 * 与 ISO 'T' 字符串比较错位，也避免旧 ended_at 遮蔽后续追加的新消息。
 */
const ACTIVE_WINDOW_MINUTES = 15;
const RECENT_FAILURE_DEFER_HOURS = 24;

function activeCutoffIso(): string {
  return new Date(Date.now() - ACTIVE_WINDOW_MINUTES * 60_000).toISOString();
}

function recentFailureCutoffIso(): string {
  return new Date(Date.now() - RECENT_FAILURE_DEFER_HOURS * 3600_000).toISOString();
}

const NOT_RECENTLY_ACTIVE = `
  (
    SELECT MAX(ts) FROM (
      SELECT s.started_at AS ts
      UNION ALL
      SELECT s.ended_at AS ts WHERE s.ended_at IS NOT NULL
      UNION ALL
      SELECT MAX(t.created_at) AS ts FROM turns t WHERE t.session_id = s.id
      UNION ALL
      SELECT MAX(m.created_at) AS ts FROM messages m WHERE m.session_id = s.id
    )
  ) < $cutoff
`;

/** 从 agent_jobs 的 input_json / target_session_id 解析完整批次会话 ID 列表 */
export function extractJobSessionIds(row: { target_session_id?: string | null; input_json?: string | null }): string[] {
  const ids = new Set<string>();
  if (row.input_json) {
    try {
      const parsed = JSON.parse(row.input_json) as { session_ids?: unknown; session_id?: unknown };
      if (Array.isArray(parsed.session_ids)) {
        for (const id of parsed.session_ids) {
          if (typeof id === "string" && id.trim()) ids.add(id.trim());
        }
      }
      if (typeof parsed.session_id === "string" && parsed.session_id.trim()) ids.add(parsed.session_id.trim());
    } catch {
      // 忽略损坏的 input_json，回退到 target_session_id
    }
  }
  if (typeof row.target_session_id === "string" && row.target_session_id.trim()) {
    ids.add(row.target_session_id.trim());
  }
  return [...ids];
}

/** 近期补账失败过的会话沉底，避免单个持续失败的旧会话卡死整条队列 */
function recentBackfillFailures(db: Database, agentId: string): string {
  const rows = db.query(`
    SELECT target_session_id, input_json FROM agent_jobs
    WHERE agent_id = $agentId AND trigger = 'backfill' AND status = 'failed' AND finished_at >= $cutoff
  `).all({ $agentId: agentId, $cutoff: recentFailureCutoffIso() }) as Array<{
    target_session_id: string | null; input_json: string | null;
  }>;
  return JSON.stringify([...new Set(rows.flatMap(extractJobSessionIds))]);
}

/** 需要生成摘要的会话：有内容但 session_summaries 无记录且未被跳过。按会话开始时间从旧到新，近期失败沉底 */
export function listSessionsNeedingSummary(db: Database, limit?: number): string[] {
  const params: Record<string, string | number> = {
    $cutoff: activeCutoffIso(),
    $failedIds: recentBackfillFailures(db, "agent-session-summary"),
  };
  if (limit) params.$limit = limit;
  const rows = db.query(`
    SELECT s.id FROM sessions s
    WHERE ${CONTENT_TOP_LEVEL}
      AND ${NOT_RECENTLY_ACTIVE}
      AND NOT EXISTS (SELECT 1 FROM session_summaries ss WHERE ss.session_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM summary_skipped_sessions sk WHERE sk.session_id = s.id)
    ORDER BY s.id IN (SELECT value FROM json_each($failedIds)), s.started_at ASC
    ${limit ? "LIMIT $limit" : ""}
  `).all(params) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/**
 * 需要归档事项的会话：有内容但未出现在任何 matter_sessions 且未被跳过。
 * 按项目聚类排序（repo_url 优先，其次 directory），同项目连续，再按会话开始时间从旧到新——
 * 让同一件事的会话落在同一批 plan 里被一起归并，而不是跨项目混批各建一条。
 */
export function listSessionsNeedingMatter(db: Database, limit?: number): string[] {
  const params: Record<string, string | number> = {
    $cutoff: activeCutoffIso(),
    $failedIds: recentBackfillFailures(db, "agent-matter-archive"),
  };
  if (limit) params.$limit = limit;
  const rows = db.query(`
    SELECT s.id FROM sessions s
    WHERE ${CONTENT_TOP_LEVEL}
      AND ${NOT_RECENTLY_ACTIVE}
      AND NOT EXISTS (SELECT 1 FROM matter_sessions ms WHERE ms.session_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM matter_skipped_sessions sk WHERE sk.session_id = s.id)
    ORDER BY s.id IN (SELECT value FROM json_each($failedIds)), COALESCE(s.repo_url, s.directory, ''), s.started_at ASC
    ${limit ? "LIMIT $limit" : ""}
  `).all(params) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/** 取一批缺口会话。batchSize 默认 10（摘要）/ 6（事项，prompt 体积敏感） */
export function backfillGap(
  db: Database,
  kind: BackfillKind,
  options?: { batchSize?: number; offset?: number },
): BackfillGap {
  if (kind !== "summary" && kind !== "matter") {
    throw new Error(`backfillGap: unknown kind '${kind}' (expected summary|matter)`);
  }
  const list = kind === "summary" ? listSessionsNeedingSummary : listSessionsNeedingMatter;
  const defaultBatch = kind === "summary" ? 10 : 6;
  const batchSize = Math.max(1, options?.batchSize ?? defaultBatch);
  const offset = Math.max(0, options?.offset ?? 0);
  const all = list(db);
  return {
    kind,
    total: all.length,
    sessionIds: all.slice(offset, offset + batchSize),
    remaining: Math.max(0, all.length - offset - batchSize),
  };
}

/**
 * 业务性跳过留痕：内容产物会话或无法生成摘要/事项的会话标记后不再重复进入缺口。
 * 已有真实产物的会话不记录；重复标记幂等。
 */
export function markSessionsSkipped(
  db: Database,
  sessionIds: string[],
  reason: string,
  kind: BackfillKind = "matter",
): number {
  const ids = [...new Set(sessionIds.filter(Boolean))];
  if (!ids.length) return 0;
  const now = new Date().toISOString();
  const sql = kind === "summary"
    ? `
      INSERT OR IGNORE INTO summary_skipped_sessions (session_id, reason, created_at)
      SELECT $sid, $reason, $now
      WHERE EXISTS (SELECT 1 FROM sessions WHERE id = $sid)
        AND NOT EXISTS (SELECT 1 FROM session_summaries WHERE session_id = $sid)
    `
    : `
      INSERT OR IGNORE INTO matter_skipped_sessions (session_id, reason, created_at)
      SELECT $sid, $reason, $now
      WHERE EXISTS (SELECT 1 FROM sessions WHERE id = $sid)
        AND NOT EXISTS (SELECT 1 FROM matter_sessions WHERE session_id = $sid)
    `;
  const insert = db.query(sql);
  let marked = 0;
  db.transaction(() => {
    for (const sid of ids) marked += insert.run({ $sid: sid, $reason: reason, $now: now }).changes;
  })();
  return marked;
}
