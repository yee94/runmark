import type { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { FileLogger } from "@agent-tracker/shared";
import { DEFAULT_PUBLIC_STATS_CONFIG, type PublicStatsConfig, type PublicStatsScope } from "../config";
import { ProjectBoard } from "./project-board";
import { httpsEndpoint, PublicStatsService } from "./public-stats";

type Publication = {
  project_id: string;
  endpoint: string;
  token_encrypted: string;
  scope: PublicStatsScope;
  history_days: number;
  interval_minutes: number;
  live_board: number;
  enabled: number;
  revision: number;
};
type Worker = { revision: number; service: PublicStatsService; nextAttempt: number; hasToken: boolean };

function statePrefix(projectId: string, endpoint: string) {
  return `publication:${projectId}:${createHash("sha256").update(endpoint).digest("hex")}:`;
}

function hostnameOf(endpoint: string) {
  return new URL(endpoint).hostname.replace(/\.$/, "");
}

export class PublicationError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) { super(message); }
}

export class ProjectBoardPublications {
  private readonly board: ProjectBoard;
  private readonly key: Buffer;
  private readonly legacy: PublicStatsService;
  private readonly workers = new Map<string, Worker>();
  private readonly running = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private nextLegacyAttempt = 0;

  constructor(
    private readonly db: Database,
    private readonly legacyConfig: PublicStatsConfig,
    private readonly logger: Pick<FileLogger, "info" | "error">,
    apiKey: string,
    private readonly send: typeof fetch = fetch,
  ) {
    this.board = new ProjectBoard(db);
    this.key = createHash("sha256").update("runmark-publication-v1\0").update(apiKey).digest();
    this.legacy = new PublicStatsService(db, legacyConfig, logger, send, undefined, "", () => {
      const endpoint = httpsEndpoint(legacyConfig.endpoint);
      const owner = endpoint && this.targetOwner(endpoint);
      return !owner || owner.project_id === legacyConfig.boardId;
    });
    this.importLegacy();
  }

  private read(projectId: string) {
    return this.db.query<Publication, [string]>("SELECT * FROM project_board_publications WHERE project_id = ?").get(projectId);
  }

  private encrypt(token: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
  }

