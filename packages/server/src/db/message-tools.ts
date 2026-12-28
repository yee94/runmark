import type { Database } from "bun:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { digest } from "./payloads";

const BLOCK_BYTES = 2 * 1024 * 1024;
type Ref = { message_id: string; block_id: number; start: number; bytes: number; hash: string };

function hasRefs(db: Database) {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_tool_refs'").get();
}

// 引用独立于原表。显式写 NULL 也会撤销引用，REPLACE 在未启用递归触发器时由 INSERT 清理。
function initialize(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS message_tool_blocks (id INTEGER PRIMARY KEY, body BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS message_tool_refs (
      message_id TEXT PRIMARY KEY, block_id INTEGER NOT NULL, start INTEGER NOT NULL,
      bytes INTEGER NOT NULL, hash TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS message_tool_block_idx ON message_tool_refs(block_id);
    CREATE TRIGGER IF NOT EXISTS message_tool_gc AFTER DELETE ON message_tool_refs BEGIN
      DELETE FROM message_tool_blocks WHERE id=OLD.block_id
        AND NOT EXISTS (SELECT 1 FROM message_tool_refs WHERE block_id=OLD.block_id);
    END;
    CREATE TRIGGER IF NOT EXISTS message_tool_delete AFTER DELETE ON messages BEGIN
      DELETE FROM message_tool_refs WHERE message_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS message_tool_insert AFTER INSERT ON messages BEGIN
      DELETE FROM message_tool_refs WHERE message_id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS message_tool_update AFTER UPDATE OF tool_calls ON messages BEGIN
      DELETE FROM message_tool_refs WHERE message_id IN (OLD.id, NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS message_tool_rename AFTER UPDATE OF id ON messages WHEN OLD.id IS NOT NEW.id BEGIN
      DELETE FROM message_tool_refs WHERE message_id=NEW.id;
      UPDATE message_tool_refs SET message_id=NEW.id WHERE message_id=OLD.id;
    END;`);
}

/** 离线按会话和时间聚合相邻快照，单条超大快照独占一块。仅在节省空间时替换原文。 */
export function compactMessageTools(db: Database, after = Number.MIN_SAFE_INTEGER) {
  return db.transaction(() => {
    initialize(db);
    const stats = { messages: 0, blocks: 0, rawBytes: 0, compressedBytes: 0 };
    const select = db.query<{ body: Uint8Array }, [string]>("SELECT CAST(tool_calls AS BLOB) AS body FROM messages WHERE id=?");
    const insert = db.query("INSERT INTO message_tool_blocks(body) VALUES (?)");
    const clear = db.query("UPDATE messages SET tool_calls=NULL WHERE id=?");
    const link = db.query("INSERT INTO message_tool_refs(message_id,block_id,start,bytes,hash) VALUES (?,?,?,?,?)");
    let parts: { id: string; body: Uint8Array }[] = [];
    let bytes = 0;
    function flush() {
      if (!parts.length) return;
      const raw = Buffer.concat(parts.map(p => p.body));
      const compressed = Bun.zstdCompressSync(raw, { level: 6 });
      if (compressed.length + parts.length * 160 < raw.length) {
        if (!raw.equals(Bun.zstdDecompressSync(compressed))) throw new Error("Message tools compression mismatch");
        const block = insert.run(compressed).lastInsertRowid;
        let start = 0;
        for (const { id, body } of parts) {
          clear.run(id);
          link.run(id, block, start, body.length, digest(body));
          start += body.length;
        }
        stats.messages += parts.length;
        stats.blocks++;
        stats.rawBytes += raw.length;
        stats.compressedBytes += compressed.length;
      }
      parts = [];
      bytes = 0;
    }
    // 先读索引和长度，避免在同一游标上更新 messages 或一次取出整个会话的正文。
    const rows = db.query<{ id: string; session_id: string; size: number }, [number]>(`
      SELECT id, session_id, length(CAST(tool_calls AS BLOB)) AS size FROM messages
      WHERE rowid>? AND id IS NOT NULL AND typeof(tool_calls)='text' AND length(CAST(tool_calls AS BLOB)) > 160
      ORDER BY session_id, created_at, rowid`).all(after);
    let session: string | undefined;
    for (const row of rows) {
      if (session !== row.session_id || bytes + row.size > BLOCK_BYTES) flush();
      session = row.session_id;
      parts.push({ id: row.id, body: select.get(row.id)!.body });
      bytes += row.size;
    }
    flush();
    return stats;
  }).immediate();
}

function readBlock(db: Database, id: number) {
  const block = db.query<{ body: Uint8Array }, [number]>("SELECT body FROM message_tool_blocks WHERE id=?").get(id);
  if (!block) throw new Error(`Missing message tools block ${id}`);
  const { largest } = db.query<{ largest: number }, [number]>("SELECT MAX(bytes) AS largest FROM message_tool_refs WHERE block_id=?").get(id)!;
  return zstdDecompressSync(block.body, { maxOutputLength: Math.max(BLOCK_BYTES, largest) });
}

function snapshot(block: Buffer, ref: Ref) {
  const raw = block.subarray(ref.start, ref.start + ref.bytes);
  if (raw.length !== ref.bytes || digest(raw) !== ref.hash) throw new Error(`Invalid message tools snapshot ${ref.message_id}`);
  return raw;
}

/** 只还原查询返回的消息，同页同块只解压一次。 */
export function hydrateMessageTools<T extends { id: string; tool_calls: string | null }>(db: Database, rows: T[]): T[] {
  if (!rows.length || !hasRefs(db)) return rows;
  const lookup = db.query<Ref, [string]>("SELECT * FROM message_tool_refs WHERE message_id=?");
  const groups = new Map<number, { row: T; ref: Ref }[]>();
  for (const row of rows) {
    if (row.tool_calls !== null) continue;
    const ref = lookup.get(row.id);
    if (!ref) continue;
    const group = groups.get(ref.block_id) ?? [];
    group.push({ row, ref });
    groups.set(ref.block_id, group);
  }
  for (const [id, group] of groups) {
    const block = readBlock(db, id);
    for (const { row, ref } of group) row.tool_calls = snapshot(block, ref).toString("utf8");
  }
  return rows;
}

/** 仅回填仍有效的引用。损坏时整个事务回滚，成功后移除辅助表和触发器。 */
export function restoreMessageTools(db: Database) {
  return db.transaction(() => {
    if (!hasRefs(db)) return { restored: 0 };
    const update = db.query("UPDATE messages SET tool_calls=CAST(? AS TEXT) WHERE id=? AND tool_calls IS NULL");
    const refs = db.query<Ref, [number]>("SELECT * FROM message_tool_refs WHERE block_id=?");
    let restored = 0;
    for (const { block_id } of db.query<{ block_id: number }, []>("SELECT DISTINCT block_id FROM message_tool_refs").all()) {
      const block = readBlock(db, block_id);
      for (const ref of refs.all(block_id)) {
        if (!update.run(snapshot(block, ref), ref.message_id).changes) throw new Error(`Stale message tools reference ${ref.message_id}`);
        restored++;
      }
    }
    db.exec(`DROP TRIGGER message_tool_insert; DROP TRIGGER message_tool_delete;
      DROP TRIGGER message_tool_update; DROP TRIGGER message_tool_rename;
      DROP TABLE message_tool_refs; DROP TABLE message_tool_blocks;`);
    return { restored };
  }).immediate();
}

export function verifyMessageTools(db: Database) {
  if (!hasRefs(db)) return;
  const rows = db.query<Ref, []>(`SELECT r.* FROM message_tool_refs r ORDER BY block_id`);
  if (db.query(`SELECT 1 FROM message_tool_refs r LEFT JOIN messages m ON m.id=r.message_id
    WHERE m.id IS NULL OR m.tool_calls IS NOT NULL LIMIT 1`).get()) throw new Error("Stale message tools reference");
  let previous: number | undefined, block: Buffer | undefined;
  for (const ref of rows.iterate()) {
    if (!block || ref.block_id !== previous) block = readBlock(db, ref.block_id);
    previous = ref.block_id;
    snapshot(block, ref);
  }
}
