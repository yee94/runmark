import { describe, expect, it, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/db/schema";
import {
  backfillGap,
  listSessionsNeedingSummary,
  listSessionsNeedingMatter,
  markSessionsSkipped,
  type BackfillKind,
} from "../src/services/backfill";

function seedSession(db: Database, id: string, opts: { tokens?: number; started?: string; parent?: string | null; summary?: boolean; archived?: boolean }) {
  db.query(
    "INSERT INTO sessions (id, agent, parent_session_id, started_at, request_count, total_input_tokens, total_output_tokens, total_tokens, total_cost_usd) VALUES ($id, 'opencode', $parent, $started, $req, 10, 10, $tokens, 0.1)",
  ).run({
    $id: id,
    $parent: opts.parent ?? null,
    $started: opts.started ?? "2026-06-01T00:00:00.000Z",
    $req: (opts.tokens ?? 0) > 0 ? 1 : 0,
    $tokens: opts.tokens ?? 0,
  });
  if (opts.summary) {
    db.query("INSERT INTO session_summaries (id, session_id, markdown, created_at) VALUES ($id, $sid, 'md', '2026-06-02T00:00:00.000Z')").run({
      $id: "sum-" + id,
      $sid: id,
    });
  }
  if (opts.archived) {
    db.query("INSERT OR IGNORE INTO matter_archives (id, no, type, status, title, markdown, updated_at) VALUES ('m-1', 'M1', 'feature', 'done', 't', 'md', '2026-06-02T00:00:00.000Z')").run();
    db.query("INSERT INTO matter_sessions (matter_id, session_id) VALUES ('m-1', $sid)").run({ $sid: id });
  }
}

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
  return db;
}

describe("backfill 缺口识别", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
  });

  it("事项缺口按项目聚类排序（同项目连续，再按时间从旧到新）", () => {
    // 跨项目交错的时间线：proj-A 两个、proj-B 一个
    db.query(
      "INSERT INTO sessions (id, agent, repo_url, started_at, request_count, total_tokens, total_cost_usd) VALUES ('a1','opencode','proj-A','2026-06-01T00:00:00.000Z',1,10,0.1)",
    ).run();
    db.query(
      "INSERT INTO sessions (id, agent, repo_url, started_at, request_count, total_tokens, total_cost_usd) VALUES ('b1','opencode','proj-B','2026-06-02T00:00:00.000Z',1,10,0.1)",
    ).run();
    db.query(
      "INSERT INTO sessions (id, agent, repo_url, started_at, request_count, total_tokens, total_cost_usd) VALUES ('a2','opencode','proj-A','2026-06-03T00:00:00.000Z',1,10,0.1)",
    ).run();

    const order = listSessionsNeedingMatter(db);
    // 同项目 proj-A 的 a1、a2 应连续排在一起，proj-B 单独一组
    expect(order).toEqual(["a1", "a2", "b1"]);
  });

  it("摘要缺口：有内容但未摘要的顶层会话，按开始时间从旧到新", () => {
    seedSession(db, "s-new", { tokens: 100, started: "2026-09-01T00:00:00.000Z" });
    seedSession(db, "s-old", { tokens: 100, started: "2026-06-01T00:00:00.000Z" });
    seedSession(db, "s-done", { tokens: 100, summary: true });
    seedSession(db, "s-empty", { tokens: 0 });
    seedSession(db, "s-sub", { tokens: 100, parent: "s-new" });

    const gap = listSessionsNeedingSummary(db);
    expect(gap).toEqual(["s-old", "s-new"]);
  });

  it("事项缺口：有内容但未归档的顶层会话，已摘要与否不影响", () => {
    seedSession(db, "s-a", { tokens: 100, started: "2026-06-01T00:00:00.000Z" });
    seedSession(db, "s-b", { tokens: 100, started: "2026-07-01T00:00:00.000Z", summary: true });
    seedSession(db, "s-archived", { tokens: 100, archived: true });

    const gap = listSessionsNeedingMatter(db);
    expect(gap).toEqual(["s-a", "s-b"]);
  });

  it("backfillGap 分批返回并跳过已处理", () => {
    for (let i = 0; i < 5; i++) {
      seedSession(db, `s-${i}`, { tokens: 100, started: `2026-0${i + 1}-01T00:00:00.000Z` });
    }
    const first = backfillGap(db, "summary", { batchSize: 2 });
    expect(first.total).toBe(5);
    expect(first.sessionIds).toEqual(["s-0", "s-1"]);
    expect(first.remaining).toBe(3);

    for (const sid of ["s-0", "s-1"]) {
      db.query("INSERT INTO session_summaries (id, session_id, markdown, created_at) VALUES ($id, $sid, 'md', '2026-06-02T00:00:00.000Z')").run({ $id: "sum-" + sid, $sid: sid });
    }
    const next = backfillGap(db, "summary", { batchSize: 2 });
    expect(next.sessionIds).toEqual(["s-2", "s-3"]);
    expect(next.remaining).toBe(1);
  });

  it("kind 非法时抛错", () => {
    expect(() => backfillGap(db, "other" as BackfillKind, { batchSize: 2 })).toThrow(/kind/);
  });
});

