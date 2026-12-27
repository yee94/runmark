import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_SQL } from "../src/db/schema";
import { createSessionsRoute, createStatsRoute } from "../src/routes/sessions";
import { ProjectBoard } from "../src/services/project-board";
import { usageReady, warmUsageCache } from "../src/services/usage-cache";
import { ingestService } from "../src/services/ingest";

let dir: string;
let db: Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runmark-usage-"));
  db = new Database(join(dir, "test.db"));
  db.exec(SCHEMA_SQL);
  db.exec(`
    INSERT INTO sessions(id, agent, repo_url, started_at, parent_session_id) VALUES
      ('s', 'opencode', 'https://example.org/team/app', '2026-12-10T01:00:00.000Z', NULL),
      ('child', 'opencode', NULL, '2026-12-10T02:00:00.000Z', 's'),
      ('other', 'opencode', NULL, '2026-12-10T03:00:00.000Z', NULL);
    INSERT INTO turns(id,session_id,provider,model,total_tokens,cost_usd,duration_ms,created_at) VALUES
      ('a','s','p','m',7,0.25,1,'2026-12-10T15:00:00.000Z'),
      ('b','s','p','m',11,0.5,3,'2026-12-10T15:59:59.999Z'),
      ('c','s','p','m',13,0.25,4,'2026-12-10T16:00:00.000Z'),
      ('d','s','p','m',17,0.25,8,'2026-12-10T16:59:00.000Z'),
      ('e','s','p','m',19,0.25,20,'2026-12-11T17:00:00.000Z'),
      ('f','s','p','m',23,0.25,30,'2026-12-11T17:01:00.000Z'),
      ('g','child','p','m',100,1,7,'2026-12-10T16:12:00.000Z');
    INSERT INTO tool_calls(id,session_id,tool_name,call_id,additions,deletions,created_at)
      VALUES ('tool','child','edit','call',10,5,'2026-12-10T16:01:00.000Z');
  `);
});
afterEach(() => {
  setSystemTime();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("项目管理按真实最后一轮统计活跃会话，预热后两个列表都不再读历史明细", async () => {
  setSystemTime(new Date("2026-12-10T16:59:30.000Z"));
  const board = new ProjectBoard(db);
  board.generateBoard(board.projects().find(p => p.repo)!);
  db.exec(`DELETE FROM turns WHERE id IN ('e','f');
    UPDATE turns SET client_id='desktop' WHERE id='a';
    INSERT INTO messages(id,session_id,role,client_id,created_at) VALUES ('prompt','s','user','mobile','2026-12-10T15:00:02.000Z');`);
  const list = createSessionsRoute(db);
  const before = board.boardAdminSummaries();
  const original = await (await list.request("/v1/sessions")).json();
  expect(before[0]).toMatchObject({ active_sessions: 1, last_activity_at: "2026-12-10T16:59:00.000Z", today_tokens: 130, total_tokens: 148 });
  await warmUsageCache(db);
  const queries: string[] = [];
  const prepare = db.query.bind(db);
  Object.defineProperty(db, "query", { value: (sql: string) => { queries.push(sql); return prepare(sql); } });
  expect(board.boardAdminSummaries()).toEqual(before);
  expect(await (await list.request("/v1/sessions")).json()).toEqual(original);
  expect(queries.filter(sql => /(?:FROM|JOIN) (turns|messages|tool_calls)\b/i.test(sql))).toEqual([]);
  db.exec("UPDATE sessions SET repo_url=NULL WHERE id='s'");
  expect(board.boardAdminSummaries()[0]?.total_tokens).toBe(0);
});

async function snapshot(connection: Database) {
  const stats = createStatsRoute(connection);
  const sessions = createSessionsRoute(connection);
  const board = new ProjectBoard(connection);
  const project = board.projects().find(p => p.repo)!;
  const results = [];
  for (const query of ["range=all", "from=2026-12-10T15:30:00Z&to=2026-12-11T17:00:00Z", "from=2026-12-10T16:00:00Z&to=2026-12-10T16:30:00Z"]) {
    for (const endpoint of ["summary", "by-model", "daily"]) {
      const response = await stats.request(`/v1/stats/${endpoint}?${query}`);
      expect(response.status).toBe(200);
      results.push(await response.json());
    }
  }
  results.push(await (await sessions.request("/v1/sessions")).json());
  const now = new Date("2026-12-11T17:00:00.000Z");
  for (const range of ["yesterday", "30d", "all"]) results.push(board.metricsSnapshot(project, range, now));
  return results;
}

test("临时汇总与明细一致，支持只读库、外部提交及精确时间边界", async () => {
  const reader = new Database(db.filename, { readonly: true });
  try {
    const schema = db.query("SELECT * FROM sqlite_master").all();
    await warmUsageCache(reader);
    expect(usageReady(reader)).toBe(true);
    expect(reader.query("SELECT COUNT(*) AS groups, SUM(turn_count) AS turns FROM temp.usage_hours").get()).toEqual({ groups: 4, turns: 7 });
    expect(await snapshot(reader)).toEqual(await snapshot(db));
    expect(db.query("SELECT * FROM sqlite_master").all()).toEqual(schema);
    db.run("UPDATE turns SET total_tokens = 900 WHERE id='a'");
    expect(await snapshot(reader)).toEqual(await snapshot(db));
  } finally { reader.close(); }
});

test("预热和增量刷新期间可正常写入，同一批的重报不会重复计数", async () => {
  const warming = warmUsageCache(db);
  const turn = {
    type: "turn.completed" as const, session_id: "new", turn_id: "live", model: "m", provider: "p",
    input_tokens: 4, output_tokens: 3, total_tokens: 7, cost_usd: 0.5, duration_ms: 100, created_at: "2026-12-10T16:10:00.000Z",
  };
  expect(ingestService.ingestBatch(db, [turn, turn]).errors).toEqual([]);
  await warming;
  const stats = createStatsRoute(db);
  const totals = async () => (await stats.request("/v1/stats/summary?range=all")).json();
  expect(await totals()).toMatchObject({ turns: 8, tokens: { total: 197 } });
  const revision = { ...turn, input_tokens: 14, total_tokens: 17 };
  expect(ingestService.ingestBatch(db, [revision, revision]).errors).toEqual([]);
  expect(await totals()).toMatchObject({ turns: 8, tokens: { total: 207 } });
  expect(usageReady(db)).toBe(true);
  const board = new ProjectBoard(db);
  const project = board.projects().find(p => p.repo)!;
  const now = new Date("2026-12-11T17:00:00.000Z");
  const ranges = ["today", "yesterday", "7d", "30d", "all"];
  const batch = board.metricsForRanges(project, ranges, now);
  for (const range of ranges) expect(batch.get(range)).toEqual(board.metricsSnapshot(project, range, now));
});

test("提交、回滚、历史修订、会话移动和删除都与直接查询一致", async () => {
  const raw = new Database(db.filename, { readonly: true });
  try {
    await warmUsageCache(db);
    db.exec(`BEGIN; UPDATE turns SET total_tokens = 0; ROLLBACK;
      UPDATE turns SET total_tokens=123, cost_usd=3, model='updated' WHERE id='c';
      UPDATE turns SET session_id='other' WHERE id='b';
      UPDATE tool_calls SET additions=20 WHERE id='tool';
      DELETE FROM turns WHERE id='g';
      INSERT INTO messages(id,session_id,role,created_at) VALUES('new','other','user','2026-12-12T00:00:00.000Z');`);
    expect(await snapshot(db)).toEqual(await snapshot(raw));
    db.exec(`DELETE FROM messages; DELETE FROM tool_calls;
      UPDATE sessions SET parent_session_id='s' WHERE id='other';
      INSERT INTO turns(id,session_id,provider,model,total_tokens,created_at)
        VALUES('copy','s','p','m',13,'2026-12-10T16:12:00.000Z');`);
    expect(await snapshot(db)).toEqual(await snapshot(raw));
  } finally { raw.close(); }
});
