import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { PublicBoardMetrics, PublicStatsPayload } from "@agent-tracker/shared";
import { createApp } from "../src/app";
import { loadConfig, loadPublicStatsConfig, type PublicStatsConfig } from "../src/config";
import { initializeDatabase } from "../src/db";
import { ProjectBoard } from "../src/services/project-board";
import { ProjectBoardPublications } from "../src/services/project-board-publications";
import { PublicStatsService } from "../src/services/public-stats";
import { warmUsageCache } from "../src/services/usage-cache";

const EXPECTED_DATE = "2026-04-29";
const TIME = "2026-04-29T08:30:00.000Z";
const ENDED_LAST = "2026-04-29T15:59:59.999Z";
const STARTED_TODAY = "2026-04-29T16:00:00.000Z";
const ENDPOINT = "https://stats.example.com/api/ingest";
const INTERNAL_MODEL = "group/cc-claude-opus-5.5";
const INTERNAL_PROVIDER = "magpie-us%2Fgroup";
const EXTERNAL_REPO = "git@github.com:someone/private-code.git";

let db: Database;
let now: string;
let nextId: number;
let sent: PublicStatsPayload[];
let logErrors: string[];
let reply: (payload: PublicStatsPayload) => Response;

function accepted(payload: PublicStatsPayload) {
  return Response.json({ accepted: payload.days.map(({ date }) => date), ignored: [] });
}

