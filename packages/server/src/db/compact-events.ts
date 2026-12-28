import type { Database } from "bun:sqlite";
import { digest } from "./payloads";

export interface CompactEventIndexResult {
  compacted: boolean;
  skipped: boolean;
  rows: number;
  hashed: number;
  deduplicated: number;
}

type ColumnInfo = {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};

type IndexInfo = {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
  columns: string[];
};

type PayloadRefRow = {
  month: string;
  hash: string;
  bytes: number;
};

const BATCH_SIZE = 1000;
const TEMP_TABLE = "ingest_events__compact_tmp";
const HASH_RE = /^[a-f0-9]{64}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const STANDARD_INDEXES: ReadonlyArray<{ name: string; sql: string }> = [
  { name: "idx_ingest_event_hash", sql: "CREATE UNIQUE INDEX IF NOT EXISTS idx_ingest_event_hash ON ingest_events(source, event_key, event_hash)" },
  { name: "idx_ingest_events_session", sql: "CREATE INDEX IF NOT EXISTS idx_ingest_events_session ON ingest_events(source, session_id)" },
  { name: "idx_ingest_events_link", sql: "CREATE INDEX IF NOT EXISTS idx_ingest_events_link ON ingest_events(linked_session)" },
  { name: "idx_ingest_events_trace", sql: "CREATE INDEX IF NOT EXISTS idx_ingest_events_trace ON ingest_events(trace_id, span_id)" },
];

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function listIndexes(db: Database): IndexInfo[] {
  const rows = db.query('PRAGMA index_list("ingest_events")').all() as Array<Omit<IndexInfo, "columns">>;
  return rows.map((row) => {
    const cols = db.query(`PRAGMA index_info(${quoteIdent(row.name)})`).all() as Array<{ seqno: number; name: string | null }>;
    cols.sort((a, b) => a.seqno - b.seqno);
    return { ...row, columns: cols.map((c) => c.name ?? "") };
  });
}

function isValidEventHashIndex(index: IndexInfo | undefined): boolean {
  return !!index
    && index.unique === 1
    && index.partial === 0
    && index.columns.length === 3
    && index.columns[0] === "source"
    && index.columns[1] === "event_key"
    && index.columns[2] === "event_hash";
}

function columnDefinition(column: ColumnInfo): string {
  if (column.name === "event_hash") return '"event_hash" TEXT';
  if (column.pk === 1 && column.type.toUpperCase() === "INTEGER") return `${quoteIdent(column.name)} INTEGER PRIMARY KEY`;
  const parts = [quoteIdent(column.name)];
  if (column.type) parts.push(column.type);
  if (column.notnull) parts.push("NOT NULL");
  if (column.dflt_value !== null) parts.push(`DEFAULT ${column.dflt_value}`);
  return parts.join(" ");
}

