import type { Database } from "bun:sqlite";
import { deflateRawSync, inflateRawSync, zstdDecompressSync } from "node:zlib";
import { createHash } from "node:crypto";

const BLOCK_SIZE = 1024 * 1024;
type Key = { hash: string; bytes: number; month: string };
type Entry = { hash: string; raw: Buffer };

/** 缓存只在同一次读取内使用，避免跨快照复用或掩盖后续文件损坏。 */
export function shardReader(db: Database) {
  const cache = new Map<number, Buffer>();
  const find = db.query<{ bytes: number; codec: string; body: Uint8Array }, [string]>(
    "SELECT bytes,codec,body FROM payloads WHERE hash=?");
  return (key: Key): Buffer => {
    const row = find.get(key.hash);
    const invalid = () => new Error(`Missing or invalid payload: ${key.month}/${key.hash}`);
    if (!row || row.bytes !== key.bytes || !Number.isSafeInteger(key.bytes) || key.bytes < 0) throw invalid();
    let raw: Buffer;
    if (row.codec === "deflate") {
      raw = inflateRawSync(row.body, { maxOutputLength: Math.max(1, row.bytes) });
    } else {
      const pointer = /^z1:(\d+):(\d+)$/.exec(row.codec);
      if (!pointer) throw invalid();
      const id = Number(pointer[1]), offset = Number(pointer[2]);
      let block = cache.get(id);
      if (!block) {
        const record = db.query("SELECT bytes,body FROM payload_blocks WHERE id=?").get(id) as { bytes: number; body: Uint8Array } | null;
        if (!record || record.bytes < 1 || record.bytes > Math.max(BLOCK_SIZE, row.bytes)) throw invalid();
        block = zstdDecompressSync(record.body, { maxOutputLength: record.bytes });
        if (block.length !== record.bytes) throw invalid();
        if (block.length <= BLOCK_SIZE) {
          if (cache.size >= 8) cache.delete(cache.keys().next().value!);
          cache.set(id, block);
        }
      }
      raw = block.subarray(offset, offset + row.bytes);
    }
    if (raw.length !== row.bytes || createHash("sha256").update(raw).digest("hex") !== key.hash) {
      throw new Error(`Payload checksum mismatch: ${key.month}/${key.hash}`);
    }
    return raw;
  };
}

export function initializeShard(db: Database, packed: boolean) {
  db.exec(`CREATE TABLE IF NOT EXISTS payloads (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, codec TEXT NOT NULL, body BLOB NOT NULL)`);
  if (packed) db.exec("CREATE TABLE IF NOT EXISTS payload_blocks (id INTEGER PRIMARY KEY, bytes INTEGER NOT NULL, body BLOB NOT NULL)");
}

/** 按写入顺序校验每份内容一次，避免按 hash 随机访问时反复解压同一块。 */
export function verifyShard(db: Database, refs: Key[]) {
  const expected = new Map<string, Key>();
  for (const ref of refs) {
    const old = expected.get(ref.hash);
    if (old && old.bytes !== ref.bytes) throw new Error(`Inconsistent payload length: ${ref.hash}`);
    expected.set(ref.hash, ref);
  }
  const read = shardReader(db);
  for (const { hash } of db.query<{ hash: string }, []>("SELECT hash FROM payloads ORDER BY rowid").iterate()) {
    const ref = expected.get(hash);
    if (!ref) continue;
    read(ref);
    expected.delete(hash);
  }
  if (expected.size) throw new Error(`Missing or invalid payload: ${expected.keys().next().value}`);
}

/** 调用者持有月库事务。原有 hash 不随分块或回退发生变化。 */
export function writeEntries(db: Database, entries: Iterable<Entry>, packed: boolean) {
  const insert = db.query("INSERT INTO payloads(hash,bytes,codec,body) VALUES (?,?,?,?)");
  let group: Entry[] = [], bytes = 0;
  const flush = () => {
    if (!group.length) return;
    const body = Bun.zstdCompressSync(Buffer.concat(group.map(e => e.raw), bytes), { level: 6 });
    const id = db.query("INSERT INTO payload_blocks(bytes,body) VALUES (?,?)").run(bytes, body).lastInsertRowid;
    let offset = 0;
    for (const { hash, raw } of group) {
      insert.run(hash, raw.length, `z1:${id}:${offset}`, Buffer.alloc(0));
      offset += raw.length;
    }
    group = [];
    bytes = 0;
  };
  for (const entry of entries) {
    if (!packed || !entry.raw.length) {
      insert.run(entry.hash, entry.raw.length, "deflate", deflateRawSync(entry.raw));
      continue;
    }
    if (bytes + entry.raw.length > BLOCK_SIZE) flush();
    group.push(entry);
    bytes += entry.raw.length;
  }
  flush();
}

/** 从独立快照按原写入顺序重排，包含尚无引用的正文，保留回退所需全部字节。 */
export function transcodeShard(source: Database, target: Database, month: string, packed: boolean) {
  const read = shardReader(source);
  const rows = source.query<{ hash: string; bytes: number }, []>("SELECT hash,bytes FROM payloads ORDER BY rowid");
  function* entries() {
    for (const row of rows.iterate()) yield { hash: row.hash, raw: read({ month, ...row }) };
  }
  target.transaction(() => {
    initializeShard(target, packed);
    writeEntries(target, entries(), packed);
  })();
  const verify = shardReader(target);
  for (const row of rows.iterate()) verify({ month, ...row });
}
