import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import {
  PUBLIC_STATS_FAMILIES,
  PUBLIC_STATS_MAX_BATCH_DAYS,
  PUBLIC_BOARD_RANGES,
  type FileLogger,
  type PublicBoardWorkflow,
  type PublicBoardMetrics,
  type PublicStatsDay,
  type PublicStatsFamily,
  type PublicStatsFamilyUsage,
  type PublicStatsPayload,
} from "@agent-tracker/shared";
import type { PublicStatsConfig, PublicStatsScope } from "../config";
import { groupModelSources } from "./model-stats";
import { publicBoardWorkflow } from "./public-board-workflow";
import { ProjectBoard } from "./project-board";
import { usageReady } from "./usage-cache";
import { normalizeRepositoryRemote } from "./repository";
import { beijingDateExpr, beijingDateStart, beijingParts } from "./stats";

const RECENT_DAYS = 3;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const OTHER = "其他";
const WORKFLOW = "workflow";
const FAMILY_PATTERNS: ReadonlyArray<readonly [PublicStatsFamily, RegExp]> = [
  ["GPT", /(?:^|-)gpt(?:[-\d]|$)|^o[134](?:-|$)/],
  ["Claude", /(?:^|-)claude(?:[-\d]|$)/],
  ["Gemini", /(?:^|-)gemini(?:[-\d]|$)/],
  ["Grok", /(?:^|-)grok(?:[-\d]|$)/],
  ["DeepSeek", /(?:^|-)deepseek(?:[-\d]|$)/],
  ["Kimi", /(?:^|-)kimi(?:[-\d]|$)/],
  ["Qwen", /(?:^|-)qwen(?:[-\d]|$)/],
  ["GLM", /(?:^|-)glm(?:[-\d]|$)/],
  ["Doubao", /(?:^|-)doubao(?:[-\d]|$)/],
  ["Llama", /(?:^|-)llama(?:[-\d]|$)/],
  ["Mistral", /(?:^|-)mistral(?:[-\d]|$)/],
];
const INTERNAL_DOMAIN = /(?:^|\.)(?:home\.arpa|local|localhost|internal|intranet|lan|corp|home|localdomain|private|test|invalid|example|onion)$/;

type ModelRow = { repo_url: string | null; provider: string; model: string; tokens: number; turns: number };
type SyncRow = { date: string; digest: string; version: number; synced_at: string };
type PlannedDay = { day: PublicStatsDay; digest: string };
type StatsLogger = Pick<FileLogger, "info" | "error">;
type StatsFetch = (url: string, init: RequestInit) => Promise<Response>;

function repositoryKey(remote: string): string | undefined {
  try {
    const [authority, ...path] = normalizeRepositoryRemote(remote).split("/");
    const host = authority!.replace(/\.(?=:\d+$|$)/, "");
    const repository = path.join("/");
    return `${host}/${host === "github.com" ? repository.toLowerCase() : repository}`;
  } catch {}
}

function inScope(scope: PublicStatsScope, key: string): boolean {
  if (scope === "all") return true;
  const authority = key.split("/")[0]!;
  if (!/^[a-z\d.-]+(?::\d+)?$/i.test(authority)) return false;
  const host = authority.split(":")[0]!.replace(/\.$/, "");
  if (scope === "external") return host === "github.com";
  return /\.[a-z][a-z\d-]*$/.test(host) && !INTERNAL_DOMAIN.test(host);
}

function toFamily(model: string): PublicStatsFamily {
  const name = model.toLowerCase().replace(/%2f/g, "/").split("/").at(-1)!
    .replace(/[^a-z\d.]+/g, "-");
  return FAMILY_PATTERNS.find(([, pattern]) => pattern.test(name))?.[0] ?? OTHER;
}