function resolveEventHash(row: Record<string, any>, ref: PayloadRefRow | null): { hash: string; hashed: boolean } {
  const rawHash = row.event_hash;
  const emptyHash = rawHash == null || rawHash === "";
  if (ref) {
    if (!HASH_RE.test(ref.hash) || !MONTH_RE.test(ref.month) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) {
      throw new Error(`Invalid payload reference for ingest_events/${row.id}`);
    }
    if (!emptyHash && rawHash !== ref.hash) {
      throw new Error(`Mismatched event_hash for externalized ingest_events/${row.id}`);
    }
    try {
      const parsed = JSON.parse(String(row.event_json));
      if (typeof parsed?._runmark_payload_hash === "string" && parsed._runmark_payload_hash !== ref.hash) {
        throw new Error(`Mismatched payload placeholder hash for ingest_events/${row.id}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Mismatched payload placeholder hash")) throw error;
    }
    return { hash: ref.hash, hashed: emptyHash };
  }
  if (!emptyHash && typeof rawHash === "string" && HASH_RE.test(rawHash)) {
    return { hash: rawHash, hashed: false };
  }
  const jsonText = String(row.event_json);
  if (jsonText.includes('"_runmark_payload_hash"') || jsonText.includes('"_runmark_event_block"')) {
    try {
      const parsed = JSON.parse(jsonText);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed._runmark_payload_hash === "string") {
          throw new Error(`Missing payload reference for placeholder ingest_events/${row.id}`);
        }
        if (parsed._runmark_event_block !== undefined) {
          throw new Error(`Missing event_hash for compacted event block ingest_events/${row.id}`);
        }
      }
    } catch (error) {
      if (error instanceof Error && (error.message.startsWith("Missing payload reference") || error.message.startsWith("Missing event_hash"))) {
        throw error;
      }
    }
  }
  return { hash: digest(jsonText), hashed: true };
}

/**
 * 显式离线迁移：消除 ingest_events 上的整 JSON 唯一索引，统一由 (source, event_key, event_hash) 唯一索引去重。
 * 全程在单次 IMMEDIATE 事务中完成，保留原 id、外置 payload_refs 引用、provenance 关联与触发器。
 */
export function compactEventIndex(db: Database): CompactEventIndexResult {
  return db.transaction((): CompactEventIndexResult => {
    const table = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ingest_events'").get() as { sql: string } | null;
    if (!table) throw new Error("Table ingest_events does not exist");

    const columns = db.query('PRAGMA table_info("ingest_events")').all() as ColumnInfo[];
    const hasEventHashCol = columns.some((c) => c.name === "event_hash");
    const hasPayloadRefs = !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payload_refs' LIMIT 1").get();
    const indexes = listIndexes(db);
    const jsonIndexes = indexes.filter((idx) => idx.columns.includes("event_json"));
    const needsRebuild = jsonIndexes.some((idx) => idx.origin !== "c");
    const explicitJsonIndexes = jsonIndexes.filter((idx) => idx.origin === "c");
    const hashIndex = indexes.find((idx) => idx.name === "idx_ingest_event_hash");
    const validHashIndex = isValidEventHashIndex(hashIndex);

    const refStmt = hasPayloadRefs
      ? db.query("SELECT month, hash, bytes FROM payload_refs WHERE table_name = 'ingest_events' AND row_id = ? AND field = 'event_json'")
      : null;
    const deleteRefStmt = hasPayloadRefs
      ? db.query("DELETE FROM payload_refs WHERE table_name = 'ingest_events' AND row_id = ?")
      : null;

    if (needsRebuild) {
      const explicitIndexes = db.query(`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'ingest_events' AND sql IS NOT NULL
        ORDER BY rowid
      `).all() as Array<{ name: string; sql: string }>;
      const jsonIndexNames = new Set(jsonIndexes.map((idx) => idx.name));
      const preservedIndexSqls = explicitIndexes
        .filter((idx) => idx.name !== "idx_ingest_event_hash" && !jsonIndexNames.has(idx.name))
        .map((idx) => idx.sql);

      const triggers = db.query(`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'trigger' AND tbl_name = 'ingest_events' AND sql IS NOT NULL
        ORDER BY rowid
      `).all() as Array<{ name: string; sql: string }>;

      const targetColumns = hasEventHashCol
        ? columns
        : [...columns, { cid: columns.length, name: "event_hash", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 }];
      const targetNames = targetColumns.map((c) => c.name);
      const selectNames = columns.map((c) => quoteIdent(c.name)).join(", ");
      const insertColsSql = targetNames.map(quoteIdent).join(", ");
      const insertPlaceholders = targetNames.map(() => "?").join(", ");

      db.exec('DROP INDEX IF EXISTS "idx_ingest_event_hash"');
      db.exec(`CREATE TABLE ${quoteIdent(TEMP_TABLE)} (${targetColumns.map(columnDefinition).join(", ")})`);
      db.exec(`CREATE UNIQUE INDEX "idx_ingest_event_hash" ON ${quoteIdent(TEMP_TABLE)}(source, event_key, event_hash)`);

      const firstBatchStmt = db.query(`SELECT ${selectNames} FROM ingest_events ORDER BY id LIMIT ?`);
      const nextBatchStmt = db.query(`SELECT ${selectNames} FROM ingest_events WHERE id > ? ORDER BY id LIMIT ?`);
      const insertStmt = db.query(`INSERT INTO ${quoteIdent(TEMP_TABLE)} (${insertColsSql}) VALUES (${insertPlaceholders}) ON CONFLICT DO NOTHING`);
      const selectKeptStmt = db.query(`SELECT id FROM ${quoteIdent(TEMP_TABLE)} WHERE source = ? AND event_key = ? AND event_hash = ? LIMIT 1`);
      const mergeProvenanceStmt = db.query(`
        UPDATE ${quoteIdent(TEMP_TABLE)}
        SET trace_id = COALESCE(trace_id, ?),
            span_id = COALESCE(span_id, ?),
            linked_session = COALESCE(linked_session, ?),
            native_turn_id = COALESCE(native_turn_id, ?)
        WHERE id = ?
      `);

      let rows = 0;
      let hashedCount = 0;
      let deduplicated = 0;
      let hasCursor = false;
      let cursor = 0;

      while (true) {
        const batch = (hasCursor
          ? nextBatchStmt.all(cursor, BATCH_SIZE)
          : firstBatchStmt.all(BATCH_SIZE)) as Array<Record<string, any>>;
        if (!batch.length) break;

        for (const row of batch) {
          const ref = refStmt ? (refStmt.get(String(row.id)) as PayloadRefRow | null) : null;
          const resolved = resolveEventHash(row, ref);
          const values = targetNames.map((name) => (name === "event_hash" ? resolved.hash : row[name]));
          const inserted = insertStmt.run(...values);
          if (inserted.changes > 0) {
            rows++;
            if (resolved.hashed) hashedCount++;
          } else {
            deduplicated++;
            const kept = selectKeptStmt.get(row.source, row.event_key, resolved.hash) as { id: number } | null;
            if (kept) {
              mergeProvenanceStmt.run(
                row.trace_id ?? null,
                row.span_id ?? null,
                row.linked_session ?? null,
                row.native_turn_id ?? null,
                kept.id,
              );
            }
            if (ref && deleteRefStmt) deleteRefStmt.run(String(row.id));
          }
        }

        cursor = Number(batch[batch.length - 1].id);
        hasCursor = true;
      }

      db.exec('DROP TABLE "ingest_events"');
      db.exec(`ALTER TABLE ${quoteIdent(TEMP_TABLE)} RENAME TO "ingest_events"`);

      for (const sql of preservedIndexSqls) db.exec(sql);
      for (const index of STANDARD_INDEXES) db.exec(index.sql);
      for (const trigger of triggers) db.exec(trigger.sql);

      return { compacted: true, skipped: false, rows, hashed: hashedCount, deduplicated };
    }

    const existingNames = new Set(indexes.map((idx) => idx.name));
    const missingStandard = STANDARD_INDEXES.some((idx) => !existingNames.has(idx.name));
    const hasMissingHash = hasEventHashCol
      ? !!db.query("SELECT 1 FROM ingest_events WHERE event_hash IS NULL OR event_hash = '' LIMIT 1").get()
      : !!db.query("SELECT 1 FROM ingest_events LIMIT 1").get();

    if (!explicitJsonIndexes.length && hasEventHashCol && validHashIndex && !missingStandard && !hasMissingHash) {
      const total = (db.query("SELECT COUNT(*) AS count FROM ingest_events").get() as { count: number }).count;
      return { compacted: false, skipped: true, rows: total, hashed: 0, deduplicated: 0 };
    }

    for (const idx of explicitJsonIndexes) db.exec(`DROP INDEX IF EXISTS ${quoteIdent(idx.name)}`);
    if (!hasEventHashCol) db.exec('ALTER TABLE ingest_events ADD COLUMN "event_hash" TEXT');
    if (hashIndex && !validHashIndex) db.exec('DROP INDEX IF EXISTS "idx_ingest_event_hash"');

    let hashedCount = 0;
    let deduplicated = 0;

    const missingBatchStmt = db.query(`
      SELECT id, source, event_key, trace_id, span_id, linked_session, native_turn_id, event_json, event_hash
      FROM ingest_events
      WHERE event_hash IS NULL OR event_hash = ''
      ORDER BY id
      LIMIT ?
    `);
    const findExistingStmt = db.query(`
      SELECT id FROM ingest_events
      WHERE source = ? AND event_key = ? AND event_hash = ? AND id != ?
      ORDER BY id
      LIMIT 1
    `);
    const mergeProvenanceStmt = db.query(`
      UPDATE ingest_events
      SET trace_id = COALESCE(trace_id, ?),
          span_id = COALESCE(span_id, ?),
          linked_session = COALESCE(linked_session, ?),
          native_turn_id = COALESCE(native_turn_id, ?)
      WHERE id = ?
    `);
    const updateHashStmt = db.query("UPDATE ingest_events SET event_hash = ? WHERE id = ?");
    const deleteRowStmt = db.query("DELETE FROM ingest_events WHERE id = ?");

    while (true) {
      const batch = missingBatchStmt.all(BATCH_SIZE) as Array<Record<string, any>>;
      if (!batch.length) break;
      for (const row of batch) {
        const ref = refStmt ? (refStmt.get(String(row.id)) as PayloadRefRow | null) : null;
        const resolved = resolveEventHash(row, ref);
        const existing = findExistingStmt.get(row.source, row.event_key, resolved.hash, row.id) as { id: number } | null;
        if (existing) {
          mergeProvenanceStmt.run(
            row.trace_id ?? null,
            row.span_id ?? null,
            row.linked_session ?? null,
            row.native_turn_id ?? null,
            existing.id,
          );
          deleteRowStmt.run(row.id);
          if (ref && deleteRefStmt) deleteRefStmt.run(String(row.id));
          deduplicated++;
        } else {
          updateHashStmt.run(resolved.hash, row.id);
          hashedCount++;
        }
      }
    }

    for (const index of STANDARD_INDEXES) db.exec(index.sql);

    const total = (db.query("SELECT COUNT(*) AS count FROM ingest_events").get() as { count: number }).count;
    return { compacted: true, skipped: false, rows: total, hashed: hashedCount, deduplicated };
  }).immediate();
}
