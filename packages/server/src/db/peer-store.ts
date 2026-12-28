import type { Database } from "bun:sqlite";
import { keys, installConflicts, checkpoint, origin } from "./bridge-log";
import { digest, externalizePayloads, hydratePayloads, packedStorage, payloadBatch } from "./payloads";
import { compactMessageTools, hydrateMessageTools } from "./message-tools";
import { compactEventBodies } from "./event-blocks";
import {
  conflictId,
  editVersion,
  emptyVersion,
  joinRows,
  sameVersion,
  type Entry,
  type Row,
  type Value,
  type Version,
} from "./peer-merge";

// 本机流水号、提取进度、模型配置和发布授权均不跨设备。顺序保证历史扫描先发父表。
import { historyTables as tables, policies } from "./peer-policy";
const totals = ["request_count", "total_input_tokens", "total_output_tokens", "total_tokens", "total_cost_usd"];
type Schema = { pk: string[]; columns: string[]; where: string; refs: { table: string; from: string }[] };
type Position = { stream: string; table: number; after: number };
type Scan = { totals: number[]; done: number };
export type Page = { from: Position; to: Position; head: number; entries: Entry[]; scan?: Scan };
const same = (x: Position, y: Position) => x.stream === y.stream && x.table === y.table && x.after === y.after;
const validPos = (p: Position) =>
  typeof p.stream === "string" &&
  Number.isSafeInteger(p.table) &&
  p.table >= 0 &&
  p.table <= tables.length &&
  Number.isSafeInteger(p.after) &&
  p.after >= 0;
