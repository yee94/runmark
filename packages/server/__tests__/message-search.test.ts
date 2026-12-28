import { expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { buildMessageSearch } from "../src/db/message-search";
import { SCHEMA_SQL } from "../src/db/schema";
import { createSessionsRoute } from "../src/routes/sessions";

function fixture() {
  const db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  const route = createSessionsRoute(db);
  const session = db.query("INSERT INTO sessions(id, agent, started_at, title, AISummary, parent_session_id) VALUES (?, 'opencode', ?, ?, ?, ?)");
  const message = db.query("INSERT INTO messages(id, session_id, role, content, created_at) VALUES (?, ?, 'user', ?, '2026-01-01')");
  async function ids(q: string, suffix = "") {
    const res = await route.request(`/v1/sessions?q=${encodeURIComponent(q)}${suffix}`);
    expect(res.status).toBe(200);
    return (await res.json() as { id: string }[]).map(s => s.id);
  }
  return { db, session, message, ids };
}

it("keeps LIKE escaping, case, Unicode, child mapping, metadata, visibility and pagination", async () => {
  const { db, session, message, ids } = fixture();
  session.run("a", "2026-01-02", "Rare_Title", null, null);
  session.run("b", "2026-01-03", null, "Rare_Summary", null);
  session.run("child", "2026-01-04", "childOnly", null, "a");
  session.run("hidden", "2026-01-05", "smartfetch-secondary", null, null);
  session.run("empty", "2026-01-06", "Rare_Title", null, null);
  message.run("1", "a", "x".repeat(33000) + "bad\uffff");
  message.run("2", "b", "RareXTitle 100Zx Straße");
  message.run("3", "child", "前缀RARE_hit%100\\x分词🍀Ä尾部");
  message.run("4", "hidden", "rare_hit");
  const queries = ["rare_", "rare_title", "RARE_SUMMARY", "childOnly", "_hit%", "100\\x", "%", "_", "\\",
    "分", "分词", "词🍀Ä", "🍀ä尾", "STRASSE", "ra", "rare\0ignored", "missing", "bad\ufffd"];
  const before = await Promise.all(queries.map(q => ids(q)));
  expect(before[0]).toEqual(["b", "a"]);
  expect(before[4]).toEqual(["a"]);
  expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE 'message_search_%'").all()).toEqual([]);
  buildMessageSearch(db);
  expect(await Promise.all(queries.map(q => ids(q)))).toEqual(before);
  expect(await ids("rare_", "&limit=1&offset=1")).toEqual(["a"]);
  db.close();
});

it("keeps candidates across byte boundaries, false positives and rolled-back changes", async () => {
  const { db, session, message, ids } = fixture();
  for (let i = 0; i < 19; i++) {
    const key = String(i);
    session.run(key, "2026-01-01", null, null, null);
    message.run(key, key, `${"a".repeat(32768)} token-${key}! abc bcd cde`);
  }
  buildMessageSearch(db);
  for (const i of [0, 7, 8, 15, 16, 18]) expect(await ids(`TOKEN-${i}!`)).toEqual([String(i)]);
  expect(await ids("abcde")).toEqual([]);
  db.exec("BEGIN; UPDATE messages SET content='rollbackText'; ROLLBACK");
  expect(await ids("rollbackText")).toEqual([]);
  expect(await ids("token-8!")).toEqual(["8"]);
  db.close();
});

it("checks a long phrase spanning two overlapping windows without duplicating a session", async () => {
  const { db, session, message, ids } = fixture();
  const term = "跨窗口🌲" + "混合ABC_123%".repeat(15);
  session.run("p", "2026-01-02", null, null, null);
  message.run("m", "p", "X".repeat(8191) + term + term + "Y".repeat(32768));
  buildMessageSearch(db);
  expect(await ids(term)).toEqual(["p"]);
  expect(await ids(term + "end")).toEqual([]);
  db.close();
});

it("tracks changes without rebuilding, including row reuse and parent changes", async () => {
  const { db, session, message, ids } = fixture();
  session.run("p", "2026-01-02", null, null, null);
  session.run("c", "2026-01-03", null, null, "p");
  message.run("p", "p", "original");
  message.run("c", "c", "childText");
  buildMessageSearch(db);
  db.exec("UPDATE sessions SET parent_session_id=NULL WHERE id='c'; UPDATE messages SET content='changed' WHERE id='p'");
  expect(await ids("original")).toEqual([]);
  expect(await ids("changed")).toEqual(["p"]);
  expect(await ids("childText")).toEqual(["c"]);
  db.exec("DELETE FROM messages WHERE id='c'; UPDATE sessions SET AISummary='addedSummary' WHERE id='p'");
  message.run("new", "c", "reuse");
  session.run("s", "2026-01-04", "addedTitle", null, null);
  message.run("s", "s", null);
  db.exec("UPDATE OR ABORT sessions SET title='addedAgain' WHERE id='s'");
  for (let i = 0; i < 2; i++) {
    expect(await ids("childText")).toEqual([]);
    expect(await ids("reuse")).toEqual(["c"]);
    expect(await ids("added")).toEqual(["s", "p"]);
    buildMessageSearch(db);
  }
  db.close();
});

// RUNMARK_SEARCH_BENCH=1 bun test packages/server/__tests__/message-search.test.ts
it.skipIf(!process.env.RUNMARK_SEARCH_BENCH)("measures selective HTTP searches on repository text", async () => {
  const { db, session, message, ids } = fixture();
  const root = `${import.meta.dir}/../src`;
  const corpus = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".ts")).sort()
    .map(f => readFileSync(`${root}/${f}`, "utf8")).join("\n").match(/.{1,2048}/gsu)!;
  const readme = readFileSync(`${import.meta.dir}/../../../README.md`, "utf8");
  let bytes = 0;
  db.transaction(() => {
    for (let i = 0; i < 60000; i++) {
      const text = i === 41000 ? readme : corpus[i % corpus.length];
      const id = String(i % 6000);
      if (i < 6000) session.run(id, "2026-01-01", text.slice(0, 30), text.slice(30, 180), null);
      message.run(String(i), id, text);
      bytes += Buffer.byteLength(text);
    }
  })();
  const size = () => (db.query("SELECT page_count * page_size AS n FROM pragma_page_count, pragma_page_size").get() as { n: number }).n;
  async function measure(q: string) {
    const result = await ids(q);
    expect(result.length).toBeGreaterThan(0);
    const times = [];
    for (let j = 0; j < 5; j++) {
      const start = performance.now();
      expect(await ids(q)).toEqual(result);
      times.push(performance.now() - start);
    }
    return { result, ms: times.sort((a, b) => a - b)[2] };
  }
  const terms = ["安装客户端插件", "可配置智能体", "setup.sh", "子会话正文", "cache_write_tokens"];
  const before = [];
  for (const q of terms) before.push(await measure(q));
  const initial = size(), start = performance.now();
  const { blocks } = buildMessageSearch(db);
  console.log({ bytes, initial, blocks, indexBytes: size() - initial, buildMs: performance.now() - start });
  for (const [i, q] of terms.entries()) {
    const after = await measure(q);
    expect(after.result).toEqual(before[i].result);
    console.log({ q, hits: after.result.length, baseline: before[i].ms, indexed: after.ms, speedup: before[i].ms / after.ms });
  }
  db.close();
}, 120000);