function publicFamilies(rows: ModelRow[]): PublicStatsFamilyUsage[] {
  const totals = new Map<PublicStatsFamily, { tokens: number; turns: number }>();
  let dayTokens = 0;
  for (const { model, sources } of groupModelSources(rows)) {
    const family = toFamily(model);
    const total = totals.get(family) ?? { tokens: 0, turns: 0 };
    for (const row of sources) {
      total.tokens += row.tokens;
      total.turns += row.turns;
      dayTokens += row.tokens;
    }
    totals.set(family, total);
  }
  const other = totals.get(OTHER) ?? { tokens: 0, turns: 0 };
  for (const [family, total] of totals) {
    if (family !== OTHER && (dayTokens === 0 || total.tokens < dayTokens * 0.02)) {
      other.tokens += total.tokens;
      other.turns += total.turns;
      totals.delete(family);
    }
  }
  if (other.turns) totals.set(OTHER, other);
  return PUBLIC_STATS_FAMILIES.flatMap((family) => {
    const total = totals.get(family);
    if (!total) return [];
    return [{
      family,
      tokens: Math.round(total.tokens / 10_000) * 10_000,
      turns: Math.round(total.turns / 10) * 10,
    }];
  });
}

export function httpsEndpoint(raw?: string): string | undefined {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return url.href;
  } catch {}
}

