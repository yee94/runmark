import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { displayCny } from "./currency";
import { groupModelSources } from "./model-stats";
import { beijingDateStart, beijingParts, resolveStatsRange, turnsTimeClause } from "./stats";
import { normalizeRepositoryRemote } from "./repository";
import { usageReady, usageSource } from "./usage-cache";

export const UNASSIGNED_PROJECT = "unassigned";
export const workflowStages = ["doing", "review", "blocked", "done"] as const;
type Stage = typeof workflowStages[number];
type StoredStage = Stage | "todo";
type Project = { id: string; name: string; repo: string | null; aliases: string[]; strictRepository?: boolean };
type State = {
  matter_id: string;
  project_id: string;
  stage: StoredStage;
  revision: number;
  locked: number;
  public_title: string | null;
  changed_at: string;
  evidence_at: string | null;
};
type Card = State & { title: string; no: string };
export type Evidence = { id: string; session_id: string; role: string; content: string; created_at: string; cursor: number };
export type GeneratedBoard = {
  project_id: string;
  name: string;
  repo: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
};
export type BoardAdminSummary = GeneratedBoard & {
  today_tokens: number;
  today_cny: number;
  total_tokens: number;
  total_cny: number;
  active_matters: number;
  total_matters: number;
  active_sessions: number;
  shares_count: number;
  last_activity_at: string | null;
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const DONE_WINDOW_MS = 14 * 86_400_000;
const STALE_LEGACY_MS = 3 * 86_400_000;
/** 待验收默认窗口期：超时未退回自动推进为已完成（30 分钟） */
export const REVIEW_AUTO_DONE_MS = 30 * 60_000;
/** 进行中超时未活跃窗口期：超过 90 分钟无新对话自动推进至待验收 */
export const DOING_AUTO_REVIEW_MS = 90 * 60_000;

export function repositoryIdentity(raw: string | null): string | null {
  if (!raw) return null;
  try { return normalizeRepositoryRemote(raw); } catch { return null; }
}

function projectId(repo: string | null): string {
  return repo ? digest(repo).slice(0, 32) : UNASSIGNED_PROJECT;
}

export function isWorkflowStage(value: unknown): value is Stage {
  return workflowStages.some((stage) => value === stage);
}

export function supportsAutomaticStage(stage: Stage, previous: StoredStage | undefined, evidence: Evidence, quote: string) {
  if (stage === "done") {
    const offset = evidence.content.indexOf(quote);
    const context = evidence.content.slice(Math.max(0, offset - 24), offset + quote.length + 24);
    // 只要上下文没有明确否定/待修信号，允许用户认可或助手明确交付/测试通过/上线后直接推进为已完成
    const negated = /未通过|不通过|没通过|未验收|还没|还未|不算|暂不|不能|不要|失败|报错|仍有问题|继续修|\bnot\b|\bfailed\b|\bpending\b/i.test(context);
    if (negated) return false;
    if (evidence.role === "user") {
      return /(?:验收|验过).{0,8}(?:通过|OK|可以|没问题)|确认完成|确认已完成|可以关闭|已验收|不错|很好|可以了|没问题|好了|行了|搞定|完美|谢谢|辛苦|\bok\b|\blgtm\b|\baccepted\b|\bapproved\b|\bdone\b/i.test(quote);
    }
    // 助手明确完成交付、测试通过、构建/部署成功时也可推进到已完成
    return /已完成|已修复|已上线|已部署|已合入|已提交|全部通过|测试通过|验证通过|已解决|已搞定|已生效|\bdeployed\b|\bmerged\b|\bpassed\b|\bcompleted\b|\bfixed\b/i.test(quote);
  }
  if (previous === "done") {
    return evidence.role === "user" && /重开|重新打开|退回|不通过|没通过|又出现|仍然存在|不对|不行|报错|有问题|还没|reopen|regression|not accepted/i.test(quote);
  }
  return true;
}

const cachedSessions = "(SELECT session_id AS id, parent_session_id, repo_url FROM temp.usage_sessions)";
const projectSessions = (project: Project, sessions: string) => `
  WITH RECURSIVE project_sessions(id) AS (
    SELECT s.id FROM ${sessions} s
    WHERE (s.parent_session_id IS NULL OR NOT EXISTS (SELECT 1 FROM ${sessions} p WHERE p.id = s.parent_session_id))
      AND ${project.id === UNASSIGNED_PROJECT
        ? "(s.repo_url IS NULL OR s.repo_url NOT IN (SELECT value FROM json_each($aliases)))"
        : "s.repo_url IN (SELECT value FROM json_each($aliases))"}
    UNION
    SELECT s.id FROM ${sessions} s JOIN project_sessions p ON s.parent_session_id = p.id
    ${project.strictRepository ? "WHERE s.repo_url IN (SELECT value FROM json_each($aliases))" : ""}
  )
`;

function stateFields(state: State) {
  return { project_id: state.project_id, stage: state.stage, locked: Boolean(state.locked), public_title: state.public_title };
}

function foldTitle(title: string) {
  return title.normalize("NFKC").trim().toLowerCase().replace(/[\p{P}\p{Z}]+/gu, "");
}

export class ProjectBoard {
  constructor(private db: Database) {}

  projects(): Project[] {
    const projects = new Map<string, Project>();
    const sessions = usageReady(this.db) ? cachedSessions : "sessions";
    const unassigned = { id: UNASSIGNED_PROJECT, name: "未归类", repo: null, aliases: [] as string[] };
    const remotes = this.db.query<{ repo_url: string }, []>(
      `SELECT DISTINCT s.repo_url FROM ${sessions} s WHERE s.repo_url IS NOT NULL
        AND (s.parent_session_id IS NULL OR NOT EXISTS (SELECT 1 FROM ${sessions} p WHERE p.id = s.parent_session_id))`,
    ).all();
    for (const { repo_url } of remotes) {
      const repo = repositoryIdentity(repo_url);
      if (!repo) continue;
      unassigned.aliases.push(repo_url);
      const id = projectId(repo);
      const project = projects.get(id) ?? { id, name: repo.split("/").at(-1)!, repo, aliases: [] };
      project.aliases.push(repo_url);
      projects.set(id, project);
    }
    return [...projects.values()].sort((a, b) => a.name.localeCompare(b.name)).concat(unassigned);
  }

  metricsProject(boardId: string, matches: (remote: string) => boolean): Project | null {
    const board = this.generatedBoard(boardId, true);
    if (!board?.repo) return null;
    const aliases = this.db.query<{ repo_url: string }, []>(`SELECT DISTINCT repo_url FROM sessions WHERE repo_url IS NOT NULL`)
      .all().map(({ repo_url }) => repo_url).filter(matches);
    return { id: board.project_id, name: board.name, repo: board.repo, aliases, strictRepository: true };
  }

  generatedBoards(onlyEnabled = false): GeneratedBoard[] {
    const rows = this.db.query<{ project_id: string; name: string; repo: string | null; enabled: number; created_at: string; updated_at: string }, []>(
      `SELECT project_id, name, repo, enabled, created_at, updated_at FROM project_boards
       ${onlyEnabled ? "WHERE enabled = 1" : ""}
       ORDER BY created_at DESC, project_id`,
    ).all();
    return rows.map((row) => ({
      ...row,
      enabled: Boolean(row.enabled),
      updated_at: row.updated_at || row.created_at,
    }));
  }

  generatedBoard(projectIdValue: string, onlyEnabled = false): GeneratedBoard | null {
    const row = this.db.query<{ project_id: string; name: string; repo: string | null; enabled: number; created_at: string; updated_at: string }, [string]>(
      `SELECT project_id, name, repo, enabled, created_at, updated_at FROM project_boards
       WHERE project_id = ?${onlyEnabled ? " AND enabled = 1" : ""}`,
    ).get(projectIdValue);
    if (!row) return null;
    return { ...row, enabled: Boolean(row.enabled), updated_at: row.updated_at || row.created_at };
  }

  generateBoard(project: Project): { board: GeneratedBoard; created: boolean } {
    const existing = this.generatedBoard(project.id);
    if (existing) {
      if (!existing.enabled) {
        const updated = this.setBoardEnabled(project.id, true)!;
        return { board: updated, created: false };
      }
      return { board: existing, created: false };
    }
    const now = new Date().toISOString();
    this.db.query("INSERT INTO project_boards (project_id, name, repo, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)")
      .run(project.id, project.name, project.repo, now, now);
    return {
      board: { project_id: project.id, name: project.name, repo: project.repo, enabled: true, created_at: now, updated_at: now },
      created: true,
    };
  }

  setBoardEnabled(projectIdValue: string, enabled: boolean): GeneratedBoard | null {
    const now = new Date().toISOString();
    const res = this.db.query("UPDATE project_boards SET enabled = ?, updated_at = ? WHERE project_id = ?")
      .run(enabled ? 1 : 0, now, projectIdValue);
    if (!res.changes) return null;
    return this.generatedBoard(projectIdValue);
  }

  deleteBoard(projectIdValue: string): boolean {
    return this.db.transaction(() => {
      this.db.query("DELETE FROM project_board_shares WHERE project_id = ?").run(projectIdValue);
      this.db.query("UPDATE project_board_publications SET enabled = 0, revision = revision + 1 WHERE project_id = ?").run(projectIdValue);
      return this.db.query("DELETE FROM project_boards WHERE project_id = ?").run(projectIdValue).changes > 0;
    })();
  }

  boardAdminSummaries(): BoardAdminSummary[] {
    const now = new Date();
    const { year, month, day } = beijingParts(now);
    const todayStart = beijingDateStart(year, month, day).toISOString();
    const tenMinAgo = new Date(now.getTime() - 10 * 60_000).toISOString();
    const nowIso = now.toISOString();
    const allProjects = new Map(this.projects().map((p) => [p.id, p]));
    const cached = usageReady(this.db);
    const lastTurn = cached ? "t.last_created_at" : "t.created_at";
    const rows = this.generatedBoards(false);
    const sharesCountQuery = this.db.query<{ count: number }, [string, string]>(
      "SELECT COUNT(*) AS count FROM project_board_shares WHERE project_id = ? AND expires_at > ?",
    );
    const mattersQuery = this.db.query<{ active_matters: number; total_matters: number }, [string]>(`
      SELECT
        SUM(CASE WHEN w.stage != 'done' THEN 1 ELSE 0 END) AS active_matters,
        COUNT(*) AS total_matters
      FROM matter_workflow w JOIN matter_archives a ON a.id = w.matter_id
      WHERE w.project_id = ? AND a.status != 'archived'
    `);
    return rows.map((entry) => {
      const proj = allProjects.get(entry.project_id);
      let todayTokens = 0;
      let todayUsd = 0;
      let totalTokens = 0;
      let totalUsd = 0;
      let activeSessions = 0;
      let lastActivityAt: string | null = null;
      if (proj) {
        const baseParams = { $aliases: JSON.stringify(proj.aliases) };
        const stat = this.db.query<{
          today_tokens: number;
          today_usd: number;
          total_tokens: number;
          total_usd: number;
          active_sessions: number;
          last_activity_at: string | null;
        }, typeof baseParams & { $todayStart: string; $tenMinAgo: string }>(`
          ${projectSessions(proj, cached ? cachedSessions : "sessions")}
          SELECT
            COALESCE(SUM(CASE WHEN t.created_at >= $todayStart THEN t.total_tokens ELSE 0 END), 0) AS today_tokens,
            COALESCE(SUM(CASE WHEN t.created_at >= $todayStart THEN t.cost_usd ELSE 0 END), 0) AS today_usd,
            COALESCE(SUM(t.total_tokens), 0) AS total_tokens,
            COALESCE(SUM(t.cost_usd), 0) AS total_usd,
            COUNT(DISTINCT CASE WHEN ${lastTurn} >= $tenMinAgo THEN t.session_id END) AS active_sessions,
            MAX(${lastTurn}) AS last_activity_at
          FROM ${cached ? "temp.usage_hours" : "turns"} t JOIN project_sessions p ON p.id = t.session_id
        `).get({ ...baseParams, $todayStart: todayStart, $tenMinAgo: tenMinAgo });
        if (stat) {
          todayTokens = stat.today_tokens;
          todayUsd = stat.today_usd;
          totalTokens = stat.total_tokens;
          totalUsd = stat.total_usd;
          activeSessions = stat.active_sessions;
          lastActivityAt = stat.last_activity_at;
        }
      }
      const m = mattersQuery.get(entry.project_id);
      const s = sharesCountQuery.get(entry.project_id, nowIso);
      return {
        ...entry,
        name: proj?.name ?? entry.name,
        repo: proj?.repo ?? entry.repo,
        today_tokens: todayTokens,
        today_cny: displayCny(todayUsd),
        total_tokens: totalTokens,
        total_cny: displayCny(totalUsd),
        active_matters: m?.active_matters ?? 0,
        total_matters: m?.total_matters ?? 0,
        active_sessions: activeSessions,
        shares_count: s?.count ?? 0,
        last_activity_at: lastActivityAt,
      };
    });
  }

  sessionProject(sessionId: string): string {
    const root = this.db.query<{ repo_url: string | null }, { $id: string }>(`
      WITH RECURSIVE lineage(id, parent_session_id, repo_url) AS (
        SELECT id, parent_session_id, repo_url FROM sessions WHERE id = $id
        UNION
        SELECT s.id, s.parent_session_id, s.repo_url FROM sessions s JOIN lineage l ON l.parent_session_id = s.id
      )
      SELECT repo_url FROM lineage l WHERE NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = l.parent_session_id)
    `).get({ $id: sessionId });
    return projectId(repositoryIdentity(root?.repo_url ?? null));
  }

  syncLegacyMatters() {
    const staleCutoff = new Date(Date.now() - STALE_LEGACY_MS).toISOString();
    this.db.transaction(() => {
      // 历史 todo 项迁移：已完结归档或超过 3 天未动过的旧 todo 归入已完成，其余全部归入进行中
      this.db.query(`
        UPDATE matter_workflow
        SET stage = CASE
          WHEN changed_at < ? OR EXISTS (SELECT 1 FROM matter_archives a WHERE a.id = matter_workflow.matter_id AND a.status = 'done')
            THEN 'done'
          ELSE 'doing'
        END
        WHERE stage = 'todo'
      `).run(staleCutoff);

      const missing = this.db.query<{ id: string; status: string; updated_at: string }, []>(`
        SELECT a.id, a.status, a.updated_at FROM matter_archives a LEFT JOIN matter_workflow w ON w.matter_id = a.id
        WHERE w.matter_id IS NULL AND a.status != 'archived'
      `).all();
      if (!missing.length) return;
      const links = this.db.query<{ session_id: string }, [string]>("SELECT session_id FROM matter_sessions WHERE matter_id = ?");
      const insert = this.db.query("INSERT OR IGNORE INTO matter_workflow (matter_id, project_id, stage, changed_at) VALUES (?, ?, ?, ?)");
      for (const matter of missing) {
        const projects = new Set(links.all(matter.id).map(({ session_id }) => this.sessionProject(session_id)));
        const stage: Stage = matter.status === "done" || matter.updated_at < staleCutoff ? "done" : "doing";
        insert.run(matter.id, projects.size === 1 ? [...projects][0] : UNASSIGNED_PROJECT, stage, matter.updated_at);
      }
    })();
  }

  /**
   * 激进时间窗口自动推进：
   * 1. 待验收（review）超过 REVIEW_AUTO_DONE_MS（默认 30 分钟）无人退回，自动推进至已完成（done）
   * 2. 进行中（doing）超过 DOING_AUTO_REVIEW_MS（默认 90 分钟）无活跃进展，自动推进至待验收（review）
   * 仅作用于未锁定的事项，并写入真实 matter_workflow_events 供看板回放。
   */
  autoAdvanceStaleMatters(projectIdFilter?: string, nowMs = Date.now()) {
    const reviewCutoff = new Date(nowMs - REVIEW_AUTO_DONE_MS).toISOString();
    const doingCutoff = new Date(nowMs - DOING_AUTO_REVIEW_MS).toISOString();
    const whereProject = projectIdFilter ? "AND w.project_id = ?" : "";
    const params = projectIdFilter ? [projectIdFilter] : [];
    const candidates = this.db.query<State & { last_session_activity: string | null }, string[]>(`
      SELECT w.*,
        (
          SELECT MAX(COALESCE(t.created_at, s.ended_at, s.started_at))
          FROM matter_sessions ms
          JOIN sessions s ON s.id = ms.session_id
          LEFT JOIN turns t ON t.session_id = s.id
          WHERE ms.matter_id = w.matter_id
        ) AS last_session_activity
      FROM matter_workflow w
      JOIN matter_archives a ON a.id = w.matter_id
      WHERE a.status != 'archived'
        AND w.locked = 0
        AND w.stage IN ('review', 'doing')
        ${whereProject}
    `).all(...params);

    const moved: Array<{ matter_id: string; from: StoredStage; to: Stage }> = [];
    for (const row of candidates) {
      const latestAt = [row.changed_at, row.evidence_at, row.last_session_activity]
        .filter((v): v is string => Boolean(v))
        .sort()
        .at(-1) ?? row.changed_at;

      if (row.stage === "review" && latestAt <= reviewCutoff) {
        const res = this.change(
          row.matter_id,
          row.revision,
          { stage: "done" },
          "agent-matter-workflow:window",
          `待验收超过 ${Math.round(REVIEW_AUTO_DONE_MS / 60_000)} 分钟无退回，默认验收通过`,
        );
        if (res?.changed) moved.push({ matter_id: row.matter_id, from: "review", to: "done" });
      } else if (row.stage === "doing" && latestAt <= doingCutoff) {
        const res = this.change(
          row.matter_id,
          row.revision,
          { stage: "review" },
          "agent-matter-workflow:window",
          `进行中超过 ${Math.round(DOING_AUTO_REVIEW_MS / 60_000)} 分钟无新对话，自动推入待验收`,
        );
        if (res?.changed) moved.push({ matter_id: row.matter_id, from: "doing", to: "review" });
      }
    }
    return moved;
  }

  cards(project: string): Card[] {
    return this.db.query<Card, [string]>(`
      SELECT w.*, a.title, a.no FROM matter_workflow w JOIN matter_archives a ON a.id = w.matter_id
      WHERE w.project_id = ? AND a.status != 'archived' ORDER BY w.changed_at DESC, w.matter_id
    `).all(project);
  }

  visibleCards(project: string, range: string, bounds: { from: string | null; to: string | null }): { cards: Card[]; hidden_done_count: number } {
    const all = this.cards(project);
    const doneCutoff = range === "all"
      ? null
      : bounds.from ?? new Date(Date.now() - DONE_WINDOW_MS).toISOString();
    let hiddenDone = 0;
    const cards: Card[] = [];
    for (const card of all) {
      const stage: Stage = card.stage === "todo" ? "doing" : card.stage;
      if (stage === "done" && doneCutoff) {
        if (card.changed_at < doneCutoff || (bounds.to && card.changed_at > bounds.to)) {
          hiddenDone += 1;
          continue;
        }
      }
      cards.push(stage === card.stage ? card : { ...card, stage });
    }
    return { cards, hidden_done_count: hiddenDone };
  }

  private snapshotBounds(range: string, now: Date) {
    const { year, month, day } = beijingParts(now);
    return range === "yesterday"
      ? { from: beijingDateStart(year, month, day - 1).toISOString(), to: new Date(beijingDateStart(year, month, day).getTime() - 1).toISOString() }
      : range === "30d"
        ? { from: new Date(now.getTime() - 30 * 86_400_000).toISOString(), to: now.toISOString() }
        : resolveStatsRange(range, {}, now);
  }

  metricsSnapshot(project: Project, range: string, now = new Date(), allCards = this.cards(project.id)) {
    return this.metricsForRanges(project, [range], now, allCards).get(range)!;
  }

  /** 一轮发布的五个时间范围共用项目归属、累计值、实时速率和热力图。 */
  metricsForRanges(project: Project, ranges: readonly string[], now: Date, allCards = this.cards(project.id)) {
    const { ids } = this.db.query<{ ids: string }, { $aliases: string }>(`
      ${projectSessions(project, usageReady(this.db) ? cachedSessions : "sessions")} SELECT json_group_array(id) AS ids FROM project_sessions
    `).get({ $aliases: JSON.stringify(project.aliases) })!;
    const shared = this.sharedMetrics(ids, now, allCards);
    return new Map(ranges.map(range => [range, { ...this.rangeMetrics(ids, range, now), ...shared }]));
  }

  private rangeMetrics(ids: string, range: string, now: Date) {
    const bounds = this.snapshotBounds(range, now);
    const params = { $ids: ids, $from: bounds.from, $to: bounds.to };
    const source = usageSource(this.db, bounds);
    const bucketFormat = range === "today" || range === "yesterday" ? "%Y-%m-%d %H:00" : "%Y-%m-%d";
    const buckets = this.db.query<{ bucket: string; tokens: number; usd: number; turns: number }, typeof params>(`
      SELECT STRFTIME('${bucketFormat}', t.created_at, '+8 hours') AS bucket,
        COALESCE(SUM(t.total_tokens), 0) AS tokens, COALESCE(SUM(t.cost_usd), 0) AS usd, SUM(t.turn_count) AS turns
      FROM ${source} t WHERE t.session_id IN (SELECT value FROM json_each($ids))
        AND ${turnsTimeClause("t", bounds)} GROUP BY bucket ORDER BY bucket
    `).all(params);
    const totals = buckets.reduce((total, day) => ({
      tokens: total.tokens + day.tokens, usd: total.usd + day.usd, turns: total.turns + day.turns,
    }), { tokens: 0, usd: 0, turns: 0 });
    const hourly = bucketFormat.includes("%H");
    const step = hourly ? 3_600_000 : 86_400_000;
    const floor = (date: string) => Math.floor((Date.parse(date) + 8 * 3_600_000) / step) * step;
    const end = floor(bounds.to ?? now.toISOString());
    const first = bounds.from ? floor(bounds.from) : buckets[0] ? Date.parse(`${buckets[0].bucket}T00:00:00Z`) : end;
    const start = Math.max(first, end - step * 91);
    const lookup = new Map(buckets.map((bucket) => [bucket.bucket, bucket]));
    const trend = [];
    for (let at = start; buckets.length && at <= end; at += step) {
      const bucket = new Date(at).toISOString().slice(0, hourly ? 16 : 10).replace("T", " ");
      trend.push(lookup.get(bucket) ?? { bucket, tokens: 0, usd: 0, turns: 0 });
    }

    const modelSources = this.db.query<{ model: string; provider: string; tokens: number; usd: number; turns: number }, typeof params>(`
      SELECT t.model, t.provider, COALESCE(SUM(t.total_tokens), 0) AS tokens, COALESCE(SUM(t.cost_usd), 0) AS usd, SUM(t.turn_count) AS turns
      FROM ${source} t WHERE t.session_id IN (SELECT value FROM json_each($ids))
        AND ${turnsTimeClause("t", bounds)} AND t.model != ''
      GROUP BY t.model, t.provider
    `).all(params);
    const models = groupModelSources(modelSources).map(({ model, sources }) => {
      const totals = { tokens: 0, usd: 0, turns: 0 };
      for (const row of sources) {
        totals.tokens += row.tokens;
        totals.usd += row.usd;
        totals.turns += row.turns;
      }
      return { model, ...totals, cny: displayCny(totals.usd) };
    }).sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model)).slice(0, 8);
    return { stats: { ...totals, cny: displayCny(totals.usd), trend, trend_limited: start > first }, models };
  }

  private sharedMetrics(ids: string, now: Date, allCards: Card[]) {
    const { year, month, day } = beijingParts(now);
    const todayStart = beijingDateStart(year, month, day).toISOString();
    const baseParams = { $ids: ids };
    const tenMinAgo = new Date(now.getTime() - 10 * 60_000).toISOString();
    const oneHourAgo = new Date(now.getTime() - 60 * 60_000).toISOString();
    const liveRow = this.db.query<{
      active_sessions: number;
      today_sessions: number;
      recent_hour_tokens: number;
      recent_hour_usd: number;
      today_tokens: number;
      today_usd: number;
    }, typeof baseParams & { $tenMinAgo: string; $oneHourAgo: string; $todayStart: string }>(`
      SELECT
        COUNT(DISTINCT session_id) FILTER (WHERE created_at >= $tenMinAgo) AS active_sessions,
        COUNT(DISTINCT session_id) FILTER (WHERE created_at >= $todayStart) AS today_sessions,
        COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= $oneHourAgo), 0) AS recent_hour_tokens,
        COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= $oneHourAgo), 0) AS recent_hour_usd,
        COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= $todayStart), 0) AS today_tokens,
        COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= $todayStart), 0) AS today_usd
      FROM turns INDEXED BY idx_turns_created_at
      WHERE created_at >= MIN($oneHourAgo, $todayStart) AND session_id IN (SELECT value FROM json_each($ids))
    `).get({ ...baseParams, $tenMinAgo: tenMinAgo, $oneHourAgo: oneHourAgo, $todayStart: todayStart })!;
    const elapsedTodayMin = Math.max(1, (now.getTime() - Date.parse(todayStart)) / 60_000);
    const perMinTokens = liveRow.recent_hour_tokens > 0 ? liveRow.recent_hour_tokens / 60 : liveRow.today_tokens / elapsedTodayMin;
    const perMinUsd = liveRow.recent_hour_usd > 0 ? liveRow.recent_hour_usd / 60 : liveRow.today_usd / elapsedTodayMin;

    const source = usageSource(this.db);
    const cumRow = this.db.query<{
      tokens: number;
      usd: number;
      turns: number;
      sessions: number;
      active_days: number;
      models_count: number;
      first_at: string | null;
    }, typeof baseParams>(`
      SELECT
        COALESCE(SUM(t.total_tokens), 0) AS tokens,
        COALESCE(SUM(t.cost_usd), 0) AS usd,
        COALESCE(SUM(t.turn_count), 0) AS turns,
        COUNT(DISTINCT t.session_id) AS sessions,
        COUNT(DISTINCT DATE(t.created_at, '+8 hours')) AS active_days,
        COUNT(DISTINCT CASE WHEN t.model != '' THEN t.model END) AS models_count,
        MIN(t.created_at) AS first_at
      FROM ${source} t WHERE t.session_id IN (SELECT value FROM json_each($ids))
    `).get(baseParams)!;
    const toolRow = this.db.query<{ tool_calls: number; additions: number; deletions: number }, typeof baseParams>(`
      SELECT COALESCE(SUM(tool_calls), 0) AS tool_calls, COALESCE(SUM(additions), 0) AS additions, COALESCE(SUM(deletions), 0) AS deletions
      FROM ${usageReady(this.db) ? "temp.usage_sessions" : "(SELECT session_id, 1 AS tool_calls, additions, deletions FROM tool_calls)"}
      WHERE session_id IN (SELECT value FROM json_each($ids))
    `).get(baseParams)!;

    const heatFrom = beijingDateStart(year, month, day - 41).toISOString();
    const heatRows = this.db.query<{ day: string; hour: number; tokens: number; turns: number }, typeof baseParams & { $heatFrom: string }>(`
      SELECT DATE(t.created_at, '+8 hours') AS day,
        CAST(STRFTIME('%H', t.created_at, '+8 hours') AS INTEGER) AS hour,
        COALESCE(SUM(t.total_tokens), 0) AS tokens,
        SUM(t.turn_count) AS turns
      FROM ${source} t WHERE t.session_id IN (SELECT value FROM json_each($ids)) AND t.created_at >= $heatFrom
      GROUP BY day, hour ORDER BY day, hour
    `).all({ ...baseParams, $heatFrom: heatFrom });
    const heatMap = new Map<string, { date: string; tokens: number; turns: number; hours: number[] }>();
    for (let offset = 41; offset >= 0; offset--) {
      const d = new Date(beijingDateStart(year, month, day - offset).getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
      heatMap.set(d, { date: d, tokens: 0, turns: 0, hours: Array(24).fill(0) });
    }
    for (const row of heatRows) {
      const entry = heatMap.get(row.day);
      if (!entry || row.hour < 0 || row.hour > 23) continue;
      entry.hours[row.hour] = row.tokens;
      entry.tokens += row.tokens;
      entry.turns += row.turns;
    }
    const heatmap = [...heatMap.values()];

    const doneCount = allCards.filter((c) => c.stage === "done").length;
    const firstDay = cumRow.first_at ? new Date(Date.parse(cumRow.first_at) + 8 * 3_600_000).toISOString().slice(0, 10) : null;
    const spanDays = firstDay ? Math.max(1, Math.floor((beijingDateStart(year, month, day).getTime() - Date.parse(`${firstDay}T00:00:00+08:00`)) / 86_400_000) + 1) : 0;

    return {
      live: {
        active_sessions: liveRow.active_sessions,
        today_sessions: liveRow.today_sessions,
        per_min_tokens: Math.round(perMinTokens),
        per_min_usd: perMinUsd,
        per_min_cny: displayCny(perMinUsd),
      },
      cumulative: {
        days: spanDays,
        active_days: cumRow.active_days,
        first_day: firstDay,
        tokens: cumRow.tokens,
        usd: cumRow.usd,
        cny: displayCny(cumRow.usd),
        turns: cumRow.turns,
        sessions: cumRow.sessions,
        tool_calls: toolRow.tool_calls,
        additions: toolRow.additions,
        deletions: toolRow.deletions,
        lines_changed: toolRow.additions + toolRow.deletions,
        models_count: cumRow.models_count,
        done_matters: doneCount,
        total_matters: allCards.length,
      },
      heatmap,
    };
  }

  snapshot(project: Project, range: string, shareId?: string) {
    const now = new Date();
    const allCards = this.cards(project.id);
    const metrics = this.metricsSnapshot(project, range, now, allCards);
    const { cards: rawCards, hidden_done_count } = this.visibleCards(project.id, range, this.snapshotBounds(range, now));
    const cardById = new Map(allCards.map((c) => [c.matter_id, c]));
    const cards = rawCards.map((card) => shareId ? {
      id: digest(`${shareId}:${card.matter_id}`).slice(0, 24),
      title: card.public_title || card.title,
      stage: card.stage,
      changed_at: card.changed_at,
    } : { ...card, id: card.matter_id, locked: Boolean(card.locked) });

    const recentEvents = this.db.query<{
      matter_id: string;
      before_json: string | null;
      after_json: string;
      changed_at: string;
      actor: string;
      reason: string;
    }, [string]>(`
      SELECT e.matter_id, e.before_json, e.after_json, e.changed_at, e.actor, e.reason
      FROM matter_workflow_events e JOIN matter_workflow w ON w.matter_id = e.matter_id
      WHERE w.project_id = ? ORDER BY e.changed_at DESC, e.id DESC LIMIT 40
    `).all(project.id).map((ev) => {
      const before = ev.before_json ? JSON.parse(ev.before_json) : null;
      const after = JSON.parse(ev.after_json);
      const card = cardById.get(ev.matter_id);
      const normStage = (s: string | null | undefined) => (s === "todo" ? "doing" : s ?? null);
      return {
        card_id: shareId ? digest(`${shareId}:${ev.matter_id}`).slice(0, 24) : ev.matter_id,
        title: shareId ? (card?.public_title || card?.title || "事项") : (card?.title ?? "事项"),
        from_stage: normStage(before?.stage),
        to_stage: normStage(after.stage) ?? "doing",
        changed_at: ev.changed_at,
        ...(!shareId ? { reason: ev.reason } : {}),
        auto: !ev.actor.startsWith("manual"),
      };
    }).filter((ev) => ev.from_stage !== ev.to_stage);

    return {
      project: { ...(!shareId ? { id: project.id, repo: project.repo } : {}), name: project.name },
      updated_at: now.toISOString(),
      ...metrics,
      recent_events: recentEvents,
      hidden_done_count,
      cards,
    };
  }

  state(id: string): State | null {
    return this.db.query<State, [string]>(`
      SELECT w.* FROM matter_workflow w JOIN matter_archives a ON a.id = w.matter_id
      WHERE w.matter_id = ? AND a.status != 'archived'
    `).get(id);
  }

  history(id: string) {
    return this.db.query("SELECT * FROM matter_workflow_events WHERE matter_id = ? ORDER BY revision DESC").all(id);
  }

  private audit(before: State | null, after: State, actor: string, reason: string, evidence?: Evidence, quote?: string) {
    this.db.query(`
      INSERT INTO matter_workflow_events
        (matter_id, revision, actor, reason, before_json, after_json, session_id, message_id, quote, changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(after.matter_id, after.revision, actor, reason, before ? JSON.stringify(stateFields(before)) : null,
      JSON.stringify(stateFields(after)), evidence?.session_id ?? null, evidence?.id ?? null, quote ?? null, after.changed_at);
  }

  create(project: string, title: string, actor: string, reason: string, stage: Stage = "doing", evidence?: Evidence, quote?: string, creationId?: string) {
    return this.db.transaction(() => {
      const same = this.cards(project).find((card) => foldTitle(card.title) === foldTitle(title));
      if (same) return { id: same.matter_id, created: false };
      const uuid = creationId ?? randomUUID();
      const id = `matter-${uuid}`;
      const now = new Date().toISOString();
      this.db.query(`
        INSERT INTO matter_archives (id, no, type, status, title, markdown, source_session_count, updated_at)
        VALUES (?, ?, 'Feature', 'active', ?, ?, ?, ?)
      `).run(id, `W-${uuid.slice(0, 8)}`, title, title, Number(Boolean(evidence)), now);
      this.db.query(`
        INSERT INTO matter_workflow (matter_id, project_id, stage, changed_at, evidence_at) VALUES (?, ?, ?, ?, ?)
      `).run(id, project, stage, now, evidence?.created_at ?? null);
      if (evidence) this.link(id, evidence.session_id);
      this.audit(null, this.state(id)!, actor, reason, evidence, quote);
      return { id, created: true };
    })();
  }

  private link(id: string, sessionId: string) {
    const added = this.db.query("INSERT OR IGNORE INTO matter_sessions (matter_id, session_id) VALUES (?, ?)").run(id, sessionId);
    if (added.changes) this.db.query(`
      UPDATE matter_archives SET source_session_count = (SELECT COUNT(*) FROM matter_sessions WHERE matter_id = ?)
      WHERE id = ?
    `).run(id, id);
  }

  change(id: string, expected: number, patch: Partial<Pick<State, "stage" | "project_id" | "locked" | "public_title">>,
    actor: string, reason: string, evidence?: Evidence, quote?: string) {
    return this.db.transaction(() => {
      const before = this.state(id);
      if (!before || before.revision !== expected ||
          (evidence && (before.locked || (before.evidence_at && before.evidence_at >= evidence.created_at) ||
            this.sessionProject(evidence.session_id) !== before.project_id ||
            this.newerManualStage(id, evidence.created_at)))) return null;
      const after = { ...before, ...patch };
      if (evidence) this.link(id, evidence.session_id);
      const changed = JSON.stringify(stateFields(before)) !== JSON.stringify(stateFields(after));
      if (!changed) {
        if (evidence) this.db.query("UPDATE matter_workflow SET evidence_at = ? WHERE matter_id = ?").run(evidence.created_at, id);
        return { state: before, changed: false };
      }
      const now = new Date().toISOString();
      this.db.query(`
        UPDATE matter_workflow SET stage = ?, locked = ?, public_title = ?, project_id = ?, revision = revision + 1,
          changed_at = ?, evidence_at = COALESCE(?, evidence_at) WHERE matter_id = ?
      `).run(after.stage, after.locked, after.public_title, after.project_id, now, evidence?.created_at ?? null, id);
      const state = this.state(id)!;
      this.audit(before, state, actor, reason, evidence, quote);
      return { state, changed: true };
    })();
  }

  private newerManualStage(id: string, evidenceAt: string) {
    return this.db.query(`
      SELECT 1 FROM matter_workflow_events WHERE matter_id = ? AND actor LIKE 'manual%' AND changed_at >= ?
        AND JSON_EXTRACT(before_json, '$.stage') != JSON_EXTRACT(after_json, '$.stage') LIMIT 1
    `).get(id, evidenceAt);
  }

  unread(sessionId: string, limit = 16, localOnly = true): Evidence[] {
    return this.db.query<Evidence, [string, number]>(`
      SELECT m.id, m.session_id, m.role, m.content, m.created_at, a.sequence AS cursor
      FROM memory_message_arrivals a JOIN ${localOnly ? 'local_agent_messages' : 'messages'} m ON m.id = a.message_id
      LEFT JOIN matter_workflow_scans w ON w.session_id = a.session_id
      WHERE a.session_id = ? AND a.sequence > COALESCE(w.last_sequence, 0)
        AND (w.session_id IS NOT NULL OR m.created_at >= STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day'))
        AND m.role IN ('user', 'assistant')
      ORDER BY a.sequence LIMIT ?
    `).all(sessionId, limit);
  }

  checkpoint(sessionId: string, cursor: number) {
    this.db.query(`
      INSERT INTO matter_workflow_scans (session_id, last_sequence) VALUES (?, ?)
      ON CONFLICT(session_id) DO UPDATE SET last_sequence = MAX(last_sequence, excluded.last_sequence)
    `).run(sessionId, cursor);
  }

  pendingSessions(limit = 40, localOnly = true) {
    const generated = new Set(this.generatedBoards(true).map((b) => b.project_id));
    if (!generated.size) return [];
    return this.db.query<{ session_id: string }, [number]>(`
      SELECT m.session_id FROM ${localOnly ? 'local_agent_messages' : 'messages'} m JOIN sessions s ON s.id = m.session_id
      JOIN memory_message_arrivals a ON a.message_id = m.id LEFT JOIN matter_workflow_scans w ON w.session_id = m.session_id
      WHERE a.sequence > COALESCE(w.last_sequence, 0) AND m.role IN ('user', 'assistant')
        AND s.parent_session_id IS NULL AND s.repo_url IS NOT NULL AND s.agent NOT LIKE 'agent-%' AND s.agent != 'runmark'
        AND m.created_at >= STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')
      GROUP BY m.session_id ORDER BY MAX(m.created_at) DESC LIMIT ?
    `).all(limit).filter(({ session_id }) => generated.has(this.sessionProject(session_id))).map(({ session_id }) => session_id);
  }
}
