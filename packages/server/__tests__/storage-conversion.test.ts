import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_SQL } from "../src/db/schema";
import { hydratePayloads, hydrateTools, initializePayloadStorage, shardPath, verifyPayloads } from "../src/db/payloads";
import { backupStorage, restoreStorage } from "../src/db/storage-backup";
import { convertStorage, refreshPackedStorage } from "../src/db/storage-conversion";
import { ingestService } from "../src/services/ingest";
import { hydrateMessageTools } from "../src/db/message-tools";

const roots: string[] = [];
const handles: Database[] = [];
function open(path: string) {
  const db = new Database(path);
  handles.push(db);
  return db;
}
afterEach(() => {
  for (const db of handles.splice(0)) db.close();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runmark-repack-"));
  roots.push(root);
  const db = open(join(root, "source.db"));
  db.exec(SCHEMA_SQL);
  initializePayloadStorage(db, true);
  const created_at = "2026-10-31T15:59:59Z";
  const snapshots = JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ id: String(i), name: "read" })));
  const result = ingestService.ingestBatch(db, [
    { type: "session.created", session_id: "s", agent: "codex", created_at },
    { type: "message", session_id: "s", role: "assistant", message_id: "m", content: "测试🌲".repeat(64), created_at },
    ...Array.from({ length: 35 }, (_, i) => ({ type: "tool.result" as const, session_id: "s", call_id: `c${i}`,
      tool_name: "read", output_text: `${i}:${"中文😀".repeat(i === 1 ? 120000 : 1000)}`, args: { text: "a".repeat(1100) }, duration_ms: 1,
      created_at: i % 2 ? created_at : "2026-10-31T16:00:00Z" })),
  ]);
  expect(result.errors).toEqual([]);
  db.query("UPDATE messages SET tool_calls=? WHERE id='m'").run(snapshots);
  return { db, root };
}

function data(db: Database) {
  const tools = db.query<{id: string}, []>("SELECT * FROM tool_calls ORDER BY id").all();
  const messages = db.query<{id: string; tool_calls: string | null}, []>("SELECT * FROM messages ORDER BY id").all();
  return { tools: hydrateTools(db, tools), messages: hydrateMessageTools(db, messages) };
}

