import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { compactMessageTools, restoreMessageTools, verifyMessageTools } from "./message-tools";
import { buildMessageSearch, dropMessageSearch } from "./message-search";
import { compactEventIndex } from "./compact-events";
import { compactEventBodies, verifyEventBodies } from "./event-blocks";
import { transcodeShard } from "./payload-blocks";
import { databasePath, externalizePayloads, foreignKeySummary, initializePayloadStorage, packedStorage, payloadBatch, payloadsEnabled, shardPath, verifyPayloads } from "./payloads";

function sync(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function packSmallTools(db: Database) {
  if (!payloadsEnabled(db)) return 0;
  const query = db.query<{ id: string; rid: number }, [number]>(`SELECT id,rowid AS rid FROM tool_calls WHERE rowid>? AND
    (length(CAST(args AS BLOB))>=1024 OR length(CAST(output_text AS BLOB))>=1024 OR length(CAST(output_metadata AS BLOB))>=1024)
    ORDER BY rowid LIMIT 2000`);
  let count = 0, cursor = 0;
  while (true) {
    const rows = query.all(cursor);
    if (!rows.length) return count;
    payloadBatch(db, () => {
      for (const row of rows) count += externalizePayloads(db, "tool_calls", row.id);
    });
    cursor = rows.at(-1)!.rid;
  }
}

const log = (step: string) => console.error(`[storage] ${new Date().toISOString()} ${step}`);

/** 仅处理上次完成之后的新增事件和工具快照，检索变动行在重建前仍由 LIKE 复核。 */
export function refreshPackedStorage(db: Database) {
  return db.transaction(() => {
    if (!packedStorage(db)) throw new Error("Requires packed storage");
    const cursor = db.query<{ event_id: number; message_row: number }, []>("SELECT event_id,message_row FROM packed_cursor WHERE id=1").get();
    if (!cursor) throw new Error("Missing packed storage cursor");
    const eventBodies = compactEventBodies(db, cursor.event_id);
    const messages = compactMessageTools(db, cursor.message_row);
    updateCursor(db);
    return { eventBodies, messages };
  }).immediate();
}

function updateCursor(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS packed_cursor(id INTEGER PRIMARY KEY CHECK(id=1),event_id INTEGER NOT NULL,message_row INTEGER NOT NULL);
    INSERT OR REPLACE INTO packed_cursor VALUES(1,COALESCE((SELECT MAX(id) FROM ingest_events),0),COALESCE((SELECT MAX(rowid) FROM messages),0))`);
}

/** 调用者持有未发布的独立快照，失败时丢弃整个暂存目录。 */
export function packSnapshot(db: Database) {
  initializePayloadStorage(db);
  db.exec("CREATE TABLE IF NOT EXISTS runmark_packed_storage(version INTEGER PRIMARY KEY CHECK(version=1)); INSERT OR IGNORE INTO runmark_packed_storage VALUES(1)");
  log("events");
  const events = compactEventIndex(db);
  if (events.deduplicated) throw new Error("Event identity conflict: refusing to drop historical rows");
  log("event bodies");
  const eventBodies = db.transaction(() => compactEventBodies(db))();
  log("messages");
  const messages = compactMessageTools(db);
  updateCursor(db);
  log("tools");
  return { events, eventBodies, messages, tools: packSmallTools(db) };
}

/** 仅生成独立目录。主库先固定水位，月库只追加。发布前关闭句柄并验证新旧外键基线。 */
export function convertStorage(source: Database, out: string, packed: boolean) {
  const destination = resolve(out);
  if (existsSync(destination)) throw new Error("Storage destination already exists");
  mkdirSync(dirname(destination), { recursive: true });
  const stage = mkdtempSync(join(dirname(destination), ".runmark-convert-"));
  const path = join(stage, "main.db");
  try {
    log("snapshot");
    const { journal_mode } = source.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!;
    source.query("VACUUM INTO ?").run(path);
    const db = new Database(path, { readwrite: true });
    let stats;
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA cache_size=-131072");
      const baseline = foreignKeySummary(db);
      const shards = `${databasePath(source)}.payloads`;
      if (existsSync(shards)) {
        mkdirSync(`${path}.payloads`);
        for (const name of readdirSync(shards).sort()) {
          if (!/^\d{4}-\d{2}\.db$/.test(name)) continue;
          const month = name.slice(0, 7);
          log(month);
          const input = new Database(shardPath(source, month), { readonly: true });
          try {
            const target = new Database(shardPath(db, month), { create: true });
            try { input.transaction(() => transcodeShard(input, target, month, packed))(); }
            finally { target.close(); }
          } finally { input.close(); }
        }
      }
      if (packed) {
        stats = packSnapshot(db);
      } else {
        db.transaction(() => verifyEventBodies(db, true))();
        stats = restoreMessageTools(db);
        dropMessageSearch(db);
        db.exec("DROP TABLE IF EXISTS packed_cursor; DROP TABLE IF EXISTS runmark_packed_storage");
      }
      log("vacuum");
      db.exec("VACUUM");
      if (packed) {
        log("search");
        buildMessageSearch(db);
      }
      log("verify");
      verifyMessageTools(db);
      verifyEventBodies(db);
      stats = { ...stats, ...verifyPayloads(db, baseline) };
      if (journal_mode === "wal") db.exec("PRAGMA journal_mode=WAL");
    } finally { db.close(); }
    sync(path);
    if (existsSync(`${path}.payloads`)) sync(`${path}.payloads`);
    sync(stage);
    if (existsSync(destination)) throw new Error("Storage destination already exists");
    renameSync(stage, destination);
    sync(dirname(destination));
    return { ...stats, packed, mainBytes: statSync(join(destination, "main.db")).size, db: join(destination, "main.db") };
  } finally { if (existsSync(stage)) rmSync(stage, { recursive: true, force: true }); }
}