function service(options: Partial<PublicStatsConfig> = {}) {
  return new PublicStatsService(
    db,
    { endpoint: ENDPOINT, token: "test-only", scope: "external", repositories: [EXTERNAL_REPO], historyDays: 90, intervalMinutes: 10, ...options },
    { info: () => {}, error: (message) => logErrors.push(message) },
    async (url, request) => {
      expect(url).toBe(ENDPOINT);
      expect(request.redirect).toBe("error");
      expect(request.headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer test-only" });
      const payload = JSON.parse(request.body as string) as PublicStatsPayload;
      sent.push(payload);
      return reply(payload);
    },
    () => new Date(now),
  );
}

function session(repo: string | null, agent = "opencode", parent: string | null = null) {
  const id = `session-${++nextId}`;
  db.run(`
    INSERT INTO sessions (id, agent, started_at, repo_url, parent_session_id, title, hostname, directory, project_name)
    VALUES (?, ?, ?, ?, ?, 'secret-title', 'secret-host', '/secret-directory', 'secret-project')
  `, [id, agent, TIME, repo, parent]);
  return id;
}

function turns(sessionId: string, total: number, model = "codex/gpt-6.2-sol", time = TIME, count = 1) {
  const ids = [];
  for (let index = 0; index < count; index++) {
    const id = `turn-${++nextId}`;
    ids.push(id);
    db.run(`
      INSERT INTO turns(id, session_id, provider, model, total_tokens, cost_usd, created_at)
      VALUES (?, ?, ?, ?, ?, 123.45, ?)
    `, [id, sessionId, INTERNAL_PROVIDER, model, index === 0 ? total : 0, time]);
  }
  return ids[0]!;
}

beforeEach(() => {
  db = new Database(":memory:");
  initializeDatabase(db);
  now = "2026-04-29T16:05:00.000Z";
  nextId = 0;
  sent = [];
  logErrors = [];
  reply = accepted;
});

afterEach(() => db.close());

describe("公网用量统计", () => {
  test("指定 Yuri 仓库时只统计同仓库的 HTTPS 和 SSH remote，缺少或多填仓库时停发", async () => {
    turns(session("https://github.com/Example/Demo-Project.git"), 100_000);
    turns(session("git@github.com:example/demo-project.git"), 50_000);
  turns(session(EXTERNAL_REPO), 900_000);
    turns(session(null), 2_000_000);
    const stats = service({ repositories: ["https://github.com/example/demo-project"] });
    expect((await stats.preview(3)).payloads[0]?.days[0]?.families[0]?.tokens).toBe(150_000);
    for (const repositories of [undefined, [], ["invalid"], ["https://github.com/example/demo-project", EXTERNAL_REPO]]) {
      const invalid = service({ repositories, scope: "all" });
      expect(invalid.status()).toMatchObject({ enabled: false, invalid_repositories: true });
      expect((await invalid.preview(3)).payloads).toEqual([]);
      await invalid.sync();
    }
    expect(sent).toEqual([]);
  });

  test.each([false, true])("公开实况只计入仓库匹配的根会话和子会话（预热=%s）", async (warm) => {
    const repo = "https://github.com/example/demo-project";
    const root = session(repo);
    turns(root, 100_000);
    if (warm) await warmUsageCache(db);
    turns(session("git@github.com:example/demo-project.git", "opencode", root), 50_000);
    turns(session(EXTERNAL_REPO, "opencode", root), 900_000);
    turns(session(null, "opencode", root), 2_000_000);
    turns(session(EXTERNAL_REPO), 4_000_000);

    const board = new ProjectBoard(db);
    const project = board.projects().find(({ repo }) => repo === "github.com/example/demo-project")!;
    const { board: generated } = board.generateBoard(project);
    const metrics: PublicBoardMetrics[] = [];
    const stats = new PublicStatsService(db, {
      endpoint: ENDPOINT, token: "test-only", scope: "external", repositories: [repo],
      boardId: generated.project_id, liveBoard: true, historyDays: 90, intervalMinutes: 10,
    }, { info: () => {}, error: (message) => logErrors.push(message) }, async (url, request) => {
      const payload = JSON.parse(request.body as string);
      if (url === ENDPOINT) return accepted(payload);
      if (url === `${ENDPOINT}/board`) metrics.push(payload.metrics);
      return Response.json({ version: payload.version });
    }, () => new Date(now));

    await stats.sync();

    expect(logErrors).toEqual([]);
    expect(metrics).toHaveLength(5);
    for (const result of metrics) {
      expect(result.cumulative).toMatchObject({ tokens: 150_000, sessions: 2 });
      expect(result.heatmap.reduce((total, day) => total + day.tokens, 0)).toBe(150_000);
    }
  });

  test("从根会话判断范围并排除内部 Agent，忽略子会话和无法识别的仓库", async () => {
    const external = session(EXTERNAL_REPO);
    const company = session("ssh://git@git.corp.test:22/team/secret.git");
    turns(external, 100_000);
    turns(session("https://github.com./team/another.git"), 10_000);
    turns(company, 1_000_000);
    turns(session("https://corp.test./team/secret.git"), 100_000);
    turns(session("git@git.service.internal:teams/private.git"), 2_000_000);
    const numericRemote = "ssh://git@192.0.2.10/repo.git";
    turns(session(numericRemote), 50_000);
    turns(session("https://gitlab.com/user/repo"), 20_000);
    turns(session(null), 30_000);
    turns(session("unknown/nonempty/path"), 4_000_000);
    turns(session(EXTERNAL_REPO, "agent-workflow"), 8_000_000);
    turns(session(EXTERNAL_REPO, "runmark"), 16_000_000);
    turns(session(EXTERNAL_REPO, "opencode", company), 32_000_000);
    turns(session("https://git.corp.test/internal", "opencode", external), 64_000_000);
    const total = async (scope: PublicStatsConfig["scope"], repository: string) => {
      const preview = await service({ scope, repositories: [repository] }).preview(3);
      return preview.payloads[0]?.days[0]?.families[0]?.tokens;
    };
    expect(await total("external", EXTERNAL_REPO)).toBe(100_000);
    expect(await total("external", "https://github.com/team/another.git")).toBe(10_000);
    expect(await total("external", "https://gitlab.com/user/repo")).toBeUndefined();
    expect(await total("non-company", "https://gitlab.com/user/repo")).toBe(20_000);
    expect(await total("non-company", numericRemote)).toBeUndefined();
    expect(await total("non-company", "ssh://git@git.corp.test:22/team/secret.git")).toBeUndefined();
    expect(await total("all", "ssh://git@git.corp.test:22/team/secret.git")).toBe(1_000_000);
  });

  test("只发已结束的北京自然日，按家族归并和取整，未知与低占比归入其他", async () => {
    const id = session(EXTERNAL_REPO);
    turns(id, 500_000, "codex/gpt-6.2-sol", TIME, 15);
    turns(id, 500_000, "gpt-6.2-sol-ioa", TIME, 12);
    turns(id, 300_000, INTERNAL_MODEL, TIME, 6);
    turns(id, 200_000, "auto-deepseek-flash", TIME, 10);
    turns(id, 100_000, "grok-4.7@500k", ENDED_LAST, 12);
    turns(id, 20_000, "antigravity/gemini-3.1", TIME, 4);
    turns(id, 53_999, "private-unknown-model", TIME, 5);
    turns(id, 100_000_000, INTERNAL_MODEL, STARTED_TODAY, 10);

    const publicStats = service();
    const preview = await publicStats.preview(7);
    expect(preview.dates).toEqual([EXPECTED_DATE]);
    expect(preview.payloads).toEqual([{ days: [{
      date: EXPECTED_DATE,
      version: new Date(now).getTime(),
      families: [
        { family: "GPT", tokens: 1_000_000, turns: 30 },
        { family: "Claude", tokens: 300_000, turns: 10 },
        { family: "Grok", tokens: 100_000, turns: 10 },
        { family: "DeepSeek", tokens: 200_000, turns: 10 },
        { family: "其他", tokens: 70_000, turns: 10 },
      ],
    }] }]);
    const serialized = JSON.stringify(preview.payloads);
    for (const forbidden of [
      "provider", "model", "repo", "cost", "session", "hostname", "hour", "title", "directory",
      "secret-", INTERNAL_MODEL, INTERNAL_PROVIDER, EXTERNAL_REPO, "codex", "antigravity", "grok-4.7", "123.45",
    ]) expect(serialized).not.toContain(forbidden);
    expect(sent).toEqual([]);
    expect(publicStats.status().synced_days).toBe(0);
    await publicStats.sync();
    expect(sent).toEqual(preview.payloads);
  });

  test("不重发相同 digest，修订导致公开桶变化才重发，已发布日无数据时发送删除标记", async () => {
    const id = turns(session(EXTERNAL_REPO), 100_000);
    const stats = service();
    await stats.sync();
    await stats.sync();
    db.run("UPDATE turns SET total_tokens = 102000, cost_usd = 0 WHERE id = ?", [id]);
    await stats.sync();
    expect(sent).toHaveLength(1);

    db.run("UPDATE turns SET total_tokens = 150000 WHERE id = ?", [id]);
    await stats.sync();
    expect(sent[1]?.days[0]?.families[0]?.tokens).toBe(150_000);
    expect(sent[1]?.days[0]?.version).toBe(sent[0]!.days[0]!.version + 1);

    db.run("DELETE FROM turns WHERE id = ?", [id]);
    await stats.sync();
    expect(sent[2]?.days[0]?.families).toEqual([]);
    expect(sent[2]?.days[0]?.version).toBe(sent[1]!.days[0]!.version + 1);
    await stats.sync();
    expect(sent).toHaveLength(3);
  });

  test("只在接收端确认后更新同步表，失败保留旧状态且下次可重试", async () => {
    const id = turns(session(EXTERNAL_REPO), 100_000);
    const stats = service();
    reply = () => Response.json({ accepted: [] }, { status: 503 });
    await stats.sync();
    expect(stats.status().synced_days).toBe(0);
    expect(logErrors).toHaveLength(1);
    reply = accepted;
    await stats.sync();
    const recorded = (await stats.preview(3)).sync.days[0];
    expect(recorded?.version).toBe(sent[0]!.days[0]!.version + 1);

    db.run("UPDATE turns SET total_tokens = 555555 WHERE id = ?", [id]);
    reply = (payload) => Response.json({ accepted: [], ignored: [payload.days[0]!.date] });
    await stats.sync();
    expect((await stats.preview(3)).sync.days[0]).toEqual(recorded);

    db.run("UPDATE turns SET total_tokens = 100000 WHERE id = ?", [id]);
    reply = () => { throw new Error("连接失败"); };
    await stats.sync();
    expect((await stats.preview(3)).sync.days[0]).toEqual(recorded);
    reply = accepted;
    await stats.sync();
    expect(sent.at(-1)?.days[0]?.families[0]?.tokens).toBe(100_000);
    expect(stats.status().last_error).toBeNull();
  });

  test("首次按历史窗口回填并切分批次，部分失败继续回填，之后每周补历史修订", async () => {
    const sessionId = session(EXTERNAL_REPO);
    const ids = Array.from({ length: 65 }, (_, index) => {
      const time = new Date(Date.parse(TIME) - index * 86_400_000).toISOString();
      return turns(sessionId, 10_000, "gpt-6.2", time);
    });
    turns(sessionId, 10_000, "gpt-6.2", "2025-12-31T08:00:00.000Z");
    const stats = service({ historyDays: 80 });
    reply = (payload) => sent.length === 2 ? new Response(null, { status: 502 }) : accepted(payload);
    await stats.sync();
    expect(sent.map(({ days }) => days.length)).toEqual([31, 31]);
    expect(stats.status().synced_days).toBe(31);
    expect(stats.status().last_reconciled_at).toBeNull();
    reply = accepted;
    await stats.sync();
    expect(sent.map(({ days }) => days.length)).toEqual([31, 31, 31, 3]);
    expect(stats.status().synced_days).toBe(65);

    db.run("UPDATE turns SET total_tokens = 70000 WHERE id = ?", [ids[20]!]);
    await stats.sync();
    expect(sent).toHaveLength(4);
    now = "2026-05-06T16:05:00.000Z";
    await stats.sync();
    expect(sent.at(-1)?.days.map(({ date }) => date)).toEqual(["2026-04-09"]);
    expect(sent.at(-1)?.days[0]?.families[0]?.tokens).toBe(70_000);
  });

  test("HTTP endpoint、缺 token 或默认配置时均不发送", async () => {
    await service({ endpoint: "http://stats.example.com/api/ingest" }).sync();
    await service({ token: undefined }).sync();
    await service({ endpoint: undefined }).sync();
    expect(sent).toEqual([]);
    expect(service({ endpoint: "http://stats.example.com/api/ingest" }).status().invalid_endpoint).toBe(true);
  });

  test("后台按看板保存、启停和上报，各接收端只收到自己的统计", async () => {
    const board = new ProjectBoard(db);
    const alpha = session("https://github.com/example/demo-project");
    const beta = session(EXTERNAL_REPO);
    const current = new Date().toISOString();
    turns(alpha, 100_000, "gpt-6.2", current);
    turns(beta, 800_000, "gpt-6.2", current);
    const project = board.projects().find(({ repo }) => repo === "github.com/example/demo-project")!;
    const other = board.projects().find(({ repo }) => repo === "github.com/someone/private-code")!;
    board.generateBoard(project);
    board.generateBoard(other);
    const delivered = new Map<string, number>();
    const attempts: string[] = [];
    const publications = new ProjectBoardPublications(db, { scope: "external", historyDays: 90, intervalMinutes: 10 },
      { info: () => {}, error: (message) => logErrors.push(message) }, "admin-test", async (input, request) => {
        const url = new URL(String(input));
        const payload = JSON.parse(request?.body as string);
        attempts.push(url.origin);
        if (url.pathname.endsWith("/board")) delivered.set(url.origin, payload.metrics.cumulative.tokens);
        return url.pathname.endsWith("/ingest") ? accepted(payload) : Response.json({ version: payload.version });
      });
    const input = { endpoint: ENDPOINT, interval_minutes: 0.25, token: "secret-alpha" };
    expect(publications.configure(project.id, input)).toMatchObject({ enabled: false, has_token: true, repository: project.repo });
    expect(JSON.stringify(publications.status(project.id))).not.toContain(input.token);
    expect(db.query("SELECT token_encrypted FROM project_board_publications").get()).not.toEqual({ token_encrypted: input.token });
    expect(() => publications.configure(other.id, { ...input, endpoint: "https://stats.example.com/other-ingest" })).toThrow("已绑定其他项目");
    publications.configure(other.id, { ...input, endpoint: "https://other.example.com/api/ingest", token: "secret-beta" });
    await publications.syncDue();
    expect(attempts).toEqual([]);
    publications.setEnabled(project.id, true);
    publications.setEnabled(other.id, true);
    await publications.syncDue();
    expect([...delivered.entries()].sort()).toEqual([["https://other.example.com", 800_000], ["https://stats.example.com", 100_000]]);
    expect(publications.status(project.id).last_published_at).toBeTruthy();
    expect(publications.status(other.id).last_published_at).toBeTruthy();
    const changed = publications.configure(project.id, { ...input, endpoint: "https://next.example.com/api/ingest" });
    expect(changed).toMatchObject({ enabled: false, last_published_at: null });
    expect(() => publications.configure(other.id, input)).toThrow("已绑定其他项目");
    publications.setEnabled(other.id, false);
    attempts.length = 0;
    await publications.syncDue(Date.now() + 60_000);
    expect(attempts).toEqual([]);
    expect(logErrors).toEqual([]);
  });

  test("迁移环境变量发布的回执，后台停发后重启时维持停发", () => {
    session(EXTERNAL_REPO);
    const board = new ProjectBoard(db);
    const project = board.projects().find(({ repo }) => repo === "github.com/someone/private-code")!;
    board.generateBoard(project);
    db.run("INSERT INTO public_stats_sync VALUES (?, ?, ?, ?)", [EXPECTED_DATE, "digest", 42, TIME]);
    db.run("INSERT INTO public_stats_sync VALUES (?, ?, ?, ?)", ["board:today", "digest", 43, ENDED_LAST]);
    db.run("INSERT INTO public_stats_pending VALUES (?, ?)", ["board:all", 44]);
    const config = { endpoint: ENDPOINT, token: "test-only", scope: "external" as const, boardId: project.id,
      repositories: [EXTERNAL_REPO], liveBoard: true, historyDays: 90, intervalMinutes: 0.25 };
    const logger = { info: () => {}, error: () => {} };
    const publications = new ProjectBoardPublications(db, config, logger, "admin-test");
    expect(publications.status(project.id)).toMatchObject({ enabled: true, endpoint: ENDPOINT, last_published_at: ENDED_LAST });
    expect(publications.legacyView().status()).toMatchObject({ enabled: true, synced_days: 1 });
    expect(db.query("SELECT count(*) AS count FROM public_stats_pending").get()).toEqual({ count: 2 });
    publications.setEnabled(project.id, false);
    const restarted = new ProjectBoardPublications(db, config, logger, "admin-test");
    expect(restarted.legacyView().status()).toMatchObject({ enabled: false, synced_days: 1 });
  });

  test("预览与状态始终需要管理员凭据，公开 Dashboard 不绕过", async () => {
    const { app, db: appDb } = createApp({
      ...loadConfig(),
      apiKey: "admin-test",
      extraApiKeys: [],
      dbPath: ":memory:",
      publicDashboard: true,
      publicStats: { scope: "external", historyDays: 90, intervalMinutes: 10 },
      agentAutoRunEnabled: false,
      cursorSyncEnabled: false,
      updateEnabled: false,
    });
    const status = "/v1/public-stats/status";
    const preview = "/v1/public-stats/preview";
    const headers = { "X-API-Key": "admin-test" };
    expect((await app.request(status)).status).toBe(401);
    expect((await app.request(preview)).status).toBe(401);
    for (const method of ["GET", "PUT", "PATCH"]) {
      expect((await app.request("/v1/public-stats/boards/any", { method })).status).toBe(401);
    }
    expect((await app.request(`${preview}?days=401`, { headers })).status).toBe(400);
    const response = await app.request(`${preview}?days=1`, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ payloads: [], dates: [], sync: { enabled: false, synced_days: 0 } });
    expect(await (await app.request(status, { headers })).json()).toMatchObject({ enabled: false });
    expect(appDb.query("SELECT * FROM public_stats_sync").all()).toEqual([]);
  });

  test("配置优先读 RUNMARK_，并兼容旧前缀", () => {
    const current = "RUNMARK_PUBLIC_STATS_SCOPE";
    const legacy = "AGENT_TRACKER_PUBLIC_STATS_SCOPE";
    const oldCurrent = process.env[current];
    const oldLegacy = process.env[legacy];
    try {
      delete process.env[current];
      process.env[legacy] = "all";
      expect(loadPublicStatsConfig().scope).toBe("all");
      process.env[current] = "non-company";
      expect(loadPublicStatsConfig().scope).toBe("non-company");
      process.env[current] = "typo";
      expect(loadPublicStatsConfig().scope).toBe("external");
    } finally {
      if (oldCurrent === undefined) delete process.env[current];
      else process.env[current] = oldCurrent;
      if (oldLegacy === undefined) delete process.env[legacy];
      else process.env[legacy] = oldLegacy;
    }
  });
});
