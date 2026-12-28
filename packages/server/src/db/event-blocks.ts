import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";

type Block = { id: number; body: Uint8Array; bytes: number; checksum: string };
type Item = [number, string];
const checksum = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const hasBlocks = (db: Database) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_blocks'").get();

function projection(text: string, block: number, index: number) {
  const { type, provider, role, message_id, otlp } = JSON.parse(text);
  return JSON.stringify({ type, provider, role, message_id: role === "user" ? message_id : undefined,
    otlp: otlp ? { magpieOpenCode: otlp.magpieOpenCode } : undefined, _runmark_event_block: block, _i: index });
}

function decode(row: Block): Item[] {
  if (row.bytes > 16 * 1024 * 1024 || row.bytes <= 0) throw new Error("Invalid event block length");
  const raw = zstdDecompressSync(row.body, { maxOutputLength: row.bytes });
  if (raw.length !== row.bytes || checksum(raw) !== row.checksum) throw new Error(`Corrupt event block ${row.id}`);
  return JSON.parse(raw.toString());
}

/** 保留来源关联查询使用的字段。session 快照和已经分月的原文沿用旧路径。 */
export function compactEventBodies(db: Database, after = 0) {
  db.exec("CREATE TABLE IF NOT EXISTS event_blocks(id INTEGER PRIMARY KEY,body BLOB NOT NULL,bytes INTEGER NOT NULL,checksum TEXT NOT NULL)");
  const page = db.query<{ id: number; event_json: string }, [number]>(`SELECT id,event_json FROM ingest_events
    WHERE id>? AND event_hash IS NOT NULL AND length(CAST(event_json AS BLOB)) BETWEEN 200 AND 4095
    AND NOT EXISTS (SELECT 1 FROM payload_refs WHERE table_name='ingest_events' AND row_id=CAST(ingest_events.id AS TEXT) AND field='event_json')
    ORDER BY id LIMIT 512`);
  const save = db.query("INSERT INTO event_blocks(body,bytes,checksum) VALUES (?,?,?)");
  const update = db.query("UPDATE ingest_events SET event_json=? WHERE id=?");
  let count = 0;
  while (true) {
    const rows = page.all(after);
    if (!rows.length) return count;
    after = rows.at(-1)!.id;
    const entries: Item[] = [];
    for (const { id, event_json } of rows) {
      const event = JSON.parse(event_json);
      if (!["tool.result", "turn.completed", "turn.error", "message"].includes(event.type) || event._runmark_event_block !== undefined) continue;
      entries.push([id, event_json]);
    }
    if (!entries.length) continue;
    const raw = Buffer.from(JSON.stringify(entries));
    const body = Bun.zstdCompressSync(raw, { level: 6 });
    db.transaction(() => {
      const block = Number(save.run(body, raw.length, checksum(raw)).lastInsertRowid);
      entries.forEach(([id, text], index) => update.run(projection(text, block, index), id));
    })();
    count += entries.length;
  }
}

export function eventBody(db: Database, id: number, json: string) {
  if (!json.includes('"_runmark_event_block"') || !hasBlocks(db)) return json;
  const { _runmark_event_block: block, _i: index } = JSON.parse(json);
  if (!Number.isSafeInteger(block) || !Number.isSafeInteger(index)) return json;
  const row = db.query<Block, [number]>("SELECT * FROM event_blocks WHERE id=?").get(block);
  const entry = row && decode(row)[index];
  if (!entry || entry[0] !== id) throw new Error(`Missing event ${id}`);
  return entry[1];
}

export function verifyEventBodies(db: Database, restore = false) {
  if (!hasBlocks(db)) return;
  const ids = db.query<{id: number}, []>("SELECT id FROM event_blocks ORDER BY id").all();
  const read = db.query<Block, [number]>("SELECT * FROM event_blocks WHERE id=?");
  const current = db.query<{event_json: string; event_hash: string}, [number]>("SELECT event_json,event_hash FROM ingest_events WHERE id=?");
  const update = restore ? db.query("UPDATE ingest_events SET event_json=? WHERE id=?") : null;
  let count = 0;
  for (const { id } of ids) {
    const items = decode(read.get(id)!);
    for (const [i, [key, text]] of items.entries()) {
      const value = current.get(key);
      if (!value) continue;
      if (projection(text, id, i) !== value.event_json) {
        // 删除后复用同一行号时，旧块的记录已经失效。
        if (checksum(Buffer.from(text)) !== value.event_hash) continue;
        throw new Error(`Invalid archived event projection: ${key}`);
      }
      if (checksum(Buffer.from(text)) !== value.event_hash) throw new Error(`Invalid archived event hash: ${key}`);
      update?.run(text, key);
      count++;
    }
  }
  const pending = db.query<{n: number}, []>(`SELECT COUNT(*) n FROM ingest_events WHERE json_extract(event_json,'$._runmark_event_block') IS NOT NULL`).get()!.n;
  if (pending !== (restore ? 0 : count)) throw new Error("Invalid event block references");
  if (restore) db.exec("DROP TABLE event_blocks");
}
