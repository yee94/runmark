import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDatabase } from "../../server/src/db";
import { PublicStatsService } from "../../server/src/services/public-stats";
import { ProjectBoard } from "../../server/src/services/project-board";
import type { PublicStatsDay, PublicStatsFamilyUsage } from "../../shared/src/public-stats";
import worker, { type D1Database, type D1Statement } from "../src";

class Statement implements D1Statement {
  constructor(
    private readonly db: Database,
    private readonly sql: string,
    private readonly values: Array<string | number> = [],
  ) {}

  bind(...values: Array<string | number>) {
    return new Statement(this.db, this.sql, values);
  }

  run() {
    return this.db.query(this.sql).run(...this.values);
  }

  async all<T>() {
    return { results: this.rows<T>() };
  }

  async first<T>() {
    return this.rows<T>()[0] ?? null;
  }

  rows<T>(): T[] {
    return this.db.query<T, Array<string | number>>(this.sql).all(...this.values);
  }
}

class D1Shim implements D1Database {
  constructor(private readonly db: Database) {}

  prepare(sql: string) {
    return new Statement(this.db, sql);
  }

  async batch<T>(statements: Statement[]) {
    return this.db.transaction(() => statements.map((statement) => ({ results: statement.rows<T>() })))();
  }
}

const DOMAIN = "https://stats.example.com";
const TOKEN = "synthetic-ingest-secret";
const BASE = { family: "GPT", tokens: 20_000, turns: 20 } satisfies PublicStatsFamilyUsage;
const CLAUDE = { family: "Claude", tokens: 30_000, turns: 10 } satisfies PublicStatsFamilyUsage;

function day(offset: number) {
  return new Date(Date.now() + (8 * 3_600_000) + offset * 86_400_000).toISOString().slice(0, 10);
}

let db: Database;
let env: Parameters<typeof worker.fetch>[1];

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(await Bun.file(new URL("../migrations/0001_init.sql", import.meta.url)).text());
  db.exec(await Bun.file(new URL("../migrations/0002_workflow.sql", import.meta.url)).text());
  db.exec(await Bun.file(new URL("../migrations/0003_live_board.sql", import.meta.url)).text());
  env = { DB: new D1Shim(db), INGEST_TOKEN: TOKEN, ASSETS: { fetch: async () => new Response("静态页面") } };
});

afterEach(() => db.close());

