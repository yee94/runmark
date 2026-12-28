import type { Database } from "bun:sqlite";

// 每约 32 KiB 正文用 4 KiB 位图。按哈希值转置，一次只需读取查询词对应的几列。
const BINS = 32768;
const BLOCK_BYTES = 32768;
const GROUP = 2048;
const WINDOW = 8192;
const PREFIX = 64;

/** ASCII 大小写折叠与默认 LIKE 一致。非 ASCII 相邻字符额外记录二元组。 */
function grams(text: string, emit: (bin: number) => void) {
  let a = 0, b = 0;
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 65 && c <= 90) c += 32;
    // SQLite 的 UTF-8 LIKE 将 U+FFFE 和 U+FFFF 解码为替换字符。
    if (c >= 0xfffe) c = 0xfffd;
    if (i >= 2) emit(Math.imul((a * 65599 + b) * 65599 + c, 0x9e3779b1) >>> 17);
    if (b >= 128 && c >= 128) emit(Math.imul(b * 65599 + c, 0x9e3779b1) >>> 17);
    a = b;
    b = c;
  }
}

export function dropMessageSearch(db: Database) {
  db.transaction(() => {
    for (const source of ["messages", "sessions"]) {
      db.exec(`DROP TRIGGER IF EXISTS message_search_${source}_insert;
        DROP TRIGGER IF EXISTS message_search_${source}_update;
        DROP TRIGGER IF EXISTS message_search_${source}_delete;
        DROP TABLE IF EXISTS message_search_${source}_dirty`);
    }
    db.exec("DROP TABLE IF EXISTS message_search_blocks; DROP TABLE IF EXISTS message_search_bits");
  })();
}