  private decrypt(value: string) {
    try {
      const bytes = Buffer.from(value, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    } catch { return undefined; }
  }

  private targetOwner(endpoint: string) {
    return this.db.query<{ project_id: string }, [string]>("SELECT project_id FROM project_board_publication_targets WHERE hostname = ?").get(hostnameOf(endpoint));
  }

  private claimTarget(projectId: string, endpoint: string) {
    const hostname = hostnameOf(endpoint);
    const legacyEndpoint = httpsEndpoint(this.legacyConfig.endpoint);
    if (!this.legacyConfig.boardId && this.legacy.enabled && legacyEndpoint && hostnameOf(legacyEndpoint) === hostname) {
      throw new PublicationError("此域名已用于现有的环境变量发布配置", 409);
    }
    const owner = this.targetOwner(endpoint);
    if (owner && owner.project_id !== projectId) throw new PublicationError("此域名已绑定其他项目，请为本项目部署独立的 Worker 和 D1", 409);
    if (!owner) this.db.run("INSERT INTO project_board_publication_targets (hostname, project_id) VALUES (?, ?)", [hostname, projectId]);
  }

  private importLegacy() {
    const { boardId, token, scope, historyDays, intervalMinutes, liveBoard } = this.legacyConfig;
    const endpoint = httpsEndpoint(this.legacyConfig.endpoint);
    if (!boardId || !endpoint || !token || this.read(boardId) || !this.legacy.enabled) return;
    const prefix = statePrefix(boardId, endpoint);
    this.db.transaction(() => {
      this.claimTarget(boardId, endpoint);
      this.db.run(`INSERT INTO project_board_publications
        (project_id, endpoint, token_encrypted, scope, history_days, interval_minutes, live_board, enabled)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)`, [boardId, endpoint, this.encrypt(token), scope, historyDays, intervalMinutes, Number(Boolean(liveBoard))]);
      this.db.run(`INSERT OR IGNORE INTO public_stats_sync (date, digest, version, synced_at)
        SELECT ? || date, digest, version, synced_at FROM public_stats_sync WHERE date NOT GLOB 'publication:*'`, [prefix]);
      this.db.run(`INSERT OR IGNORE INTO public_stats_pending (date, version)
        SELECT ? || date, version FROM public_stats_pending WHERE date NOT GLOB 'publication:*'`, [prefix]);
    })();
  }

  private worker(row: Publication) {
    const existing = this.workers.get(row.project_id);
    if (existing?.revision === row.revision) return existing;
    const token = this.decrypt(row.token_encrypted);
    const board = this.board.generatedBoard(row.project_id);
    const service = new PublicStatsService(this.db, {
      endpoint: row.endpoint, token, boardId: row.project_id, scope: row.scope,
      repositories: board?.repo ? [`https://${board.repo}`] : [], liveBoard: Boolean(row.live_board),
      historyDays: row.history_days, intervalMinutes: row.interval_minutes,
    }, this.logger, this.send, undefined, statePrefix(row.project_id, row.endpoint), () => {
      const current = this.read(row.project_id);
      return Boolean(current?.enabled && current.revision === row.revision && this.board.generatedBoard(row.project_id, true));
    });
    const worker = { revision: row.revision, service, nextAttempt: 0, hasToken: Boolean(token) };
    this.workers.set(row.project_id, worker);
    return worker;
  }

  legacyView() {
    const row = this.legacyConfig.boardId ? this.read(this.legacyConfig.boardId) : null;
    return row ? this.worker(row).service : this.legacy;
  }

  summaries() {
    return new Map(this.db.query<{ project_id: string; enabled: number }, []>(
      "SELECT project_id, enabled FROM project_board_publications",
    ).all().map((row) => [row.project_id, Boolean(row.enabled)]));
  }

  status(projectId: string) {
    const board = this.board.generatedBoard(projectId);
    if (!board?.repo) throw new PublicationError("项目看板不存在", 404);
    const row = this.read(projectId);
    const worker = row && this.worker(row);
    const sync = worker?.service.status();
    return {
      configured: Boolean(row), enabled: Boolean(row?.enabled), board_enabled: board.enabled,
      repository: board.repo, endpoint: row?.endpoint ?? "", has_token: worker?.hasToken ?? false,
      interval_minutes: row?.interval_minutes ?? DEFAULT_PUBLIC_STATS_CONFIG.intervalMinutes,
      last_published_at: sync?.last_published_at ?? null,
      last_error: worker && !worker.hasToken ? "无法读取保存的密钥，请重新输入" : sync?.last_error ?? null,
      running: this.running.has(projectId),
    };
  }

  configure(projectId: string, input: Record<string, unknown>) {
    if (!this.board.generatedBoard(projectId)?.repo) throw new PublicationError("项目看板不存在", 404);
    const parsed = typeof input.endpoint === "string" && httpsEndpoint(input.endpoint.trim());
    if (!parsed || new URL(parsed).search) throw new PublicationError("请输入完整的 HTTPS 上报地址，例如 https://stats.example.com/api/ingest", 400);
    const endpoint = parsed.replace(/\/$/, "");
    const minutes = input.interval_minutes;
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0.25 || minutes > 1440) {
      throw new PublicationError("同步间隔须为 0.25 到 1440 分钟", 400);
    }
    const token = typeof input.token === "string" ? input.token.trim() : "";
    if ((input.token !== undefined && typeof input.token !== "string") || /\s/.test(token) || token.length > 1024) {
      throw new PublicationError("上报密钥须为不含空白的字符串", 400);
    }
    this.db.transaction(() => {
      const current = this.read(projectId);
      const sameEndpoint = current?.endpoint === endpoint;
      if (!token && (!sameEndpoint || !this.decrypt(current.token_encrypted))) {
        throw new PublicationError("请输入与 Worker 对应的上报密钥", 400);
      }
      this.claimTarget(projectId, endpoint);
      this.db.run(`INSERT INTO project_board_publications
        (project_id, endpoint, token_encrypted, scope, history_days, interval_minutes, live_board, enabled)
        VALUES (?, ?, ?, 'all', ?, ?, 1, 0)
        ON CONFLICT(project_id) DO UPDATE SET endpoint = excluded.endpoint, token_encrypted = excluded.token_encrypted,
          interval_minutes = excluded.interval_minutes, live_board = 1,
          enabled = CASE WHEN project_board_publications.endpoint = excluded.endpoint THEN project_board_publications.enabled ELSE 0 END,
          revision = project_board_publications.revision + 1`,
      [projectId, endpoint, token ? this.encrypt(token) : current!.token_encrypted, DEFAULT_PUBLIC_STATS_CONFIG.historyDays, minutes]);
    })();
    this.schedule();
    return this.status(projectId);
  }

  setEnabled(projectId: string, enabled: boolean) {
    const board = this.board.generatedBoard(projectId);
    if (!board?.repo) throw new PublicationError("项目看板不存在", 404);
    const row = this.read(projectId);
    if (!row) throw new PublicationError("请先保存上报地址和密钥", 400);
    if (enabled && (!board.enabled || !this.worker(row).hasToken)) {
      throw new PublicationError("请启用项目看板并保存有效的上报密钥", 400);
    }
    if (Boolean(row.enabled) !== enabled) {
      this.db.run("UPDATE project_board_publications SET enabled = ?, revision = revision + 1 WHERE project_id = ?", [Number(enabled), projectId]);
    }
    this.schedule();
    return this.status(projectId);
  }

  schedule() {
    const legacy = this.legacyView() === this.legacy && this.legacy.enabled;
    const active = this.db.query("SELECT 1 FROM project_board_publications WHERE enabled = 1 LIMIT 1").get();
    if (!this.timer && (legacy || active)) {
      this.timer = setInterval(() => {
        void this.syncDue().catch(() => this.logger.error("无法调度项目公网发布"));
      }, 15_000).unref();
    }
    if (this.timer && !legacy && !active) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async syncDue(now = Date.now()) {
    const attempts: Promise<void>[] = [];
    if (now >= this.nextLegacyAttempt && this.legacyView() === this.legacy && this.legacy.enabled) {
      this.nextLegacyAttempt = now + this.legacyConfig.intervalMinutes * 60_000;
      attempts.push(this.legacy.sync());
    }
    for (const row of this.db.query<Publication, []>(`SELECT p.* FROM project_board_publications p
      JOIN project_boards b ON b.project_id = p.project_id WHERE p.enabled = 1 AND b.enabled = 1`).all()) {
      if (this.running.has(row.project_id)) continue;
      const worker = this.worker(row);
      if (now < worker.nextAttempt) continue;
      worker.nextAttempt = now + row.interval_minutes * 60_000;
      this.running.add(row.project_id);
      attempts.push(worker.service.sync().finally(() => { this.running.delete(row.project_id); }));
    }
    await Promise.all(attempts);
  }
}