export class PublicStatsService {
  private readonly endpoint: string | undefined;
  private readonly repository: string | undefined;
  private running = false;
  private lastReconciliation: number | undefined;
  private lastAttempt: string | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly db: Database,
    private readonly config: PublicStatsConfig,
    private readonly logger: StatsLogger,
    private readonly send: StatsFetch = fetch,
    private readonly now: () => Date = () => new Date(),
    private readonly statePrefix = "",
    private readonly canPublish: () => boolean = () => true,
  ) {
    this.endpoint = httpsEndpoint(config.endpoint);
    const key = config.repositories?.length === 1 ? repositoryKey(config.repositories[0]!) : undefined;
    this.repository = key && inScope(config.scope, key) ? key : undefined;
  }

  get enabled(): boolean {
    return Boolean(this.endpoint && this.config.token && this.repository && !this.invalidBoard && (!this.config.liveBoard || this.config.boardId) && this.canPublish());
  }

  private get invalidBoard(): boolean {
    if (!this.config.boardId) return false;
    const board = new ProjectBoard(this.db).generatedBoard(this.config.boardId);
    return !board?.repo || !this.matchesBoardRepository(board.repo);
  }

  private matchesBoardRepository(repo: string): boolean {
    return this.repository !== undefined && repositoryKey(`https://${repo}`) === this.repository;
  }

  get defaultPreviewDays(): number {
    return this.isReconciliation(this.now()) ? this.config.historyDays : RECENT_DAYS;
  }

  status() {
    const pattern = this.statePrefix + "????-??-??";
    const summary = this.db.query<{ synced_days: number; last_synced_at: string | null; pending_days: number; last_published_at: string | null }, [string, string]>(`
      SELECT COUNT(*) AS synced_days, MAX(synced_at) AS last_synced_at,
        (SELECT COUNT(*) FROM public_stats_pending WHERE date GLOB ?1) AS pending_days,
        (SELECT MAX(synced_at) FROM public_stats_sync WHERE date GLOB ?2) AS last_published_at
      FROM public_stats_sync WHERE date GLOB ?1
    `).get(pattern, this.statePrefix ? this.statePrefix + "*" : "[0-9]*")!;
    return {
      enabled: this.enabled,
      scope: this.config.scope,
      history_days: this.config.historyDays,
      interval_minutes: this.config.intervalMinutes,
      invalid_endpoint: Boolean(this.config.endpoint && !this.endpoint),
      invalid_repositories: !this.repository,
      invalid_board: this.invalidBoard,
      running: this.running,
      last_attempt_at: this.lastAttempt,
      last_error: this.lastError,
      last_reconciled_at: this.lastReconciliation === undefined ? null : new Date(this.lastReconciliation).toISOString(),
      ...summary,
    };
  }

  async preview(days: number, includeRetries = false) {
    const { changed, state } = await this.plan(days, this.now(), includeRetries);
    return {
      payloads: this.batches(changed).map((batch) => this.payload(batch)),
      dates: changed.map(({ day }) => day.date),
      ...(this.config.boardId ? { workflow: this.planWorkflow(this.now())?.payload ?? null } : {}),
      sync: { ...this.status(), days: state },
    };
  }

  async sync(): Promise<void> {
    if (this.running || !this.enabled) return;
    this.running = true;
    const now = this.now();
    const reconcile = this.isReconciliation(now);
    this.lastAttempt = now.toISOString();
    this.lastError = null;
    try {
      const workflow = this.planWorkflow(now);
      if (workflow && !await this.syncWorkflow(workflow)) return;
      if (this.config.liveBoard && !await this.syncBoardMetrics(now)) return;
      const { changed } = await this.plan(reconcile ? this.config.historyDays : RECENT_DAYS, now, true);
      for (const batch of this.batches(changed)) {
        if (!await this.syncBatch(batch)) return;
      }
      if (reconcile) this.lastReconciliation = now.getTime();
      if (changed.length) this.logger.info("公网用量统计同步完成", { days: changed.length });
    } catch {
      this.fail("聚合或记录同步状态失败");
    } finally {
      this.running = false;
    }
  }

  private isReconciliation(now: Date): boolean {
    return this.lastReconciliation === undefined || now.getTime() - this.lastReconciliation >= WEEK_MS;
  }

  private async plan(days: number, now: Date, includeRetries: boolean) {
    if (!this.repository || this.invalidBoard) return { changed: [], state: [] };
    const { year, month, day } = beijingParts(now);
    const today = new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
    const dates = new Map<string, Date>();
    for (let offset = days; offset >= 1; offset--) {
      const start = beijingDateStart(year, month, day - offset);
      const date = new Date(Date.UTC(year, month, day - offset)).toISOString().slice(0, 10);
      dates.set(date, start);
    }
    const pattern = this.statePrefix + "????-??-??";
    const pendingRows = this.db.query<{ date: string; version: number }, [string]>("SELECT date, version FROM public_stats_pending WHERE date GLOB ?").all(pattern);
    const pending = new Map(pendingRows.map(({ date, version }) => [date.slice(this.statePrefix.length), version]));
    if (includeRetries) {
      for (const date of pending.keys()) {
        if (date >= today || dates.has(date)) continue;
        const [retryYear, retryMonth, retryDay] = date.split("-").map(Number);
        dates.set(date, beijingDateStart(retryYear!, retryMonth! - 1, retryDay!));
      }
    }
    const state = this.db.query<SyncRow, [string]>("SELECT date, digest, version, synced_at FROM public_stats_sync WHERE date GLOB ? ORDER BY date")
      .all(pattern).map((row) => ({ ...row, date: row.date.slice(this.statePrefix.length) })).filter(({ date }) => dates.has(date));
    const synced = new Map(state.map((row) => [row.date, row]));
    const rowsForDay = this.db.query<ModelRow, { $date: string; $from: string; $to: string }>(`
      SELECT s.repo_url, t.provider, t.model, SUM(MAX(t.total_tokens, 0)) AS tokens, COUNT(*) AS turns
      FROM turns t CROSS JOIN sessions s ON s.id = t.session_id
      WHERE t.created_at >= $from AND t.created_at < $to AND ${beijingDateExpr("t.created_at")} = $date
        AND s.parent_session_id IS NULL AND s.agent NOT LIKE 'agent-%' AND s.agent != 'runmark'
      GROUP BY s.repo_url, t.provider, t.model
    `);
    const eligible = new Map<string | null, boolean>();
    const changed: PlannedDay[] = [];
    for (const [date, start] of [...dates].sort(([left], [right]) => left.localeCompare(right))) {
      const $from = start.toISOString();
      const $to = new Date(start.getTime() + DAY_MS).toISOString();
      // 按日让出事件循环，回填和对账不长时间占用服务线程。
      await setImmediate();
      const rows = rowsForDay.all({ $date: date, $from, $to }).filter(({ repo_url }) => {
        if (!eligible.has(repo_url)) {
          eligible.set(repo_url, Boolean(repo_url && repositoryKey(repo_url) === this.repository));
        }
        return eligible.get(repo_url);
      });
      const families = publicFamilies(rows);
      const previous = synced.get(date);
      const unconfirmed = pending.get(date);
      if (!families.length && !previous && !unconfirmed) continue;
      const digest = createHash("sha256").update(JSON.stringify(families)).digest("hex");
      if (digest === previous?.digest && !unconfirmed) continue;
      const version = Math.max(now.getTime(), (previous?.version ?? 0) + 1, (unconfirmed ?? 0) + 1);
      changed.push({ day: { date, version, families }, digest });
    }
    return { changed, state };
  }

  private batches(changed: PlannedDay[]): PlannedDay[][] {
    const batches: PlannedDay[][] = [];
    for (let index = 0; index < changed.length; index += PUBLIC_STATS_MAX_BATCH_DAYS) {
      batches.push(changed.slice(index, index + PUBLIC_STATS_MAX_BATCH_DAYS));
    }
    return batches;
  }

  private payload(batch: PlannedDay[]): PublicStatsPayload {
    return { days: batch.map(({ day }) => day) };
  }

  private planWorkflow(now: Date) {
    if (!this.config.token || !this.repository || this.invalidBoard) return;
    const previous = this.db.query<SyncRow, [string]>("SELECT * FROM public_stats_sync WHERE date = ?").get(this.statePrefix + WORKFLOW);
    const pending = this.db.query<{ version: number }, [string]>("SELECT version FROM public_stats_pending WHERE date = ?").get(this.statePrefix + WORKFLOW);
    if (!this.config.boardId && !previous && !pending) return;
    const workflow = this.config.boardId ? publicBoardWorkflow(this.db, this.config.boardId, this.config.token,
      (repo) => this.matchesBoardRepository(repo))
      : { cards: [], events: [] };
    const digest = createHash("sha256").update(JSON.stringify(workflow)).digest("hex");
    if (digest === previous?.digest && !pending) return;
    const version = Math.max(now.getTime(), (previous?.version ?? 0) + 1, (pending?.version ?? 0) + 1);
    return { digest, payload: { version, workflow } };
  }

  private async syncWorkflow({ digest, payload }: { digest: string; payload: { version: number; workflow: PublicBoardWorkflow } }): Promise<boolean> {
    this.reserveVersions([{ date: WORKFLOW, version: payload.version }]);
    const url = new URL(this.endpoint!);
    url.pathname = `${url.pathname.replace(/\/$/, "")}/workflow`;
    const receipt = await this.post(url.href, payload) as { version?: unknown } | null;
    if (!receipt) return false;
    if (receipt.version !== payload.version) return this.fail("接收端未确认事项流转版本");
    this.confirmVersions([{ date: WORKFLOW, version: payload.version, digest }]);
    return true;
  }

  private async syncBoardMetrics(now: Date): Promise<boolean> {
    const boardId = this.config.boardId;
    if (!boardId) return this.fail("未配置项目实况看板");
    const board = new ProjectBoard(this.db);
    const project = board.metricsProject(boardId, (remote) => repositoryKey(remote) === this.repository);
    if (!project) return true;
    // 在网络请求前统一取数，避免发送期间项目归属发生变化。预热期间仍逐段让出事件循环。
    const snapshots = usageReady(this.db) ? board.metricsForRanges(project, PUBLIC_BOARD_RANGES, now) : undefined;
    for (const range of PUBLIC_BOARD_RANGES) {
      await setImmediate();
      const { stats, live, cumulative, heatmap, models } = snapshots?.get(range) ?? board.metricsSnapshot(project, range, now);
      const { tokens, turns, usd, cny } = stats;
      const { days, sessions, tool_calls, lines_changed, done_matters, total_matters } = cumulative;
      const metrics: PublicBoardMetrics = {
        stats: { tokens, turns, usd, cny }, live, heatmap, models,
        cumulative: { days, sessions, tool_calls, lines_changed, done_matters, total_matters,
          tokens: cumulative.tokens, turns: cumulative.turns, usd: cumulative.usd, cny: cumulative.cny },
      };
      const date = `board:${range}`;
      const previous = this.db.query<SyncRow, [string]>("SELECT * FROM public_stats_sync WHERE date = ?").get(this.statePrefix + date);
      const pending = this.db.query<{ version: number }, [string]>("SELECT version FROM public_stats_pending WHERE date = ?").get(this.statePrefix + date);
      const digest = createHash("sha256").update(JSON.stringify(metrics)).digest("hex");
      if (digest === previous?.digest && !pending) continue;
      const version = Math.max(now.getTime(), (previous?.version ?? 0) + 1, (pending?.version ?? 0) + 1);
      this.reserveVersions([{ date, version }]);
      const url = new URL(this.endpoint!);
      url.pathname = `${url.pathname.replace(/\/$/, "")}/board`;
      const receipt = await this.post(url.href, { range, version, metrics }) as { version?: unknown } | null;
      if (!receipt) return false;
      if (receipt.version !== version) return this.fail("接收端未确认看板统计版本");
      this.confirmVersions([{ date, version, digest }]);
    }
    return true;
  }

  private async syncBatch(batch: PlannedDay[]): Promise<boolean> {
    this.reserveVersions(batch.map(({ day }) => day));
    const receipt = await this.post(this.endpoint!, this.payload(batch)) as { accepted?: unknown } | null;
    if (!receipt) return false;
    const accepted = receipt.accepted;
    if (!Array.isArray(accepted) || !accepted.every((date) => typeof date === "string")) {
      return this.fail("接收端回执无效");
    }
    const confirmed = batch.filter(({ day }) => accepted.includes(day.date));
    this.confirmVersions(confirmed.map(({ day, digest }) => ({ ...day, digest })));
    return confirmed.length === batch.length || this.fail("接收端未确认所有日期");
  }

  private reserveVersions(days: { date: string; version: number }[]) {
    const reserve = this.db.query(`
      INSERT INTO public_stats_pending (date, version) VALUES (?, ?)
      ON CONFLICT(date) DO UPDATE SET version = excluded.version WHERE excluded.version > public_stats_pending.version
    `);
    // 在请求前保留版本，接收端已写入、回执丢失且服务重启时也能重算该日。
    this.db.transaction(() => {
      for (const { date, version } of days) reserve.run(this.statePrefix + date, version);
    })();
  }

  private async post(url: string, payload: unknown): Promise<unknown> {
    if (!this.canPublish()) return null;
    try {
      const response = await this.send(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.config.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        this.fail(`接收端返回 HTTP ${response.status}`);
        return null;
      }
      const receipt = await response.json();
      if (receipt) return receipt;
      this.fail("接收端回执无效");
    } catch {
      this.fail("无法取得接收端回执");
    }
    return null;
  }

  private confirmVersions(entries: { date: string; version: number; digest: string }[]) {
    const upsert = this.db.query(`
      INSERT INTO public_stats_sync (date, digest, version, synced_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET digest = excluded.digest, version = excluded.version, synced_at = excluded.synced_at
      WHERE excluded.version > public_stats_sync.version
    `);
    const clear = this.db.query("DELETE FROM public_stats_pending WHERE date = ? AND version <= ?");
    const syncedAt = this.now().toISOString();
    this.db.transaction(() => {
      for (const { date, version, digest } of entries) {
        upsert.run(this.statePrefix + date, digest, version, syncedAt);
        clear.run(this.statePrefix + date, version);
      }
    })();
  }

  private fail(message: string): false {
    this.lastError = message;
    this.logger.error("公网用量统计同步失败", { reason: message });
    return false;
  }
}