/** 显式离线重建。只追加变动行号，查询时用当前行复核，删除和父会话变更即时生效。 */
export function buildMessageSearch(db: Database) {
  return db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS message_search_blocks(id INTEGER PRIMARY KEY, source TEXT, lo INTEGER, hi INTEGER);
      CREATE TABLE IF NOT EXISTS message_search_bits(bin INTEGER, batch INTEGER, bits BLOB, PRIMARY KEY(bin,batch)) WITHOUT ROWID;
      DELETE FROM message_search_blocks;
      DELETE FROM message_search_bits;`);
    const saveBlock = db.query("INSERT INTO message_search_blocks VALUES (?,?,?,?)");
    const saveBits = db.query("INSERT INTO message_search_bits VALUES (?,?,?)");
    const columns = new Uint8Array(BINS * GROUP / 8);
    let blocks = 0;
    function flush(count: number) {
      const length = Math.ceil(count / 8);
      for (let bin = 0; bin < BINS; bin++) {
        const start = bin * GROUP / 8;
        const bits = columns.subarray(start, start + length);
        if (bits.some(Boolean)) saveBits.run(bin, blocks - count, bits);
      }
      columns.fill(0);
    }
    for (const source of ["messages", "sessions"]) {
      const body = source === "messages" ? "content" : "title, AISummary AS summary";
      const dirty = `message_search_${source}_dirty`;
      const markDirty = `INSERT INTO ${dirty} SELECT NEW.rowid WHERE NOT EXISTS (SELECT 1 FROM ${dirty} WHERE id=NEW.rowid);`;
      db.exec(`CREATE TABLE IF NOT EXISTS ${dirty}(id INTEGER PRIMARY KEY);
        DELETE FROM ${dirty};
        CREATE TRIGGER IF NOT EXISTS message_search_${source}_insert AFTER INSERT ON ${source} BEGIN
          ${markDirty} END;
        CREATE TRIGGER IF NOT EXISTS message_search_${source}_update AFTER UPDATE ON ${source}
          WHEN OLD.rowid != NEW.rowid OR ${source === "messages" ? "OLD.content IS NOT NEW.content" : "OLD.title IS NOT NEW.title OR OLD.AISummary IS NOT NEW.AISummary"}
          BEGIN ${markDirty} END;
        CREATE TRIGGER IF NOT EXISTS message_search_${source}_delete AFTER DELETE ON ${source} BEGIN
          DELETE FROM ${dirty} WHERE id=OLD.rowid; END;`);
      let lo = 0, hi = 0, size = 0;
      function finishBlock() {
        saveBlock.run(++blocks, source, lo, hi);
        if (blocks % GROUP === 0) flush(GROUP);
        size = 0;
      }
      const mark = (bin: number) => { columns[bin * GROUP / 8 + ((blocks % GROUP) >> 3)] |= 1 << (blocks & 7); };
      const rows = db.query<{ rid: number; content?: string; title?: string; summary?: string }, []>(
        `SELECT rowid AS rid, ${body} FROM ${source} ORDER BY rowid`);
      for (const row of rows.iterate()) {
        if (!Number.isSafeInteger(row.rid)) throw new Error("Unsafe search rowid");
        const texts = [row.content, row.title, row.summary];
        // 单条超长正文会填满位图，让几乎所有查询都读取它。相邻窗口重叠足够容纳整个检索前缀。
        if (texts.some(text => text && text.length > WINDOW && Buffer.byteLength(text) > BLOCK_BYTES)) {
          if (size) finishBlock();
          lo = hi = row.rid;
          for (const text of texts) {
            if (!text) continue;
            if (typeof text !== "string") throw new Error("Expected text for message search");
            for (let offset = 0; offset < text.length; offset += WINDOW - PREFIX + 1) {
              grams(text.slice(offset, offset + WINDOW), mark);
              finishBlock();
              if (offset + WINDOW >= text.length) break;
            }
          }
          continue;
        }
        if (!size) lo = row.rid;
        hi = row.rid;
        size++;
        for (const text of texts) {
          if (!text) continue;
          if (typeof text !== "string") throw new Error("Expected text for message search");
          size += Buffer.byteLength(text);
          grams(text, mark);
        }
        if (size >= BLOCK_BYTES) finishBlock();
      }
      if (size) finishBlock();
    }
    if (blocks % GROUP) flush(blocks % GROUP);
    return { blocks };
  })();
}

/** 必须与最终 LIKE 在同一读事务中执行，避免重建期间混用两个版本的块号。 */
function messageSearchCandidates(db: Database, q: string): number[] | undefined {
  if (q.includes("\0") || q.length > 4096 || !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_search_bits'").get()) return;
  const bins = new Set<number>();
  grams(q.slice(0, PREFIX), bin => bins.add(bin));
  if (!bins.size) return;
  const { count } = db.query<{ count: number }, []>("SELECT COALESCE(MAX(id),0) AS count FROM message_search_blocks").get()!;
  const result: number[] = [];
  let hits = new Uint8Array(Math.ceil(count / 8)).fill(255);
  const slices = db.query<{ batch: number; bits: Uint8Array }, [number]>("SELECT batch,bits FROM message_search_bits WHERE bin=?");
  // 长查询均匀采样，避免只用重复的公共前缀。
  const keys = [...bins];
  const samples = Math.min(keys.length, 24);
  for (let k = 0; k < samples; k++) {
    const bin = keys[Math.floor(k * (keys.length - 1) / Math.max(1, samples - 1))];
    const next = new Uint8Array(hits.length);
    for (const { batch, bits } of slices.iterate(bin)) {
      for (let i = 0; i < bits.length; i++) next[batch / 8 + i] = hits[batch / 8 + i] & bits[i];
    }
    hits = next;
    if (!hits.some(Boolean)) break;
  }
  for (let i = 0; i < count; i++) {
    if (hits[i >> 3] & (1 << (i & 7))) result.push(i + 1);
  }
  if (count > 32 && result.length > count / 2) return;
  return result;
}

function searchRows(source: "messages" | "sessions", projection: string, predicate: string) {
  return `SELECT ${projection} FROM json_each($blocks) hit CROSS JOIN message_search_blocks b CROSS JOIN ${source} r
    WHERE b.id=hit.value AND b.source='${source}' AND r.rowid BETWEEN b.lo AND b.hi AND (${predicate})
    UNION ALL SELECT ${projection} FROM message_search_${source}_dirty d CROSS JOIN ${source} r
    WHERE r.rowid=d.id AND (${predicate})`;
}

export function searchSessions<T>(db: Database, q: string, query: string, order: string, params: Record<string, string | number>) {
  return db.transaction(() => {
    const blocks = messageSearchCandidates(db, q);
    const metadata = `COALESCE(title, '') LIKE $q ESCAPE '\\' OR COALESCE(AISummary, '') LIKE $q ESCAPE '\\'`;
    const content = `content LIKE $q ESCAPE '\\'`;
    const messages = blocks ? searchRows("messages", "r.session_id", content) : `SELECT session_id FROM messages WHERE ${content}`;
    const parents = `SELECT CASE WHEN TRIM(s2.parent_session_id) != '' THEN s2.parent_session_id ELSE s2.id END
      FROM (${messages}) m JOIN sessions s2 ON s2.id=m.session_id`;
    // 先把命中的父会话 ID 映射成整数行号，外层只需判断整数集合。
    const filter = blocks ? `rowid IN (${searchRows("sessions", "r.rowid", metadata)} UNION ALL
      SELECT rowid FROM sessions WHERE id IN (${parents}))`
      : `(${metadata} OR id IN (${parents}))`;
    return db.query(`${query} AND ${filter} ${order}`).all(blocks ? { ...params, $blocks: JSON.stringify(blocks) } : params) as T[];
  })();
}
