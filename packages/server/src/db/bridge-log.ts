import type { Database } from "bun:sqlite";
import { externalizePayloads, hydratePayloads, PAYLOAD_TABLES, payloadBatch, type PayloadTable } from "./payloads";
import { hydrateMessageTools } from "./message-tools";

// 只复制业务数据。连接设置、密钥、登录态和公网发布配置由每台机器独立管理。
export const businessTables =
  `sessions memory_message_arrivals messages turns tool_calls native_sessions otlp_projections ingest_events
  matter_archives agent_jobs agent_tool_calls session_summaries matter_skipped_sessions summary_skipped_sessions
  matter_sessions matter_workflow matter_workflow_events matter_workflow_scans memories memory_sources
  memory_operations memory_recall_stats memory_extraction_progress memory_index_snapshots
  project_boards pricing bridge_conflicts`.split(/\s+/);

export function installConflicts(db: Database) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS bridge_conflicts(id TEXT PRIMARY KEY,entity TEXT NOT NULL,record_id TEXT NOT NULL,fields TEXT NOT NULL,alternative TEXT NOT NULL,created_at TEXT NOT NULL)`
  );
  db.exec(`CREATE TRIGGER IF NOT EXISTS purge_forgotten_versions AFTER UPDATE OF status ON memories WHEN NEW.status='forgotten' BEGIN
    DELETE FROM bridge_conflicts WHERE entity='memory' AND record_id=NEW.id; END`);
}

export function keys(db: Database, table: string) {
  if (!/^[a-z_]+$/.test(table)) throw new Error("Invalid table");
  const columns = db.query<{ name: string; pk: number }, []>(`PRAGMA table_info("${table}")`).all();
  const pk = columns
    .filter((c) => c.pk)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  if (!pk.length || columns.some((c) => !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(c.name)))
    throw new Error(`Unsupported schema: ${table}`);
  return { pk, columns: columns.map((c) => c.name) };
}

/** 与业务变更同事务，记录主键而不复制正文。用增序编号覆盖迟到事件和原地修订。 */
export function installLog(db: Database, tables = businessTables) {
  if (tables.includes("bridge_conflicts")) installConflicts(db);
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS bridge_log(seq INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT NOT NULL, k TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bridge_origin(id INTEGER PRIMARY KEY CHECK(id=1),stream TEXT NOT NULL);
      INSERT OR IGNORE INTO bridge_origin VALUES(1,lower(hex(randomblob(16))))`);
    for (const table of tables) {
      const { pk, columns } = keys(db, table);
      const old = db
        .query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?")
        .get(`bridge_${table}_au`);
      if (old && !old.sql.includes(" WHEN ")) db.exec(`DROP TRIGGER bridge_${table}_au`);
      const vals = (alias: string) => `json_array(${pk.map((c) => `${alias}."${c}"`).join(",")})`;
      const record = (alias: string) => `INSERT INTO bridge_log(entity,k) VALUES('${table}',${vals(alias)});`;
      db.exec(`CREATE TRIGGER IF NOT EXISTS bridge_${table}_ai AFTER INSERT ON "${table}" BEGIN ${record("NEW")} END;
        CREATE TRIGGER IF NOT EXISTS bridge_${table}_au AFTER UPDATE ON "${table}" WHEN ${columns
        .map((c) => `OLD."${c}" IS NOT NEW."${c}"`)
        .join(" OR ")} BEGIN
          INSERT INTO bridge_log(entity,k) SELECT '${table}',${vals("OLD")} WHERE ${vals("OLD")} != ${vals("NEW")};
          ${record("NEW")} END;
        CREATE TRIGGER IF NOT EXISTS bridge_${table}_ad AFTER DELETE ON "${table}" BEGIN ${record("OLD")} END;`);
    }
  }).immediate();
}

export function removeLog(db: Database) {
  db.transaction(() => {
    for (const { name } of db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'bridge_*'")
      .all()) {
      if (/^bridge_[a-z_]+_a[iud]$/.test(name)) db.exec(`DROP TRIGGER "${name}"`);
    }
    db.exec("DROP TABLE IF EXISTS bridge_log; DROP TABLE IF EXISTS bridge_origin");
  }).immediate();
}

type Value = string | number | null;
type Row = Record<string, Value>;
type Change = { table: string; key: Value[]; row: Row | null };
export type Delta = { stream: string; from: number; to: number; head: number; changes: Change[] };

export function origin(db: Database) {
  return db
    .query<{ stream: string; head: number; floor: number }, []>(
      `SELECT stream,
    COALESCE((SELECT seq FROM sqlite_sequence WHERE name='bridge_log'),0) head,
    COALESCE((SELECT MIN(seq)-1 FROM bridge_log),(SELECT seq FROM sqlite_sequence WHERE name='bridge_log'),0) floor FROM bridge_origin`
    )
    .get()!;
}

export function checkpoint(db: Database) {
  return db
    .query<{ stream: string; cursor: number }, []>("SELECT stream,cursor FROM bridge_checkpoint WHERE id=1")
    .get()!;
}