test("pack → late ingest → incremental backup → restore → legacy unpack preserves bytes and months", () => {
  const { db, root } = fixture();
  db.exec("PRAGMA journal_mode=WAL");
  const before = data(db);
  const backup = join(root, "backup");
  backupStorage(db, backup);
  const out = join(root, "packed");
  const packed = open(convertStorage(db, out, true).db);
  const find = (conn: Database) => conn.query<{ id: number; event_json: string }, []>("SELECT id,event_json FROM ingest_events WHERE event_key='message:m'").get()!;
  expect(find(packed).event_json).toContain("_runmark_event_block");
  expect(hydratePayloads(packed, "ingest_events", find(packed))).toEqual(find(db));
  const replay = JSON.parse(find(db).event_json);
  expect(ingestService.ingestBatch(packed, [replay]).errors).toEqual([]);
  expect(packed.query("SELECT COUNT(*) n FROM ingest_events WHERE event_key='message:m'").get()).toEqual({n:1});
  expect(data(db)).toEqual(before);
  expect(data(packed)).toEqual(before);
  expect(() => convertStorage(db, out, true)).toThrow("already exists");
  expect(backupStorage(packed, backup).copiedMonths).toHaveLength(2);
  const late = { type: "tool.result" as const, session_id: "s", call_id: "late", tool_name: "read", duration_ms: 2,
    output_text: "late".repeat(3000), created_at: "2026-10-01T00:00:00Z" };
  expect(ingestService.ingestBatch(packed, [late, late]).errors).toEqual([]);
  const current = data(packed);
  expect(current.tools).toHaveLength(36);
  const copy = backupStorage(packed, backup);
  expect(copy.reusedMonths).toEqual(["2026-11"]);
  const restored = open(restoreStorage(copy.manifest, join(root, "restore")).db);
  expect(data(restored)).toEqual(current);
  const legacy = open(convertStorage(restored, join(root, "legacy"), false).db);
  for (const conn of [packed, restored, legacy]) expect(conn.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(find(legacy)).toEqual(find(db));
  expect(data(legacy)).toEqual(current);
  expect(legacy.query("SELECT tool_calls FROM messages").get()).toEqual({ tool_calls: before.messages[0].tool_calls });
  for (const month of ["2026-10", "2026-11"]) {
    expect(open(shardPath(legacy, month)).query("SELECT DISTINCT codec FROM payloads").all()).toEqual([{ codec: "deflate" }]);
  }
});

test("bad blocks fail closed and never publish a partial rollback", () => {
  const { db, root } = fixture();
  const packed = open(convertStorage(db, join(root, "packed"), true).db);
  open(shardPath(packed, "2026-11")).exec("UPDATE payload_blocks SET body=x'01'");
  expect(() => verifyPayloads(packed)).toThrow();
  const out = join(root, "broken");
  expect(() => convertStorage(packed, out, false)).toThrow();
  expect(existsSync(out)).toBe(false);
  expect(verifyPayloads(db).valid).toBe(true);
});

test("archive verification rejects changed matching metadata even when the compressed body is intact", () => {
  const { db, root } = fixture();
  const packed = open(convertStorage(db, join(root, "packed"), true).db);
  packed.exec(`UPDATE ingest_events SET event_json=json_set(event_json,'$.role','user') WHERE event_key='message:m'`);
  expect(() => backupStorage(packed, join(root, "backup"), true)).toThrow("Invalid archived event projection");
  expect(() => convertStorage(packed, join(root, "old"), false)).toThrow("Invalid archived event projection");
  expect(existsSync(join(root, "old"))).toBe(false);
});

test("tail compaction processes new messages only once and includes them in rollback", () => {
  const { db, root } = fixture();
  expect(() => refreshPackedStorage(db)).toThrow();
  const packed = open(convertStorage(db, join(root, "packed"), true).db);
  const event = { type: "message" as const, message_id: "tail", content: "新增正文".repeat(40), session_id: "s",
    role: "assistant" as const, created_at: "2026-12-25T11:00:00Z", tool_calls: [{ id: "new", name: "a".repeat(700) }] };
  expect(ingestService.ingestBatch(packed, [event]).errors).toEqual([]);
  const before = data(packed);
  expect(refreshPackedStorage(packed)).toMatchObject({ eventBodies: 1, messages: { messages: 1 } });
  expect(refreshPackedStorage(packed)).toMatchObject({ eventBodies: 0, messages: { messages: 0 } });
  expect(data(packed)).toEqual(before);
  const legacy = open(convertStorage(packed, join(root, "out"), false).db);
  expect(data(legacy)).toEqual(before);
  expect(legacy.query("SELECT 1 FROM sqlite_master WHERE name LIKE 'message_search_%'").get()).toBeNull();
});

test("storage CLI packs a frozen copy, compares both files and unpacks for the previous service", () => {
  const { db, root } = fixture();
  const source = join(root, "source.db"), out = join(root, "packed"), path = join(out, "main.db");
  const cli = (file: string, ...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../../scripts", file), ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  };
  cli("sqlite-storage.ts", "pack", "--db", source, "--out", out);
  expect(cli("compare-storage.ts", source, path, "测试")).toContain('"eventCount":37');
  cli("sqlite-storage.ts", "verify", "--db", path);
  cli("sqlite-storage.ts", "unpack", "--db", path, "--out", join(root, "legacy"));
  expect(data(open(join(root, "legacy/main.db")))).toEqual(data(db));
});

test("incremental backups share immutable chunks and retain independently restorable points", () => {
  const { db, root } = fixture();
  db.exec("CREATE TABLE extra(id INTEGER PRIMARY KEY, data BLOB); INSERT INTO extra VALUES(1, randomblob(2097152))");
  const folder = join(root, "delta"), chunks = join(folder, "chunks");
  const first = backupStorage(db, folder, true);
  const initial = new Set(readdirSync(chunks));
  const again = backupStorage(db, folder, true);
  expect(again.reusedMonths.length).toBe(2);
  expect(new Set(readdirSync(chunks))).toEqual(initial);
  db.exec("UPDATE messages SET content='after'");
  const next = backupStorage(db, folder, true);
  const extra = readdirSync(chunks).filter(n => !initial.has(n));
  expect(extra.length).toBeGreaterThan(0);
  expect(extra.length).toBeLessThan(initial.size);
  const old = open(restoreStorage(first.manifest, join(root, "first")).db);
  const latest = open(restoreStorage(next.manifest, join(root, "latest")).db);
  expect(old.query("SELECT content FROM messages").get()).not.toEqual({ content: "after" });
  expect(data(latest)).toEqual(data(db));
  writeFileSync(join(chunks, extra[0]), "bad");
  expect(() => restoreStorage(next.manifest, join(root, "corrupt"))).toThrow();
  expect(existsSync(join(root, "corrupt"))).toBe(false);
});
