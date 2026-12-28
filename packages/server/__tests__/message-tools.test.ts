import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { compactMessageTools, restoreMessageTools } from "../src/db/message-tools";
import { SCHEMA_SQL } from "../src/db/schema";
import { createSessionsRoute } from "../src/routes/sessions";
import { MemoryService } from "../src/services/memory";

let db: Database;
const text = ` [ { "name": "工具🧪", "args": "${"a\\n".repeat(500)}" } ] \n`;
function add(id: string, tools: string | null, session = "a") {
  db.query(`INSERT INTO messages(id,session_id,role,content,tool_calls,created_at)
    VALUES (?,?,'assistant','find-me',?,?)`).run(id, session, tools, id);
}
const bytes = () => db.query("SELECT id, typeof(tool_calls), hex(tool_calls) FROM messages ORDER BY id").all();
beforeEach(() => {
  db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(SCHEMA_SQL);
  db.exec("INSERT INTO sessions(id,agent,started_at) VALUES ('a','test','2026-01-01'), ('b','test','2026-01-01')");
});
afterEach(() => db.close());

test("per-session blocks preserve pagination, search, extraction and exact bytes across cycles", async () => {
  add("1", text);
  add("2", text + "\0changed");
  add("3", text, "b");
  add("4", null);
  add("5", "[]");
  const original = bytes();
  const route = createSessionsRoute(db);
  const get = async (path: string) => (await route.request(`/v1/sessions${path}`)).json();
  const page = await get("/a/messages?limit=2&offset=1");
  const search = await get("?q=find-me");
  expect(search).toHaveLength(2);
  const memory = new MemoryService(db);
  const extraction = memory.getExtractionMessages("a", 0);
  for (let cycle = 0; cycle < 2; cycle++) {
    expect(compactMessageTools(db)).toMatchObject({ messages: 3, blocks: 2 });
    expect(compactMessageTools(db).messages).toBe(0);
    expect(await get("/a/messages?limit=2&offset=1")).toEqual(page);
    expect(await get("?q=find-me")).toEqual(search);
    expect(memory.getExtractionMessages("a", 0)).toEqual(extraction);
    expect(restoreMessageTools(db).restored).toBe(3);
    expect(restoreMessageTools(db).restored).toBe(0);
    expect(bytes()).toEqual(original);
  }
});

test("inline writes, replacement, rename, explicit null and deletes never resurrect old snapshots", () => {
  for (const id of ["1", "2", "3", "4", "5"]) add(id, text + id);
  add("6", text, "b");
  compactMessageTools(db);
  db.exec(`UPDATE messages SET tool_calls='new' WHERE id='1';
    UPDATE messages SET tool_calls=NULL WHERE id='2';
    DELETE FROM messages WHERE id='3';
    REPLACE INTO messages(id,session_id,role,created_at) VALUES ('4','a','user','4');
    UPDATE messages SET id='7',content='edit' WHERE id='5';
    DELETE FROM sessions WHERE id='b'`);
  add("3", null);
  add("8", text);
  expect(db.query("SELECT count(*) AS n FROM message_tool_blocks").get()).toEqual({ n: 1 });
  expect(restoreMessageTools(db).restored).toBe(1);
  const rows = db.query<{ tool_calls: string | null }, []>("SELECT tool_calls FROM messages ORDER BY id").all();
  expect(rows.map(row => row.tool_calls)).toEqual(["new", null, null, null, text + "5", text]);
});

test("only requested blocks are decoded and corruption rolls back restore", async () => {
  add("1", text);
  add("2", "x".repeat(2 * 1024 * 1024));
  expect(compactMessageTools(db).blocks).toBe(2);
  db.exec("UPDATE message_tool_blocks SET body=x'01' WHERE id=2");
  const page = await createSessionsRoute(db).request("/v1/sessions/a/messages?limit=1");
  expect(await page.json()).toMatchObject([{ id: "1", tool_calls: text }]);
  expect(() => restoreMessageTools(db)).toThrow();
  expect(db.query("SELECT count(*) AS n FROM message_tool_refs").get()).toEqual({ n: 2 });
  expect(db.query("SELECT count(tool_calls) AS n FROM messages").get()).toEqual({ n: 0 });
});