export function initCheckpoint(db: Database, stream: string, cursor: number) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS bridge_checkpoint(id INTEGER PRIMARY KEY CHECK(id=1),stream TEXT NOT NULL,cursor INTEGER NOT NULL)`
  );
  db.query("INSERT INTO bridge_checkpoint VALUES(1,?,?)").run(stream, cursor);
}

/** 主键、当前值与水位来自同一个读快照。同一行在这一批内只传输最终版本。 */
export function readDelta(db: Database, stream: string, from: number, tables = businessTables, limit = 256): Delta {
  return db.transaction(() => {
    const state = origin(db);
    if (stream !== state.stream || !Number.isSafeInteger(from) || from < state.floor || from > state.head)
      throw new Error("需要重新建立同步基线");
    const rows = db
      .query<{ seq: number; entity: string; k: string }, [number, number]>(
        "SELECT * FROM bridge_log WHERE seq>? ORDER BY seq LIMIT ?"
      )
      .all(from, limit);
    const changes: Change[] = [];
    const seen = new Set<string>();
    const metadata = new Map<string, ReturnType<typeof keys>>();
    const dependencies = new Map<string, Array<{ table: string; from: string }>>();
    let to = from,
      bytes = 0;
    // 日志记录的是行身份。读取到更新后的外键时，其父记录可能在后面的分页里才出现。
    function add(table: string, key: Value[], required = false) {
      const identity = table + JSON.stringify(key);
      if (!tables.includes(table) || seen.has(identity)) return;
      seen.add(identity);
      if (!metadata.has(table)) metadata.set(table, keys(db, table));
      const { pk } = metadata.get(table)!;
      let row = db
        .query(`SELECT * FROM "${table}" WHERE ${pk.map((c) => `"${c}" IS ?`).join(" AND ")}`)
        .get(...key) as Row | null;
      if (!row && required) {
        seen.delete(identity);
        return;
      }
      if (row) {
        if (!dependencies.has(table))
          dependencies.set(
            table,
            db.query<{ table: string; from: string }, []>(`PRAGMA foreign_key_list("${table}")`).all()
          );
        for (const ref of dependencies.get(table)!) if (row[ref.from] != null) add(ref.table, [row[ref.from]], true);
      }
      if (row && Object.hasOwn(PAYLOAD_TABLES, table)) row = hydratePayloads(db, table as PayloadTable, row);
      if (row && table === "messages") hydrateMessageTools(db, [row as { id: string; tool_calls: string | null }]);
      changes.push({ table, key, row });
      bytes += Buffer.byteLength(JSON.stringify(row));
    }
    for (const { seq, entity: table, k } of rows) {
      to = seq;
      add(table, JSON.parse(k));
      if (bytes >= 1024 * 1024) break;
    }
    return { stream, from, to, head: state.head, changes };
  })();
}

/** 先提交不可变月库，再原子提交业务表和接收游标。重复响应不重复应用。 */
export function applyDelta(db: Database, delta: Delta, tables = businessTables) {
  return db
    .transaction(() => {
      const current = checkpoint(db);
      if (
        current.stream !== delta.stream ||
        !Number.isSafeInteger(delta.to) ||
        delta.to > delta.head ||
        delta.to < delta.from
      )
        throw new Error("同步来源或水位不匹配");
      if (current.cursor >= delta.to) return 0;
      if (current.cursor !== delta.from) throw new Error("同步游标不连续");
      db.exec("PRAGMA defer_foreign_keys=ON");
      return payloadBatch(db, () => {
        const metadata = new Map<string, ReturnType<typeof keys>>();
        const changes = [...delta.changes].sort((a, b) => {
          const rank = (c: Change) => (tables.indexOf(c.table) + 1) * (c.row ? 1 : -1);
          return rank(a) - rank(b);
        });
        for (const { table, key, row } of changes) {
          if (!tables.includes(table)) throw new Error("Unsupported bridge table");
          if (!metadata.has(table)) metadata.set(table, keys(db, table));
          const { pk, columns } = metadata.get(table)!;
          if (key.length !== pk.length || key.some((v) => v == null)) throw new Error("Missing primary key");
          if (!row) {
            db.query(`DELETE FROM "${table}" WHERE ${pk.map((c) => `"${c}"=?`).join(" AND ")}`).run(...key);
            continue;
          }
          if (
            columns.length !== Object.keys(row).length ||
            columns.some((c) => !Object.hasOwn(row, c)) ||
            pk.some((c, i) => row[c] !== key[i])
          )
            throw new Error(`Incompatible schema: ${table}`);
          const updates = columns.filter((c) => !pk.includes(c)).map((c) => `"${c}"=excluded."${c}"`);
          // 已归档的事件可能只发生了 OTLP 关联修订。保留其不可变正文和原有块指针。
          if (
            table === "ingest_events" &&
            row.event_hash &&
            db.query("SELECT 1 FROM ingest_events WHERE id=? AND event_hash=?").get(row.id, row.event_hash)
          ) {
            db.query("UPDATE ingest_events SET trace_id=?,span_id=?,linked_session=?,native_turn_id=? WHERE id=?").run(
              row.trace_id,
              row.span_id,
              row.linked_session,
              row.native_turn_id,
              row.id
            );
            continue;
          }
          db.query(
            `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`)}) VALUES(${columns.map(() => "?")})
          ON CONFLICT(${pk.map((c) => `"${c}"`)}) DO ${updates.length ? "UPDATE SET " + updates.join(",") : "NOTHING"}`
          ).run(...columns.map((c) => row[c]));
          if (Object.hasOwn(PAYLOAD_TABLES, table)) externalizePayloads(db, table as PayloadTable, row.id!);
        }
        db.query("UPDATE bridge_checkpoint SET cursor=? WHERE id=1").run(delta.to);
        return changes.length;
      });
    })
    .immediate();
}