const request = (path: string, init?: RequestInit) => worker.fetch(new Request(`${DOMAIN}${path}`, init), env);
const ingest = (body: unknown, authorization = `Bearer ${TOKEN}`) => request("/api/ingest", {
  method: "POST",
  headers: { Authorization: authorization, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

test("只允许 Bearer 凭据写入，其余读取公开并拒绝写方法", async () => {
  const date = day(-1);
  const payload = { days: [{ date, version: 1, families: [BASE] }] };
  for (const header of ["", TOKEN, "Bearer wrong", `Basic ${TOKEN}`, `Bearer ${TOKEN} extra`]) {
    const response = await ingest(payload, header);
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  env.INGEST_TOKEN = undefined;
  expect((await ingest(payload)).status).toBe(401);
  env.INGEST_TOKEN = TOKEN;
  expect((await ingest(payload, `bEaReR ${TOKEN}`)).status).toBe(200);
  expect((await request("/api/ingest")).headers.get("Allow")).toBe("POST");
  expect((await request("/api/daily", { method: "POST" })).status).toBe(405);
  expect((await request("/", { method: "PUT" })).status).toBe(405);
  expect((await request("/api/unknown")).status).toBe(404);
  expect(await (await request("/")).text()).toBe("静态页面");
  expect(await (await request("/projects/")).text()).toBe("静态页面");
});

test("严格验证层级、真实日期、家族、整数、批次和重复值", async () => {
  const valid = { date: day(-1), version: 1, families: [BASE] };
  const invalidBodies = [
    null, [], { days: [] }, { days: [valid], repo: "绝不能接受" },
    { days: Array.from({ length: 32 }, (_, i) => ({ ...valid, date: day(-1 - i) })) },
    { days: [valid, valid] },
    ...[
      { date: "2026-04-31" }, { date: "2026-2-03" }, { date: day(0) }, { date: day(1) },
      { version: 0 }, { version: -1 }, { version: "2" }, { version: 3.1 }, { cost: 3 },
      { families: {} }, { families: [BASE, BASE] }, { families: [{ ...BASE, family: "gpt-6-corp" }] },
      { families: [{ ...BASE, provider: "secret" }] }, { families: [{ ...BASE, turns: -1 }] },
      { families: [{ ...BASE, tokens: 4.2 }] }, { families: [{ ...BASE, tokens: Number.MAX_SAFE_INTEGER + 1 }] },
    ].map((override) => ({ days: [valid, { ...valid, date: day(-2), ...override }] })),
  ];
  for (const body of invalidBodies) expect((await ingest(body)).status).toBe(400);
  expect(db.query("SELECT * FROM day_versions").all()).toEqual([]);
});

test("预检查 Content-Length 并限制无长度或低报长度的实际请求体", async () => {
  const headers = { Authorization: `Bearer ${TOKEN}` };
  expect((await request("/api/ingest", { method: "POST", headers: { ...headers, "Content-Length": "999999" } })).status).toBe(413);
  expect((await request("/api/ingest", { method: "POST", headers: { ...headers, "Content-Length": "abc" } })).status).toBe(400);
  for (const length of [undefined, "1"]) {
    const response = await request("/api/ingest", {
      method: "POST",
      headers: length ? { ...headers, "Content-Length": length } : headers,
      body: "汉".repeat(22_000),
    });
    expect(response.status).toBe(413);
  }
  expect((await request("/api/ingest", { method: "POST", headers, body: "{" })).status).toBe(400);
});

test("混合版本仅整日覆盖较新日期，保留删除版本且拒绝回退", async () => {
  const date = day(-1);
  const older = day(-2);
  const ingestDays = async (...days: PublicStatsDay[]) => (await ingest({ days })).json();
  expect(await ingestDays(
    { date, version: 2, families: [BASE, CLAUDE] },
    { date: older, version: 1, families: [BASE] },
  )).toEqual({ accepted: [date, older], ignored: [] });
  expect(await ingestDays(
    { date, version: 3, families: [CLAUDE] },
    { date: older, version: 1, families: [] },
  )).toEqual({ accepted: [date], ignored: [older] });
  expect(db.query("SELECT date, family FROM daily_usage ORDER BY date").all()).toEqual([
    { date: older, family: "GPT" },
    { date, family: "Claude" },
  ]);
  expect(await ingestDays({ date, version: 4, families: [] })).toEqual({ accepted: [date], ignored: [] });
  expect(await ingestDays({ date, version: 3, families: [BASE] })).toEqual({ accepted: [], ignored: [date] });
  expect(db.query("SELECT date, version FROM day_versions ORDER BY date").all()).toEqual([
    { date: older, version: 1 },
    { date, version: 4 },
  ]);
  expect(db.query("SELECT date, family FROM daily_usage").all()).toEqual([{ date: older, family: "GPT" }]);
});

test("写入中途失败时整批回滚，较旧并发请求不会覆盖较新数据", async () => {
  const date = day(-1);
  const older = day(-2);
  await ingest({ days: [{ date, version: 1, families: [BASE] }] });
  db.exec(`
    CREATE TRIGGER fail_insert BEFORE INSERT ON daily_usage WHEN NEW.family = 'Claude'
    BEGIN SELECT RAISE(ABORT, 'forced rollback'); END
  `);
  const failed = await ingest({ days: [
    { date, version: 2, families: [] },
    { date: older, version: 2, families: [CLAUDE] },
  ] });
  expect(failed.status).toBe(500);
  expect(db.query("SELECT date, family FROM daily_usage").all()).toEqual([{ date, family: "GPT" }]);
  expect(db.query("SELECT date, version FROM day_versions").all()).toEqual([{ date, version: 1 }]);
  db.exec("DROP TRIGGER fail_insert");
  await Promise.all([
    ingest({ days: [{ date, version: 4, families: [CLAUDE] }] }),
    ingest({ days: [{ date, version: 3, families: [BASE] }] }),
  ]);
  expect(db.query("SELECT date, family FROM daily_usage").all()).toEqual([{ date, family: "Claude" }]);
});

test("读取日桶与累计家族占比，日桶响应无版本或写入时间", async () => {
  const date = day(-1);
  const older = day(-91);
  expect(await (await request("/api/summary")).json()).toEqual({ tokens: 0, turns: 0, active_days: 0, families: [] });
  expect((await ingest({ days: [
    { date, version: 1, families: [BASE, CLAUDE] },
    { date: older, version: 1, families: [BASE] },
  ] })).status).toBe(200);

  const daily = await request("/api/daily");
  expect(daily.headers.get("Cache-Control")).toContain("public");
  expect(await daily.json()).toEqual({
    from: day(-90), to: date,
    rows: [{ date, ...CLAUDE }, { date, ...BASE }],
  });
  expect(await (await request("/api/daily?days=400")).json()).toEqual({
    from: day(-400), to: date,
    rows: [{ date: older, ...BASE }, { date, ...CLAUDE }, { date, ...BASE }],
  });
  for (const invalid of ["0", "401", "NaN", "1e1", "2.5", ""]) {
    expect((await request(`/api/daily?days=${invalid}`)).status).toBe(400);
  }
  expect(await (await request("/api/summary")).json()).toEqual({
    tokens: 70_000,
    turns: 50,
    active_days: 2,
    families: [
      { family: "GPT", tokens: 40_000, turns: 40, share: 40_000 / 70_000 },
      { ...CLAUDE, share: 30_000 / 70_000 },
    ],
  });
  const head = await request("/api/summary", { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
});

test("Runmark 可直接同步至 Worker，丢失回执并重启后仍会补发删除标记", async () => {
  const source = new Database(":memory:");
  try {
    initializeDatabase(source);
    const date = day(-1);
    const time = `${date}T01:00:00.000Z`;
    source.run(`
      INSERT INTO sessions (id, agent, repo_url, started_at)
      VALUES ('root', 'opencode', 'git@github.com:private/example.git', ?)
    `, [time]);
    source.run(`
      INSERT INTO turns (id, session_id, model, provider, total_tokens, created_at)
      VALUES ('turn', 'root', 'codex/gpt-6.2-sol', 'private-channel', 35001, ?)
    `, [time]);
    let loseReceipt = true;
    const publisher = () => new PublicStatsService(
      source,
      { endpoint: `${DOMAIN}/api/ingest`, token: TOKEN, scope: "external", historyDays: 3, intervalMinutes: 10,
        repositories: ["git@github.com:private/example.git"] },
      { info: () => {}, error: () => {} },
      async (url, init) => {
        const response = await worker.fetch(new Request(url, init), env);
        if (loseReceipt) throw new Error("模拟接收端已提交但回执丢失");
        return response;
      },
    );
    const beforeRestart = publisher();
    await beforeRestart.sync();
    expect(beforeRestart.status()).toMatchObject({ synced_days: 0, pending_days: 1 });
    expect((await (await request("/api/daily")).json()).rows).toEqual([{ date, family: "GPT", tokens: 40_000, turns: 0 }]);

    source.run("DELETE FROM turns WHERE id = 'turn'");
    loseReceipt = false;
    const afterRestart = publisher();
    await afterRestart.sync();
    expect(afterRestart.status()).toMatchObject({ synced_days: 1, pending_days: 0 });
    expect((await (await request("/api/daily")).json()).rows).toEqual([]);
  } finally {
    source.close();
  }
});

test("保留原看板统计、具体模型和小时点阵，并脱敏事项标题和流转", async () => {
  const source = new Database(":memory:");
  try {
    initializeDatabase(source);
    const board = new ProjectBoard(source);
    const repository = "github.com/example/demo-project";
    board.generateBoard({ id: "source-board", name: "secret-board", repo: repository, aliases: [] });
    const { id } = board.create("source-board", "修复登录 API_KEY=do-not-publish-123456", "secret-actor", "secret-reason");
    const now = new Date().toISOString();
    source.run("INSERT INTO sessions (id, agent, repo_url, started_at) VALUES (?, 'opencode', ?, ?)", ["root", `https://${repository}`, now]);
    source.run("INSERT INTO turns (id, session_id, model, provider, total_tokens, cost_usd, created_at) VALUES ('turn', 'root', 'codex/gpt-6.2-sol', 'private-channel', 35001, 1.25, ?)", [now]);
    const sent: string[] = [];
    const config = {
      endpoint: `${DOMAIN}/api/ingest`, token: TOKEN, scope: "external", historyDays: 3, intervalMinutes: 10,
      boardId: "source-board", repositories: [`https://${repository}`], liveBoard: true,
    } as const;
    const createPublisher = (repositories: readonly string[]) => new PublicStatsService(source, { ...config, repositories },
      { info: () => {}, error: () => {} }, async (url, init) => {
      if (url.endsWith("/workflow")) sent.push(init.body as string);
      return worker.fetch(new Request(url, init), env);
    });
    const mismatched = createPublisher(["https://github.com/example/other"]);
    expect(mismatched.status()).toMatchObject({ enabled: false, invalid_board: true });
    expect(await mismatched.preview(3)).toMatchObject({ payloads: [], workflow: null });
    await mismatched.sync();
    expect(sent).toEqual([]);
    const publisher = createPublisher(config.repositories);
    expect((await publisher.preview(3)).workflow?.workflow.cards[0]?.date).toBe(day(0));
    await publisher.sync();
    await publisher.sync();
    expect(sent).toHaveLength(1);
    const path = "/v1/project-boards/public?range=all";
    const before = await (await request(path)).json();
    expect(before.cards[0]).toMatchObject({ stage: "doing", title: "修复登录 API_KEY=[已隐藏]" });
    expect(before.live_board).toBe(true);
    expect(before.stats).toMatchObject({ tokens: 35001, usd: 1.25 });
    expect(before.live.active_sessions).toBe(1);
    expect(before.models[0]).toMatchObject({ model: "gpt-6.2-sol", tokens: 35001 });
    expect(before.heatmap.every((value: { hours: unknown[] }) => value.hours.length === 24)).toBe(true);
    expect(before.heatmap.at(-1).hours).toContain(35001);
    source.run("UPDATE turns SET total_tokens = 35011 WHERE id = 'turn'");
    board.change(id, 0, { stage: "review" }, "secret-actor", "secret-reason");
    await publisher.sync();
    const after = await (await request(path)).json();
    expect(after.cards[0]).toMatchObject({ id: before.cards[0].id, stage: "review" });
    expect(after.recent_events[0]).toMatchObject({ from_stage: "doing", to_stage: "review" });
    const today = await (await request("/v1/project-boards/public?range=today")).json();
    expect(today.stats.tokens).toBe(35011);
    expect(JSON.stringify([before, after, ...sent])).not.toMatch(/secret-|do-not-publish|github\.com|source-board|matter-|private-channel/);
    expect((await request("/api/ingest/workflow", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: sent[0],
    })).status).toBe(409);
    board.setBoardEnabled("source-board", false);
    await publisher.sync();
    expect((await (await request(path)).json()).cards).toEqual([]);
  } finally {
    source.close();
  }
});

test("演示看板独立生成用量与流转，不读取真实数据库", async () => {
  env.DEMO_MODE = "true";
  env.SITE_TITLE = "Yuri · 项目实况";
  db.exec("DROP TABLE daily_usage; DROP TABLE public_board_workflow");
  const snapshot = await (await request("/v1/project-boards/public?range=today")).json();
  expect(snapshot).toMatchObject({ demo: true, project: { name: "Yuri · 项目实况" } });
  expect(snapshot.cards).toHaveLength(8);
  expect(snapshot.recent_events).toHaveLength(8);
  expect(snapshot.heatmap).toHaveLength(42);
  expect(snapshot.heatmap.at(-1).hours).toHaveLength(24);
  expect(snapshot.stats.tokens).toBeGreaterThan(0);
});