describe("backfill 分页", () => {
  it("offset 可游标遍历全部缺口", () => {
    const db = freshDb();
    for (let i = 0; i < 5; i++) {
      seedSession(db, `s-${i}`, { tokens: 100, started: `2026-0${i + 1}-01T00:00:00.000Z` });
    }
    const p0 = backfillGap(db, "summary", { batchSize: 2, offset: 0 });
    const p1 = backfillGap(db, "summary", { batchSize: 2, offset: 2 });
    const p2 = backfillGap(db, "summary", { batchSize: 2, offset: 4 });
    expect([...p0.sessionIds, ...p1.sessionIds, ...p2.sessionIds]).toEqual(["s-0", "s-1", "s-2", "s-3", "s-4"]);
    expect(p2.remaining).toBe(0);
    expect(backfillGap(db, "summary", { batchSize: 2, offset: 99 }).sessionIds).toEqual([]);
  });

  it("当天 2 小时前的 ISO 会话应计入缺口，而 1 小时前 idle 但 2 分钟前追加新消息的会话应排除", () => {
    const db = freshDb();
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
    const twoMinAgo = new Date(Date.now() - 2 * 60_000).toISOString();

    seedSession(db, "s-today-old", { tokens: 100, started: twoHoursAgo });
    seedSession(db, "s-resumed", { tokens: 100, started: twoHoursAgo });
    db.query("UPDATE sessions SET ended_at = $ended WHERE id = 's-resumed'").run({ $ended: oneHourAgo });
    db.query(
      "INSERT INTO messages (id, session_id, role, content, created_at) VALUES ('m-fresh', 's-resumed', 'user', 'hi', $t)",
    ).run({ $t: twoMinAgo });

    expect(listSessionsNeedingSummary(db)).toEqual(["s-today-old"]);
  });

  it("近期失败过的旧会话自动沉底，且 summary 跳过标记生效", () => {
    const db = freshDb();
    seedSession(db, "s-bad", { tokens: 100, started: "2026-05-01T00:00:00.000Z" });
    seedSession(db, "s-good", { tokens: 100, started: "2026-06-01T00:00:00.000Z" });
    const now = new Date().toISOString();
    db.exec("PRAGMA foreign_keys = OFF;");
    db.query(`
      INSERT INTO agent_jobs (id, agent_id, status, trigger, target_session_id, started_at, finished_at, error)
      VALUES ('j-fail', 'agent-session-summary', 'failed', 'backfill', 's-bad', $t, $t, 'no user message')
    `).run({ $t: now });

    expect(listSessionsNeedingSummary(db)).toEqual(["s-good", "s-bad"]);
    expect(markSessionsSkipped(db, ["s-bad"], "content_unrecoverable", "summary")).toBe(1);
    expect(listSessionsNeedingSummary(db)).toEqual(["s-good"]);
  });

  it("近期失败批次只把目标和批次中的会话沉底", () => {
    const db = freshDb();
    seedSession(db, "target", { tokens: 100, started: "2026-04-01T00:00:00.000Z" });
    seedSession(db, "batch", { tokens: 100, started: "2026-05-01T00:00:00.000Z" });
    seedSession(db, "context", { tokens: 100, started: "2026-06-01T00:00:00.000Z" });
    db.exec("PRAGMA foreign_keys = OFF;");
    db.query(`
      INSERT INTO agent_jobs (id, agent_id, status, trigger, target_session_id, input_json, started_at, finished_at)
      VALUES ('j-batch', 'agent-session-summary', 'failed', 'backfill', 'target', ?, ?, ?)
    `).run(JSON.stringify({ session_ids: ["batch"], context: "context" }), new Date().toISOString(), new Date().toISOString());

    expect(listSessionsNeedingSummary(db, 2)).toEqual(["context", "target"]);
    expect(listSessionsNeedingSummary(db)).toEqual(["context", "target", "batch"]);
  });
});
