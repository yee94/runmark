import type { Database } from "bun:sqlite";
import { businessTables, keys, checkpoint, applyDelta, type Delta } from "./bridge-log";

// 离线写入仍走业务表。保存本轮首次修改前的行，收到主站确认后在一个事务里换成合并结果。
const local = new WeakSet<Database>();
export function installOutbox(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS bridge_outbox(seq INTEGER PRIMARY KEY, id TEXT UNIQUE, command TEXT NOT NULL, ack INTEGER);
    CREATE TABLE IF NOT EXISTS bridge_before(entity TEXT,k TEXT,original TEXT,PRIMARY KEY(entity,k));
    CREATE TABLE IF NOT EXISTS bridge_pages(pos INTEGER PRIMARY KEY, page TEXT NOT NULL);
    CREATE TEMP TABLE IF NOT EXISTS bridge_recording(active INTEGER);
    DROP TRIGGER IF EXISTS main.memory_message_arrival_insert;
    CREATE TEMP TRIGGER IF NOT EXISTS local_arrival AFTER INSERT ON main.messages WHEN EXISTS(SELECT 1 FROM bridge_recording) BEGIN
      INSERT OR IGNORE INTO memory_message_arrivals(message_id,session_id) VALUES(NEW.id,NEW.session_id); END;`);
  for (const table of [...businessTables, "message_tool_blocks", "message_tool_refs", "payload_refs"]) {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    const { pk, columns } = keys(db, table);
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      const key = pk.map((c) => `${op === "INSERT" ? "NEW" : "OLD"}."${c}"`).join(",");
      const row = columns.map(
        (c) => `'${c}',` + (table === "message_tool_blocks" && c === "body" ? `hex(OLD.body)` : `OLD."${c}"`)
      );
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS local_${table}_${op} ${
        op === "INSERT" ? "AFTER" : "BEFORE"
      } ${op} ON main."${table}"
        WHEN EXISTS(SELECT 1 FROM bridge_recording) BEGIN
        INSERT INTO bridge_before VALUES('${table}',json_array(${key}),${
        op === "INSERT" ? "NULL" : `json_object(${row})`
      }) ON CONFLICT DO NOTHING; END;`);
    }
  }
  local.add(db);
}

export function localWrite<T>(db: Database, write: () => T, describe: (result: T) => object | null): T {
  if (!local.has(db)) return write();
  return db
    .transaction(() => {
      db.exec("INSERT INTO bridge_recording VALUES(1)");
      const result = write();
      db.exec("DELETE FROM bridge_recording");
      const data = describe(result);
      if (data)
        db.query("INSERT INTO bridge_outbox(id,command) VALUES(?,?)").run(crypto.randomUUID(), JSON.stringify(data));
      else if (!pending(db)) db.exec("DELETE FROM bridge_before");
      return result;
    })
    .immediate();
}

export function pending(db: Database) {
  return (db.query("SELECT count(*) n FROM bridge_outbox").get() as { n: number }).n;
}

function restore(db: Database) {
  db.exec("PRAGMA defer_foreign_keys=ON");
  const tables = [...businessTables, "message_tool_blocks", "message_tool_refs", "payload_refs"];
  const touched = db
    .query<{ entity: string }, []>("SELECT DISTINCT entity FROM bridge_before")
    .all()
    .map((r) => r.entity);
  if (touched.some((t) => !tables.includes(t))) throw Error("Invalid journal");
  for (const table of [...tables].reverse()) {
    if (!touched.includes(table)) continue;
    const { pk } = keys(db, table);
    const del = db.query(`DELETE FROM "${table}" WHERE ${pk.map((c) => `"${c}" IS ?`).join(" AND ")}`);
    for (const { k } of db
      .query<{ k: string }, [string]>("SELECT k FROM bridge_before WHERE entity=? AND original IS NULL")
      .all(table))
      del.run(...JSON.parse(k));
  }
  for (const table of tables) {
    if (!touched.includes(table)) continue;
    const { pk, columns } = keys(db, table);
    const updates = columns.filter((c) => !pk.includes(c)).map((c) => `"${c}"=excluded."${c}"`);
    const put = db.query(
      `INSERT INTO "${table}" VALUES(${columns.map(() => "?")}) ON CONFLICT(${pk}) DO ${
        updates.length ? "UPDATE SET " + updates : "NOTHING"
      }`
    );
    for (const { original } of db
      .query<{ original: string }, [string]>(
        "SELECT original FROM bridge_before WHERE entity=? AND original IS NOT NULL"
      )
      .all(table)) {
      const row = JSON.parse(original);
      if (table === "message_tool_blocks") row.body = Buffer.from(row.body, "hex");
      put.run(...columns.map((c) => row[c]));
    }
  }
}

export function nextPush(db: Database) {
  return db
    .query<{ id: string; command: string }, []>(
      "SELECT id,command FROM bridge_outbox WHERE ack IS NULL ORDER BY seq LIMIT 1"
    )
    .get();
}
export function staged(db: Database) {
  return (
    (db.query("SELECT max(pos) pos FROM bridge_pages").get() as { pos: number | null }).pos ?? checkpoint(db).cursor
  );
}
export function receivePage(db: Database, delta: Delta) {
  if (!pending(db)) return applyDelta(db, delta);
  if (delta.from !== staged(db) || delta.stream !== checkpoint(db).stream) throw Error("Invalid staged page");
  if (delta.to > delta.from) db.query("INSERT INTO bridge_pages VALUES(?,?)").run(delta.to, JSON.stringify(delta));
  if (nextPush(db) || db.query("SELECT 1 FROM bridge_outbox WHERE ack>?").get(delta.to)) return;
  db.transaction(() => {
    restore(db);
    for (const { pos } of db.query<{ pos: number }, []>("SELECT pos FROM bridge_pages ORDER BY pos").all()) {
      const { page } = db.query<{ page: string }, [number]>("SELECT page FROM bridge_pages WHERE pos=?").get(pos)!;
      applyDelta(db, JSON.parse(page));
    }
    db.exec("DELETE FROM bridge_before;DELETE FROM bridge_outbox;DELETE FROM bridge_pages");
  }).immediate();
}
