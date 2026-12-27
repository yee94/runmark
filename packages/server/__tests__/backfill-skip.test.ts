import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/db/schema";
import { markSessionsSkipped, listSessionsNeedingMatter } from "../src/services/backfill";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
  return db;
}

function seed(db: Database, id: string) {
  db.query(
    "INSERT INTO sessions (id, agent, parent_session_id, started_at, request_count, total_input_tokens, total_output_tokens, total_tokens, total_cost_usd) VALUES ($id, 'opencode', NULL, '2026-06-01T00:00:00.000Z', 1, 10, 10, 100, 0.1)",
  ).run({ $id: id });
}

describe("业务性跳过留痕", () => {
  it("跳过会话写为 skipped 状态，不再计入事项缺口", () => {
    const db = makeDb();
    seed(db, "s-routine");
    seed(db, "s-real");

    expect(markSessionsSkipped(db, ["s-routine"], "routine_content")).toBe(1);

    const rows = db.query("SELECT session_id, reason FROM matter_skipped_sessions ORDER BY session_id").all() as any[];
    expect(rows).toEqual([{ session_id: "s-routine", reason: "routine_content" }]);
    // 跳过后不再计入事项缺口
    expect(listSessionsNeedingMatter(db)).toEqual(["s-real"]);
  });

  it("重复标记幂等（不产生第二行）", () => {
    const db = makeDb();
    seed(db, "s-1");
    markSessionsSkipped(db, ["s-1"], "routine_content");
    markSessionsSkipped(db, ["s-1"], "routine_content");
    const count = (db.query("SELECT COUNT(*) AS c FROM matter_skipped_sessions WHERE session_id = 's-1'").get() as any).c;
    expect(count).toBe(1);
  });

  it("已归档会话不会被跳过标记覆盖", () => {
    const db = makeDb();
    seed(db, "s-2");
    db.query("INSERT INTO matter_archives (id, no, type, status, title, markdown, updated_at) VALUES ('m-1','M1','Fix','done','t','md','2026-09-01T00:00:00.000Z')").run();
    db.query("INSERT INTO matter_sessions (matter_id, session_id) VALUES ('m-1', 's-2')").run();

    markSessionsSkipped(db, ["s-2"], "routine_content");

    const row = db.query("SELECT matter_id FROM matter_sessions WHERE session_id = 's-2'").get() as any;
    expect(row.matter_id).toBe("m-1");
    const skipped = db.query("SELECT COUNT(*) AS c FROM matter_skipped_sessions WHERE session_id = 's-2'").get() as any;
    expect(skipped.c).toBe(0);
  });

  it("空列表无副作用", () => {
    const db = makeDb();
    expect(markSessionsSkipped(db, [], "routine_content")).toBe(0);
  });
});
