import { Database } from "bun:sqlite";
import { applyDelta, checkpoint, initCheckpoint, keys, origin, readDelta } from "../packages/server/src/db/bridge-log";
import { foreignKeySummary, packedStorage } from "../packages/server/src/db/payloads";

// 仅用于同机切换。源库必须在快照之前开始记录所有表，目标是尚未对外提供服务的 pack 结果。
const [src, dest, mode] = process.argv.slice(2);
if (!src || !dest || src === dest || !["catchup", "final"].includes(mode))
  throw Error("bridge-catchup.ts SOURCE PACKED catchup|final");
const source = new Database(src, { readonly: true }),
  target = new Database(dest, { readwrite: true });
try {
  if (!packedStorage(target) || packedStorage(source)) throw Error("Unexpected storage format");
  const { stream, floor } = origin(source);
  if (floor !== 0) throw Error("Change log incomplete");
  const tables = source
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'bridge_*' AND name NOT IN ('payload_refs','payload_storage')`
    )
    .all()
    .map((r) => r.name);
  for (const table of tables) {
    if (!source.query("SELECT 1 FROM sqlite_master WHERE name=?").get(`bridge_${table}_ai`))
      throw Error("Missing change tracker: " + table);
    if (JSON.stringify(keys(source, table)) !== JSON.stringify(keys(target, table)))
      throw Error("Unexpected schema: " + table);
  }
  if (!target.query("SELECT 1 FROM sqlite_master WHERE name='bridge_checkpoint'").get())
    initCheckpoint(target, stream, 0);
  // 在切换副本中按源库最终状态对齐所有外键，避免 SQL 级联覆盖同批更新。
  target.exec("PRAGMA foreign_keys=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=10000");
  const start = checkpoint(target).cursor;
  let count = 0;
  for (;;) {
    const packet = readDelta(source, stream, checkpoint(target).cursor, tables, 2048);
    count += applyDelta(target, packet, tables);
    if (packet.to === packet.head) break;
  }
  console.log({ start, cursor: checkpoint(target).cursor, rows: count });
  if (mode === "final") {
    const sql = `SELECT count(*) AS count FROM `;
    for (const table of tables) {
      const query = sql + `"${table}"`;
      if (JSON.stringify(source.query(query).get()) !== JSON.stringify(target.query(query).get()))
        throw Error("Count mismatch: " + table);
    }
    const sum = "SELECT sum(input_tokens),sum(output_tokens),sum(total_tokens),sum(cost_usd) FROM turns NOT INDEXED";
    if (JSON.stringify(source.query(sum).get()) !== JSON.stringify(target.query(sum).get()))
      throw Error("Usage mismatch");
    if (origin(source).head !== checkpoint(target).cursor) throw Error("Source changed during cutover");
    target.exec("DROP TABLE bridge_checkpoint; PRAGMA wal_checkpoint(TRUNCATE)");
    console.log("Verified tables", tables.length);
  } else {
    if (JSON.stringify(foreignKeySummary(source)) !== JSON.stringify(foreignKeySummary(target)))
      throw Error("Foreign key baseline changed");
  }
} finally {
  target.close();
  source.close();
}
