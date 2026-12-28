import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { searchSessions } from "../packages/server/src/db/message-search";
import { hydrateMessageTools } from "../packages/server/src/db/message-tools";
import { digest, foreignKeySummary, hydrateTools, verifyPayloads } from "../packages/server/src/db/payloads";
import { verifyEventBodies } from "../packages/server/src/db/event-blocks";
import { verifyMessageTools } from "../packages/server/src/db/message-tools";

// 仅用于已冻结的两个副本。只输出计数和耗时，不打印消息、项目、用户或查询正文。
const [original, converted, ...terms] = process.argv.slice(2);
if (!original || !converted) throw new Error("compare-storage.ts ORIGINAL.db PACKED.db [terms...]");
function size(path: string) {
  const shards = `${path}.payloads`;
  const files = [path, ...(existsSync(shards) ? readdirSync(shards).filter(n => n.endsWith(".db")).map(n => join(shards, n)) : [])];
  return files.reduce((total, file) => total + statSync(file).size + (existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0), 0);
}
const sizes = [size(original), size(converted)];
const old = new Database(original, { readonly: true });
const next = new Database(converted, { readonly: true });
function equal(a: unknown, b: unknown, name: string) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`Mismatch: ${name}`);
}
try {
  console.log(JSON.stringify({ sizes, ratio: sizes[0] / sizes[1] }));
  for (const table of ["messages", "turns", "sessions", "tool_calls", "agent_jobs", "ingest_events", "matter_archives", "memories"]) {
    const sql = `SELECT count(*) AS n FROM ${table}`;
    equal(old.query(sql).get(), next.query(sql).get(), table);
  }
  const totals = "SELECT SUM(input_tokens),SUM(output_tokens),SUM(cache_read_tokens),SUM(cache_write_tokens),SUM(reasoning_tokens),SUM(total_tokens),SUM(cost_usd) FROM turns NOT INDEXED";
  equal(old.query(totals).get(), next.query(totals).get(), "token/cost");
  for (const [index, term] of (terms.length ? terms : ["数据库", "Runmark", "payload_refs", "ingest_events", "idx_ingest_event_hash", "历史拆库已完成", "自动拆库及完整性校验"]).entries()) {
    const run = (db: Database) => searchSessions(db, term, "SELECT id FROM sessions WHERE parent_session_id IS NULL", "ORDER BY id", { $q: `%${term.replace(/[\\%_]/g, "\\$&")}%` });
    const expected = run(old);
    equal(expected, run(next), `query ${index}`);
    const samples = [old, next].map(db => Array.from({ length: 5 }, () => {
      const start = performance.now();
      const rows = run(db);
      const ms = performance.now() - start;
      equal(expected, rows, `query ${index}`);
      return ms;
    }).sort((a, b) => a - b)[2]);
    console.log(JSON.stringify({ index, hits: expected.length, medianMs: samples, ratio: samples[0] / samples[1] }));
  }
  verifyEventBodies(next);
  verifyMessageTools(next);
  console.log(JSON.stringify(verifyPayloads(next, foreignKeySummary(old))));
  const events = (db: Database) => db.query<{event_hash: string | null; event_json: string}, []>(`SELECT id,source,event_key,session_id,trace_id,span_id,linked_session,native_turn_id,event_hash,event_json FROM ingest_events ORDER BY id`).iterate();
  const convertedEvents = events(next);
  let eventCount = 0;
  for (const { event_json, event_hash, ...metadata } of events(old)) {
    const { event_json: json, event_hash: hash, ...current } = convertedEvents.next().value!;
    equal(metadata, current, `event ${eventCount}`);
    equal(event_hash || digest(event_json), hash, `event identity ${eventCount}`);
    if (event_json !== json && !json.includes('"_runmark_event_block"')) throw new Error(`Changed event ${eventCount}`);
    eventCount++;
  }
  console.log(JSON.stringify({ eventCount }));
  for (const table of ["messages", "tool_calls"] as const) {
    let after = Number.MIN_SAFE_INTEGER, checked = 0;
    const page = old.query<{ rid: number; id: string; tool_calls: string | null }, [number]>(`SELECT rowid AS rid,* FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 250`);
    const readPage = next.query<{ id: string; tool_calls: string | null }, [number]>(`SELECT * FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 250`);
    while (true) {
      const rows = page.all(after);
      if (!rows.length) break;
      const before = rows.map(({ rid, ...row }) => row);
      const current = readPage.all(after);
      equal(before.length, current.length, `${table} page`);
      const hydrate = (db: Database, records: typeof current) => table === "messages" ? hydrateMessageTools(db, records) : hydrateTools(db, records);
      const expected = hydrate(old, before);
      const actual = hydrate(next, current);
      for (let i = 0; i < rows.length; i++) equal(expected[i], actual[i], `${table} row ${rows[i].rid}`);
      checked += rows.length;
      after = rows.at(-1)!.rid;
    }
    console.log(JSON.stringify({ table, checked }));
  }
} finally { old.close(); next.close(); }