const encodeKey = (key: Value[]) => JSON.stringify(key);
// 旧库的 TEXT PRIMARY KEY 允许多个 NULL。各副本的 rowid、列顺序可能不同。
function legacySessionId(row: Row) {
  const fields = Object.keys(row).filter(k => k !== "id").sort().map(k => [k, row[k]]);
  return "legacy-null-" + digest(JSON.stringify(fields));
}
const rowKey = (pk: string[], r: Row) => pk.map((k) => (k === "event_hash" ? r[k] ?? r.event_json : r[k]));
const isPayload = (t: string): t is "ingest_events" | "tool_calls" => t === "ingest_events" || t === "tool_calls";
const phase = (p: Position, head: number) => (p.table < tables.length ? null : Math.max(0, head - p.after));
function history(page: Page) {
  const i = page.to.table, scan = page.scan;
  if (i >= tables.length || !scan || !Array.isArray(scan.totals) || scan.totals.length !== tables.length ||
      ![...scan.totals, scan.done].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  const parts = tables.map((table, index) => ({
    table, total: scan.totals[index], done: index < i ? scan.totals[index] : index === i ? scan.done : 0,
  }));
  return { current: tables[i], parts, done: parts.reduce((n, p) => n + p.done, 0), total: parts.reduce((n, p) => n + p.total, 0) };
}
export function progress(sent: Page, received: Page) {
  const a = phase(sent.to, sent.head),
    b = phase(received.to, received.head);
  return { scanning: a === null || b === null, remaining: (a ?? 0) + (b ?? 0), sending: history(sent), receiving: history(received) };
}

// 只有旧版同一份已确认的基线，才可跳过历史扫描。两端独立校验来源和游标。
export function adoptCommonHistory(db: Database, own: string, peer: string, stream: string, cursor: number) {
  return db
    .transaction(() => {
      if (db.query("SELECT 1 FROM sqlite_master WHERE name='peer_local'").get()) throw Error("已有对等同步进度");
      const legacy = db.query("SELECT 1 FROM sqlite_master WHERE name='bridge_origin'").get()
        ? origin(db)
        : checkpoint(db);
      if (!legacy || legacy.stream !== stream || ("head" in legacy ? legacy.head : legacy.cursor) !== cursor)
        throw Error("旧版同步位置不一致");
      const epoch = (key: string) => digest(JSON.stringify([stream, cursor, key])).slice(0, 32);
      new PeerStore(db, digest(own));
      db.query("UPDATE peer_local SET stream=?").run(epoch(own));
      db.query("INSERT INTO peer_progress VALUES(?,?,?,0)").run(peer, epoch(peer), tables.length);
    })
    .immediate();
}

export class PeerStore {
  private scans = new Map<string, Scan & { position: Position }>();
  private readonly schema = new Map<string, Schema>();
  readonly stream: string;
  constructor(private db: Database, private node: string) {
    this.stream = db
      .transaction(() => {
        if (
          db.query("SELECT 1 FROM sqlite_master WHERE name='bridge_outbox'").get() &&
          db.query("SELECT 1 FROM bridge_outbox LIMIT 1").get()
        )
          throw Error("升级前须先同步旧版待上传操作");
        installConflicts(db);
        db.exec(`CREATE TABLE IF NOT EXISTS peer_local(id INTEGER PRIMARY KEY CHECK(id=1),stream TEXT NOT NULL,applying INTEGER NOT NULL);
        INSERT OR IGNORE INTO peer_local VALUES(1,lower(hex(randomblob(16))),0);
        CREATE TABLE IF NOT EXISTS peer_dirty(entity TEXT,k TEXT,fields TEXT,previous INTEGER,current INTEGER);
        CREATE TABLE IF NOT EXISTS peer_state(seq INTEGER PRIMARY KEY AUTOINCREMENT,entity TEXT,k TEXT,version TEXT NOT NULL,via TEXT,UNIQUE(entity,k));
        CREATE TABLE IF NOT EXISTS peer_progress(peer TEXT PRIMARY KEY,stream TEXT NOT NULL,part INTEGER NOT NULL,pos INTEGER NOT NULL);`);
        for (const t of Object.keys(policies)) this.install(t);
        this.repairSessionIds();
        this.restoreMessageOrigins();
        return (db.query("SELECT stream FROM peer_local").get() as { stream: string }).stream;
      })
      .immediate();
  }
  // 仅升级时回填一次。via 会随转发和版本合并变化，不能用作日常调度依据。
  private restoreMessageOrigins() {
    const has = (name: string) => this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    if (this.db.query("SELECT 1 FROM schema_migrations WHERE name='peer_message_origins'").get()) return;
    this.db.exec(`INSERT OR IGNORE INTO synced_messages(message_id)
      SELECT m.id FROM peer_state p JOIN messages m ON m.id=json_extract(p.k,'$[0]')
      WHERE p.entity='messages' AND p.via IS NOT NULL`);
    // 旧版接收端的公共快照早于逐条版本记录。保留有本地修改记录的消息。
    if (has("bridge_checkpoint")) this.db.exec(`INSERT OR IGNORE INTO synced_messages(message_id)
      SELECT m.id FROM messages m WHERE m.id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM peer_state p WHERE p.entity='messages' AND p.k=json_array(m.id)
      ) AND json_array(m.id) NOT IN (SELECT k FROM peer_dirty WHERE entity='messages' AND k IS NOT NULL)`);
    this.db.exec("INSERT INTO schema_migrations(name) VALUES('peer_message_origins')");
  }
  private repairSessionIds() {
    const rows = this.db.query<Row, []>("SELECT rowid AS _pos,* FROM sessions WHERE id IS NULL ORDER BY rowid").all();
    const next = new Map<string, number>();
    for (const { _pos, ...row } of rows) {
      const base = legacySessionId(row);
      let i = next.get(base) ?? 0;
      let id: string;
      do {
        id = i ? `${base}-${i}` : base;
        i++;
      } while (this.db.query("SELECT 1 FROM sessions WHERE id=?").get(id));
      next.set(base, i);
      // 保留原行和用量，通过已有触发器向已扫过该行的设备补发新键。
      this.db.query("UPDATE sessions SET id=? WHERE rowid=? AND id IS NULL").run(id, _pos);
    }
    this.db.exec(`DELETE FROM peer_dirty WHERE entity='sessions' AND k='[null]';
      CREATE TRIGGER IF NOT EXISTS peer_sessions_require_id BEFORE INSERT ON sessions WHEN NEW.id IS NULL
        BEGIN SELECT RAISE(ABORT,'session id required'); END;
      CREATE TRIGGER IF NOT EXISTS peer_sessions_keep_id BEFORE UPDATE OF id ON sessions WHEN NEW.id IS NULL
        BEGIN SELECT RAISE(ABORT,'session id required'); END;`);
  }
  private install(t: string) {
    const info = keys(this.db, t), policy = policies[t], pk = policy.key ?? info.pk;
    const columns = info.columns.filter(c => !policy.local?.includes(c));
    if (!pk.length || pk.some(c => !columns.includes(c)) || (policy.counter && !columns.includes(policy.counter)))
      throw Error(`同步表配置与列定义不一致：${t}`);
    const where = pk
      .map((k) => (k === "event_hash" ? "COALESCE(event_hash,event_json) IS ?" : `"${k}" IS ?`))
      .join(" AND ");
    const refs = this.db
      .query<{ table: string; from: string }, []>(`PRAGMA foreign_key_list(${t})`)
      .all()
      .filter((r) => Object.hasOwn(policies, r.table));
    this.schema.set(t, { pk, columns, where, refs });
    const key = (side: string) =>
      `json_array(${pk.map((k) =>
        k === "event_hash" ? `COALESCE(${side}.event_hash,${side}.event_json)` : `${side}."${k}"`
      )})`;
    const count = policy.counter;
    if (policy.incremental && !this.db.query("SELECT 1 FROM schema_migrations WHERE name=?").get(`peer_seed_${t}`)) {
      this.db.exec(`INSERT INTO peer_dirty SELECT '${t}',${key('src')},'*',0,${count ?? 0} FROM ${t} src`);
      this.db.query("INSERT INTO schema_migrations(name) VALUES(?)").run(`peer_seed_${t}`);
    }
    const changed = columns.map((c) => `CASE WHEN OLD."${c}" IS NOT NEW."${c}" THEN '${c},' ELSE '' END`).join("||");
    const enabled = "(SELECT applying FROM peer_local)=0";
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS peer_${t}_i AFTER INSERT ON ${t} WHEN ${enabled} BEGIN
      INSERT INTO peer_dirty VALUES('${t}',${key("NEW")},'*',0,${count ? "NEW." + count : 0}); END;
      CREATE TRIGGER IF NOT EXISTS peer_${t}_d AFTER DELETE ON ${t} WHEN ${enabled} BEGIN
      INSERT INTO peer_dirty VALUES('${t}',${key("OLD")},'-',0,0); END;
      CREATE TRIGGER IF NOT EXISTS peer_${t}_u AFTER UPDATE ON ${t} WHEN ${enabled} AND (${changed})!='' BEGIN
      INSERT INTO peer_dirty SELECT '${t}',${key("OLD")},'-',0,0 WHERE ${key("OLD")}!=${key("NEW")};
      INSERT INTO peer_dirty VALUES('${t}',${key("NEW")},CASE WHEN ${key("OLD")}!=${key(
      "NEW"
    )} THEN '*' ELSE ${changed} END,${count ? "OLD." + count : 0},${count ? "NEW." + count : 0}); END;`);
  }
  private version(t: string, k: string) {
    const r = this.db
      .query<{ version: string }, [string, string]>("SELECT version FROM peer_state WHERE entity=? AND k=?")
      .get(t, k);
    return r ? (JSON.parse(r.version) as Version) : emptyVersion();
  }
  private save(t: string, k: string, v: Version, via: string | null) {
    this.db
      .query("INSERT OR REPLACE INTO peer_state(entity,k,version,via) VALUES(?,?,?,?)")
      .run(t, k, JSON.stringify(v), via);
  }
  private flush() {
    const dirty = this.db
      .query<{ entity: string; k: string; fields: string; previous: number; current: number }, []>(
        "SELECT * FROM peer_dirty ORDER BY rowid"
      )
      .all();
    for (const r of dirty) {
      const v = this.version(r.entity, r.k);
      editVersion(v, this.node, r.entity, r.fields, r.previous, r.current);
      this.save(r.entity, r.k, v, null);
    }
    if (dirty.length) this.db.exec("DELETE FROM peer_dirty");
  }
  retireLegacyLog() {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE name='bridge_origin'").get()) return;
    this.db
      .transaction(() => {
        for (const { name } of this.db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'bridge_*'")
          .all()) {
          if (/^bridge_[a-z_]+_a[iud]$/.test(name)) this.db.exec(`DROP TRIGGER "${name}"`);
        }
      })
      .immediate();
  }
  head() {
    return (this.db.query("SELECT COALESCE(MAX(seq),0) n FROM peer_state").get() as { n: number }).n;
  }
  position(peer: string, stream: string): Position {
    const p = this.db
      .query<{ part: number; pos: number }, [string, string]>(
        "SELECT part,pos FROM peer_progress WHERE peer=? AND stream=?"
      )
      .get(peer, stream);
    return { stream, table: p?.part ?? 0, after: p?.pos ?? 0 };
  }
  private read(table: string, key: Value[], raw?: Row): Entry {
    const { where, columns } = this.schema.get(table)!;
    let r = raw ?? (this.db.query(`SELECT * FROM ${table} WHERE ${where}`).get(...key) as Row | null);
    if (r && isPayload(table)) r = hydratePayloads(this.db, table, r);
    if (r && table === "messages") hydrateMessageTools(this.db, [r as { id: string; tool_calls: string | null }]);
    const row = r ? Object.fromEntries(columns.map((c) => [c, r![c]])) : null;
    // 客户端的会话累计值可能包含没有明细的历史用量。只交换超出明细的差额，明细按 Turn ID 合并后再相加。
    if (row && table === "sessions") {
      const recorded = this.turnTotals(String(row.id));
      for (const k of totals) {
        const delta = Number(row[k]) - Number(recorded[k]);
        row[k] = k === "total_cost_usd" ? Number(delta.toFixed(12)) : delta;
      }
    }
    return { table, key, row, version: this.version(table, encodeKey(key)) };
  }
  page(peer: string, from: Position): Page {
    if (!validPos(from) || from.stream !== this.stream) throw Error("设备数据版本不符");
    // 仅首次或断点改变时重新计数。按实际扫描行累加，排除引用补发和 rowid 空洞。
    let scan: Scan | undefined;
    if (from.table < tables.length) {
      const cached = this.scans.get(peer);
      if (cached && same(cached.position, from)) scan = { totals: [...cached.totals], done: cached.done };
      else {
        const totals = tables.map(t => this.db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM ${t}`).get()!.n);
        const done = from.after ? this.db.query<{ n: number }, [number]>(
          `SELECT COUNT(*) n FROM ${tables[from.table]} WHERE rowid<=?`
        ).get(from.after)!.n : 0;
        scan = { totals, done };
      }
    }
    return this.db
      .transaction(() => {
        this.flush();
        const head = this.head(),
          to = { ...from },
          entries: Entry[] = [],
          seen = new Set<string>();
        if (to.table === tables.length && to.after > head) throw Error("同步位置超界");
        let bytes = 0;
        const add = (table: string, key: Value[], raw?: Row) => {
          const id = table + encodeKey(key);
          if (seen.has(id)) return;
          seen.add(id);
          const entry = this.read(table, key, raw);
          if (entry.row) {
            for (const ref of this.schema.get(table)!.refs)
              if (entry.row[ref.from] != null) add(ref.table, [entry.row[ref.from]]);
          } else if (!entry.version.deleted) return;
          entries.push(entry);
          bytes += Buffer.byteLength(JSON.stringify(entry));
        };
        const full = () => bytes >= 1024 * 1024 || entries.length >= 256;
        while (to.table < tables.length && !full()) {
          const t = tables[to.table],
            { pk } = this.schema.get(t)!;
          const rows = this.db
            .query<Row, [number]>(`SELECT rowid AS _pos,* FROM ${t} WHERE rowid>? ORDER BY rowid LIMIT 64`)
            .all(to.after);
          for (const r of rows) {
            add(t, rowKey(pk, r), r);
            scan!.done++;
            to.after = Number(r._pos);
            if (full()) break;
          }
          if (rows.length < 64 && !full()) {
            scan!.totals[to.table] = scan!.done;
            scan!.done = 0;
            to.table++;
            to.after = 0;
          } else {
            scan!.totals[to.table] = Math.max(scan!.totals[to.table], scan!.done);
          }
        }
        if (to.table === tables.length && !full()) {
          const batch = this.db
            .query<{ seq: number; entity: string; k: string; via: string | null }, [number]>(
              "SELECT * FROM peer_state WHERE seq>? ORDER BY seq LIMIT 512"
            )
            .all(to.after);
          for (const r of batch) {
            // 历史空键没有唯一指向，保留序号以免已确认的游标倒退。
            if (r.via !== peer && !(r.entity === "sessions" && r.k === "[null]")) add(r.entity, JSON.parse(r.k));
            to.after = r.seq;
            if (full()) break;
          }
        }
        if (scan && to.table < tables.length) {
          this.scans.set(peer, { ...scan, position: { ...to } });
          return { from, to, head, entries, scan };
        }
        this.scans.delete(peer);
        return { from, to, head, entries };
      })
      .immediate();
  }
  receive(peer: string, page: Page) {
    const { from, to, entries } = page;
    if (
      !validPos(from) ||
      !validPos(to) ||
      to.stream !== from.stream ||
      to.table < from.table ||
      (to.table === from.table && to.after < from.after) ||
      !same(this.position(peer, from.stream), from)
    )
      throw Error("同步位置不连续");
    if (same(from, to) && !entries.length) return;
    this.db
      .transaction(() => {
        this.flush();
        this.db.exec("PRAGMA defer_foreign_keys=ON;UPDATE peer_local SET applying=1");
        const sessions = new Map<string, Row>();
        payloadBatch(this.db, () => {
          const packed = packedStorage(this.db);
          const messages = packed && entries.some(e => e.table === "messages")
            ? this.db.query<{ n: number }, []>("SELECT COALESCE(MAX(rowid),0) n FROM messages").get()!.n : null;
          const events = packed && entries.some(e => e.table === "ingest_events")
            ? this.db.query<{ n: number }, []>("SELECT COALESCE(MAX(id),0) n FROM ingest_events").get()!.n : null;
          // 先固定本页涉及会话的差额，避免本页新增的 Turn 改变计算基数。
          for (const e of entries)
            if (e.table === "turns") {
              const id =
                e.row?.session_id ??
                this.db.query<{ session_id: string }, [Value]>("SELECT session_id FROM turns WHERE id=?").get(e.key[0])
                  ?.session_id;
              if (typeof id === "string" && !sessions.has(id)) {
                const local = this.read("sessions", [id]).row;
                if (local) sessions.set(id, local);
              }
            }
          for (const entry of entries) this.merge(peer, entry, sessions);
          for (const [id, residual] of sessions) this.recount(id, residual);
          if (messages !== null) compactMessageTools(this.db, messages);
          if (events !== null) compactEventBodies(this.db, events);
        });
        this.db.query("INSERT OR REPLACE INTO peer_progress VALUES(?,?,?,?)").run(peer, to.stream, to.table, to.after);
        this.db.exec("UPDATE peer_local SET applying=0");
      })
      .immediate();
  }
  private merge(peer: string, entry: Entry, sessions: Map<string, Row>) {
    // 滚动升级期间仍可能收到旧节点发来的完整会话。其余表和删除请求继续严格校验。
    if (entry.table === "sessions" && entry.key.length === 1 && entry.key[0] === null && entry.row?.id === null) {
      const id = legacySessionId(entry.row);
      entry = { ...entry, key: [id], row: { ...entry.row, id } };
    }
    const { table, key, row, version } = entry;
    const schema = this.schema.get(table);
    if (
      !schema ||
      key.length !== schema.pk.length ||
      key.some((v) => v == null) ||
      !row !== !!version.deleted ||
      (row &&
        (encodeKey(rowKey(schema.pk, row)) !== encodeKey(key) ||
          schema.columns.length !== Object.keys(row).length ||
          schema.columns.some((c) => !Object.hasOwn(row, c))))
    )
      throw Error("不兼容的同步记录");
    if (
      table === "bridge_conflicts" &&
      row?.entity === "memory" &&
      this.db.query("SELECT 1 FROM memories WHERE id=? AND status='forgotten'").get(row.record_id)
    )
      return;
    const before = this.read(table, key);
    if (table === "sessions" && sessions.has(String(key[0]))) before.row = sessions.get(String(key[0]))!;
    const merged = joinRows(before, entry, (alternative) => {
      const id = conflictId(table, key, alternative);
      const kind = table.startsWith("memor") ? "memory" : table.startsWith("matter") ? "matter" : "ingest";
      const result = this.db
        .query("INSERT OR IGNORE INTO bridge_conflicts VALUES(?,?,?,?,?,?)")
        .run(
          id,
          kind,
          String(key[0]),
          JSON.stringify(Object.keys(alternative)),
          JSON.stringify(alternative),
          new Date().toISOString()
        );
      if (result.changes) this.save("bridge_conflicts", encodeKey([id]), emptyVersion(), null);
    });
    const equal = (r: Row | null) =>
      r && merged.row ? schema.columns.every((c) => r[c] === merged.row![c]) : r === merged.row;
    if (equal(before.row) && sameVersion(before.version, merged.version)) return;
    const originalName = merged.row?.name;
    const direct = equal(row) && sameVersion(version, merged.version);
    if (!equal(before.row)) {
      if (table === "sessions" && merged.row) sessions.set(String(key[0]), merged.row);
      if (!merged.row) this.db.query(`DELETE FROM ${table} WHERE ${schema.where}`).run(...key);
      else {
        this.write(table, schema, merged.row, key, !!before.row);
        policies[table].received?.(this.db, merged.row, before.row);
      }
    }
    const renamed = table === "memories" && merged.row?.name !== originalName;
    if (renamed) editVersion(merged.version, this.node, table, "name", 0, 0);
    this.save(table, encodeKey(key), merged.version, direct && !renamed ? peer : null);
  }
  private write(table: string, { columns, where, pk }: Schema, row: Row, key: Value[], exists: boolean) {
    if (table === "memories") {
      const other = this.db
        .query<{ id: string }, Value[]>("SELECT id FROM memories WHERE project_id=? AND name=? AND id<>?")
        .get(row.project_id, row.name, row.id);
      if (other) {
        const losing = other.id > String(row.id) ? other.id : String(row.id);
        const name = String(row.name).slice(0, 78).replace(/-+$/, "") + "-" + digest(losing).slice(0, 16);
        if (losing === row.id) row.name = name;
        else {
          this.db.query("UPDATE memories SET name=? WHERE id=?").run(name, other.id);
          const k = encodeKey([other.id]),
            v = this.version(table, k);
          editVersion(v, this.node, table, "name", 0, 0);
          this.save(table, k, v, null);
        }
      }
    }
    if (exists) {
      const changed = columns.filter((c) => !pk.includes(c));
      if (changed.length)
        this.db
          .query(`UPDATE ${table} SET ${changed.map((c) => `"${c}"=?`)} WHERE ${where}`)
          .run(...changed.map((c) => row[c]), ...key);
    } else {
      const data: Row = { ...row };
      const names = Object.keys(data);
      this.db
        .query(`INSERT INTO ${table} (${names.map((c) => `"${c}"`)}) VALUES(${names.map(() => "?")})`)
        .run(...names.map((c) => data[c]));
    }
    if (isPayload(table)) {
      const local = this.db
        .query<{ id: string | number }, Value[]>(`SELECT id FROM ${table} WHERE ${where}`)
        .get(...key);
      if (local) externalizePayloads(this.db, table, local.id);
    }
  }
  private turnTotals(id: string) {
    return this.db
      .query<Row, [string]>(
        "SELECT COUNT(*) request_count,SUM(input_tokens) total_input_tokens,SUM(output_tokens) total_output_tokens,SUM(total_tokens) total_tokens,SUM(cost_usd) total_cost_usd FROM turns WHERE session_id=?"
      )
      .get(id)!;
  }
  private recount(id: string, residual: Row) {
    const row = this.turnTotals(id);
    this.db
      .query(`UPDATE sessions SET ${totals.map((c) => `"${c}"=?`)} WHERE id=?`)
      .run(...totals.map((c) => Number(row[c]) + Number(residual[c])), id);
  }
}
