import { test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_SQL } from "../src/db/schema";
import { initializePayloadStorage, hydrateTools, hydratePayloads } from "../src/db/payloads";
import { Bridge } from "../src/services/bridge";
import { HistoryMeter } from "../src/services/bridge-devices";
import { MemoryService } from "../src/services/memory";
import { localAgentEvents } from "../src/db/peer-policy";
import { AgentRuntime } from "../src/services/agents";
import { loadConfig } from "../src/config";
import { ingestService } from "../src/services/ingest";
import { ProjectBoard } from "../src/services/project-board";
import { adoptCommonHistory, PeerStore } from "../src/db/peer-store";
import { initCheckpoint, installLog, origin } from "../src/db/bridge-log";
import { packSnapshot } from "../src/db/storage-conversion";
import { hydrateMessageTools } from "../src/db/message-tools";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
const created_at = "2026-12-01T00:00:00Z";
function node(name: string) {
  const directory = mkdtempSync(join(tmpdir(), "rm-peer-"));
  const db = new Database(join(directory, "site.db"));
  cleanup.push(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(SCHEMA_SQL);
  initializePayloadStorage(db, true);
  db.exec("PRAGMA foreign_keys=ON");
  const write = (id: string) => {
    const r = ingestService.ingestBatch(db, [
      { type: "message", session_id: "shared", message_id: id, role: "user", content: id, created_at },
      {
        type: "turn.completed",
        session_id: "shared",
        provider: "test",
        model: "test",
        turn_id: "turn-" + id,
        input_tokens: 1,
        output_tokens: 2,
        total_tokens: 3,
        duration_ms: 5,
        cost_usd: 0.125,
        created_at,
      },
      {
        type: "tool.result",
        session_id: "shared",
        tool_name: "read",
        call_id: "call-" + id,
        output_text: id.repeat(5000),
        duration_ms: 1,
        created_at,
      },
    ]);
    expect(r.errors).toEqual([]);
  };
  write(name);
  write("same");
  const bridge = new Bridge(db, { directory, role: "peer" });
  bridge.wire.configure({ ...bridge.wire.pair, limitKiB: 16384 });
  const app = new Hono();
  bridge.mount(app, "admin", new Set(["admin"]));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  cleanup.push(() => {
    bridge.stop();
    server.stop(true);
  });
  const post = async (path: string, data: object = {}) => {
    const res = await app.request(server.url.origin + "/v1/bridge/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "admin", "X-Runmark-Admin": "bridge" },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw Error(await res.text());
    return res.json() as Promise<any>;
  };
  const sync = async () => {
    await bridge.sync();
    for (const d of bridge.status().devices) if (d.error) throw Error(d.error);
  };
  return { db, bridge, post, write, directory, sync };
}
type Site = ReturnType<typeof node>;
test("history progress counts scanned rows across holes, retries and restart, then collapses", () => {
  const a = node('scan'), b = node('receiver');
  a.db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<800)
    INSERT INTO sessions(rowid,id,agent,started_at) SELECT i*10,'s'||i,'test','today' FROM ids`);
  const sender = a.bridge.peers!, receiver = b.bridge.peers!;
  const first = sender.page('b', receiver.position('a', sender.stream));
  expect(first.scan?.totals[0]).toBe(801);
  expect(first.scan?.done).toBe(256);
  expect(first.to.after).toBeGreaterThan(2000);
  expect(sender.page('b', first.from).scan).toEqual(first.scan);
  receiver.receive('a', first);
  const next = new PeerStore(a.db, 'a').page('b', receiver.position('a',sender.stream));
  expect(next.scan?.done).toBe(512);
  const meter = new HistoryMeter();
  meter.update(first,first,1000,0);
  meter.update(next,next,61000,6000);
  const status = meter.summary(true,61000,6000)!;
  expect(status.speed).toBe(10000);
  expect(status.directions.map(d=>d.direction)).toEqual(['sending','receiving']);
  expect(status.directions[0].parts[0]).toEqual({table:'sessions',total:801,done:512});
  expect(status.directions[0].eta).toBeGreaterThan(0);
  expect(meter.summary(false,61000,6000)?.speed).toBe(0);
  expect(meter.summary(false,61000,6000)?.directions[0].eta).toBeNull();
  meter.update({...next,scan:undefined},next,62000,7000);
  expect(meter.summary(true,62000,7000)?.directions).toHaveLength(1);
  const last = sender.page('b', sender.page('b',next.to).to);
  expect(meter.update(last,last,63000,8000).scanning).toBe(false);
  expect(meter.summary(true,63000,8000)).toBeUndefined();
});
test("legacy NULL sessions get stable distinct keys across copies, replay, restart and forwarding", () => {
  function site(name: string, offset: number) {
    const db = new Database(":memory:");
    cleanup.push(() => db.close());
    db.exec(SCHEMA_SQL);
    initializePayloadStorage(db);
    if (offset) {
      db.exec(`INSERT INTO sessions(rowid,id,agent,started_at,total_tokens) VALUES
        (${offset},NULL,'codebuddy','day1',12),(${offset+1},NULL,'codebuddy','day1',12),
        (${offset+2},NULL,'codebuddy','day2',9),(${offset+3},'','codebuddy','day3',1)`);
    }
    const store = new PeerStore(db, name);
    return { db, store, rows: () => db.query('SELECT id,started_at,total_tokens FROM sessions ORDER BY id').all() };
  }
  const a = site('a',1), b = site('b',700), c = site('c',0);
  expect(a.rows()).toEqual(b.rows());
  expect(a.rows()).toHaveLength(4);
  expect(a.db.query('SELECT count(DISTINCT id) n,sum(total_tokens) tokens FROM sessions').get()).toEqual({n:4,tokens:34});
  expect(a.db.query('SELECT id FROM sessions WHERE id IS NULL').get()).toBeNull();
  const page = a.store.page('b', b.store.position('a',a.store.stream));
  expect(page.entries).toHaveLength(4);
  b.store.receive('a',page);
  const restarted = new PeerStore(b.db,'b');
  expect(restarted.position('a',a.store.stream)).toEqual(page.to);
  c.store.receive('b',restarted.page('c',c.store.position('b',restarted.stream)));
  a.store.receive('c',c.store.page('a',a.store.position('c',c.store.stream)));
  expect(c.rows()).toEqual(a.rows());
  expect(b.rows()).toEqual(a.rows());
  expect(() => c.db.exec("INSERT INTO sessions(agent,started_at) VALUES('x','y')")).toThrow();
  expect(() => c.db.exec('UPDATE sessions SET id=NULL')).toThrow();
  const legacy = structuredClone(page);
  legacy.entries = legacy.entries.filter(e => e.row?.started_at === 'day2');
  legacy.entries[0].key = [null];
  legacy.entries[0].row!.id = null;
  c.store.receive('old', legacy);
  expect(c.rows()).toEqual(a.rows());
  legacy.entries[0].row = null;
  legacy.entries[0].version.deleted = true;
  expect(() => c.store.receive('invalid',legacy)).toThrow();
});

test("an upgraded sender repairs sessions past the scan cursor without forwarding an old NULL tombstone", () => {
  const a = node("old"), b = node("receiver");
  const sender = a.bridge.peers!, receiver = b.bridge.peers!;
  const first = sender.page("b", receiver.position("a", sender.stream));
  receiver.receive("a", first);
  a.db.exec(`DROP TRIGGER peer_sessions_require_id;
    INSERT INTO sessions(agent,started_at,total_tokens) VALUES('legacy','day',123);
    INSERT INTO peer_state(entity,k,version) VALUES('sessions','[null]','{"seen":{},"fields":{},"deleted":true}');`);
  const upgraded = new PeerStore(a.db, "a");
  const next = upgraded.page("b", receiver.position("a", upgraded.stream));
  expect(next.entries).toHaveLength(1);
  expect(next.entries[0].key[0]).toMatch(/^legacy-null-/);
  receiver.receive("a", next);
  expect(b.db.query("SELECT total_tokens FROM sessions WHERE agent='legacy'").get()).toEqual({total_tokens:123});
  expect(upgraded.page("b", next.to).entries).toEqual([]);
});

test("invalid session IDs fail before archiving without dropping valid siblings", () => {
  const { db } = node('valid');
  const result = ingestService.ingestBatch(db, [null,undefined,'','  ','kept'].map(session_id => ({
    type:'session.created' as const, session_id:session_id!, agent:'codebuddy', started_at:created_at, created_at,
  })));
  expect(result.errors.map(e => e.index)).toEqual([0,1,2,3]);
  expect(result.ingested).toBe(1);
  expect(db.query("SELECT count(*) n FROM ingest_events WHERE session_id IS NULL OR trim(session_id)=''").get()).toEqual({n:0});
});

test("packed peers store incoming snapshots in blocks and read back the original contents", async () => {
  const a=node('a'), b=node('b');
  packSnapshot(b.db);
  const text=JSON.stringify([{result:'z'.repeat(12000)}]);
  a.db.query('UPDATE messages SET tool_calls=? WHERE id=?').run(text,'a');
  await link(a,b);
  const row=b.db.query<{id:string;tool_calls:string|null},[]>("select id,tool_calls from messages where id='a'").get()!;
  expect(row.tool_calls).toBeNull();
  expect(hydrateMessageTools(b.db,[row])[0].tool_calls).toBe(text);
  const event = b.db.query<{id:number;event_json:string},[]>(
    "SELECT id,event_json FROM ingest_events WHERE event_json LIKE '%_runmark_event_block%' LIMIT 1"
  ).get()!;
  expect(event).toBeTruthy();
  expect(JSON.parse(hydratePayloads(b.db, 'ingest_events', event).event_json).type).toBe('turn.completed');
});
test("old paired databases only skip a shared history at matching cursors", () => {
  const a = new Database(":memory:"),
    b = new Database(":memory:");
  for (const db of [a, b]) {
    db.exec(SCHEMA_SQL);
    initializePayloadStorage(db);
    cleanup.push(() => db.close());
  }
  installLog(a);
  const { stream, head } = origin(a);
  initCheckpoint(b, stream, head);
  expect(() => adoptCommonHistory(a, "a", "b", stream, head + 1)).toThrow();
  adoptCommonHistory(a, "a", "b", stream, head);
  adoptCommonHistory(b, "b", "a", stream, head);
  const x = new PeerStore(a, "a"),
    y = new PeerStore(b, "b");
  x.retireLegacyLog();
  a.exec("INSERT INTO sessions(id,agent,started_at) VALUES('new','opencode','2026-01-01')");
  const start = y.position("a", x.stream),
    page = x.page("b", start);
  expect(start.table).toBeGreaterThan(0);
  expect(page.entries.length).toBe(1);
  const invalid = structuredClone(page);
  invalid.entries.push({ ...page.entries[0], table: "agent_providers" });
  expect(() => y.receive("a", invalid)).toThrow();
  expect(y.position("a", x.stream)).toEqual(start);
  expect(b.query("select id from sessions").get()).toBeNull();
  y.receive("a", page);
  expect(b.query("select id from sessions").get()).toEqual({ id: "new" });
});
async function link(a: Site, b: Site) {
  const { code } = await a.post("invite");
  await b.post("join", { code });
  await b.sync();
}
async function settle(...sites: Site[]) {
  for (let i = 0; i < 4; i++) for (const s of sites) await s.sync();
}

test("history, live messages and restart stay out of automatic jobs while local follow-ups and manual reads work", async () => {
  const a = node('a'), b = node('b'), c = node('c');
  const now = new Date().toISOString();
  a.db.query("INSERT INTO sessions(id,agent,repo_url,started_at) VALUES('mixed','opencode','https://git.test/sync',?)").run(now);
  const board = new ProjectBoard(a.db);
  board.generateBoard({id:board.sessionProject('mixed'), name:'sync', repo:'https://git.test/sync', aliases:[]});
  const message = (id: string) => ({type:'message' as const, session_id:'mixed', role:'user' as const, message_id:id, content:id, created_at:now});
  const write = (s: Site, id: string) => expect(ingestService.ingestBatch(s.db,[message(id)]).errors).toEqual([]);
  write(a,'history');
  await link(a,b);
  await link(b,c);
  write(a,'live');
  await settle(b,c);
  expect(board.pendingSessions()).toEqual(['mixed']);
  for (const s of [b,c]) {
    const remote = new ProjectBoard(s.db);
    expect(remote.pendingSessions()).toEqual([]);
    expect(remote.unread('mixed')).toEqual([]);
    expect(remote.pendingSessions(40,false)).toEqual(['mixed']);
    expect(localAgentEvents(s.db,[message('live'),{type:'session.updated',session_id:'mixed',agent:'opencode'}])).toEqual([]);
  }
  b.db.exec("DELETE FROM schema_migrations WHERE name='peer_message_origins';DELETE FROM synced_messages");
  new PeerStore(b.db,'upgraded');
  expect(new ProjectBoard(b.db).pendingSessions()).toEqual([]);
  write(b,'local');
  write(a,'late');
  await settle(b,c);
  expect(new ProjectBoard(b.db).unread('mixed').map(m=>m.id)).toEqual(['local']);
  expect(new ProjectBoard(c.db).pendingSessions()).toEqual([]);
  const memory = new MemoryService(b.db);
  expect(memory.getExtractionMessages('mixed',0,true).map(m=>m.id)).toEqual(['local']);
  expect(memory.getExtractionMessages('mixed',0)).toHaveLength(4);
  expect(localAgentEvents(b.db,[message('local'), message('late')])).toEqual([message('local')]);
  const runtime = new AgentRuntime(b.db, loadConfig());
  const auto = runtime['getSessionContext']('mixed',true);
  expect(auto.messages.map((m: { content: string })=>m.content)).toEqual(['local']);
  expect(runtime['getSessionContext']('mixed').messages).toHaveLength(4);
});

test('two offline forget requests require a restore that sees both', async () => {
  const a = node('a'), b = node('b'), c = node('c');
  a.db.exec("UPDATE sessions SET agent='opencode',repo_url='https://git.test/offline' WHERE id='shared'");
  const ctx = {session_id:'shared'}, source = {...ctx,message_id:'a',explicit:true};
  const ma = new MemoryService(a.db), mb = new MemoryService(b.db);
  const {id} = ma.create(ctx,{source,name:'rule',type:'user',description:'rule',body:'old',operation_id:'new'});
  await link(a,b);
  await link(b,c);
  ma.forget(ctx,id,{source,expected_revision:1,operation_id:'del-a'});
  mb.forget(ctx,id,{source,expected_revision:1,operation_id:'del-b'});
  a.write('restore-a');
  ma.update(ctx,id,{source:{...source,message_id:'restore-a'},restore:true,body:'premature',description:'rule',expected_revision:2,operation_id:'restore-a'});
  await settle(c,b);
  for (const s of [a,b,c]) expect(()=>new MemoryService(s.db).read(ctx,id)).toThrow('forgotten');
  b.write('confirmed');
  mb.update(ctx,id,{source:{...source,message_id:'confirmed'},restore:true,body:'confirmed',description:'rule',expected_revision:4,operation_id:'confirmed'});
  await settle(b,c);
  for (const s of [a,b,c]) expect(new MemoryService(s.db).read(ctx,id).body).toBe('confirmed');
});

test("upgrade backfills older groups and imported baseline messages without replaying an entire database", () => {
  const a = node('origin'), b = node('copy');
  const sender = a.bridge.peers!, receiver = b.bridge.peers!;
  const page = sender.page('b',receiver.position('a',sender.stream));
  receiver.receive('a',page);
  a.db.exec(`DROP TRIGGER peer_memory_index_snapshots_i;
    DELETE FROM schema_migrations WHERE name='peer_seed_memory_index_snapshots';
    INSERT INTO memory_index_snapshots(namespace_id,basis_version,entries_json,job_id,created_at)
    VALUES('old','v','[]','old-job','2026-01-01')`);
  const upgraded = new PeerStore(a.db,'a');
  const delta = upgraded.page('b',page.to);
  expect(delta.entries.map(e=>e.table)).toEqual(['memory_index_snapshots']);
  receiver.receive('a',delta);
  expect(b.db.query('SELECT job_id FROM memory_index_snapshots').get()).toEqual({job_id:'old-job'});
  expect(new PeerStore(a.db,'a').page('b',delta.to).entries).toEqual([]);
  initCheckpoint(b.db,'legacy',99);
  b.db.exec(`DELETE FROM schema_migrations WHERE name='peer_message_origins';
    DELETE FROM synced_messages;DELETE FROM peer_state WHERE entity='messages';`);
  b.write('locally-written');
  new PeerStore(b.db,'b');
  expect(b.db.query('SELECT id FROM local_agent_messages').all()).toEqual([{id:'locally-written'}]);
});

test("consolidated memory groups converge across independent sequence numbers, late edits cannot undo forget or restore", async () => {
  const a = node('a'), b = node('b'), c = node('c');
  a.db.exec("UPDATE sessions SET agent='opencode',repo_url='https://git.test/group' WHERE id='shared'");
  const ctx = {session_id:'shared'};
  const source = {...ctx,message_id:'a',explicit:true};
  const memory = new MemoryService(a.db);
  const create = (name:string) => memory.create(ctx,{operation_id:name,source,name,type:'user',description:name,body:name});
  const first = create('first'), second = create('second');
  await link(a,b);
  await link(b,c);
  c.db.exec("INSERT INTO sqlite_sequence(name,seq) VALUES('memory_index_snapshots',850)");
  const group = [{id:first.id,description:'group',related_ids:[second.id]}];
  memory.consolidateIndex(ctx,memory.version(ctx),group,'index-a');
  await settle(b,c);
  for (const site of [a,b,c]) {
    const m = new MemoryService(site.db);
    expect(m.read(ctx,first.id).related_memories?.[0].body).toBe('second');
    expect(m.index(ctx).version).toBe(memory.index(ctx).version);
  }
  const offline = new MemoryService(c.db);
  offline.consolidateIndex(ctx,offline.version(ctx),[{...group[0],description:'offline group'}],'index-c');
  memory.consolidateIndex(ctx,memory.version(ctx),[{...group[0],description:'online group'}],'index-a2');
  await settle(c,b);
  for (const site of [a,b,c]) {
    expect(new MemoryService(site.db).index(ctx).markdown).toBe(memory.index(ctx).markdown);
    expect(site.db.query('select count(*) n from memory_index_snapshots').get()).toEqual({n:3});
  }
  memory.forget(ctx,second.id,{source,expected_revision:1,operation_id:'forget'});
  await b.sync();
  expect(new MemoryService(b.db).read(ctx,first.id).related_memories).toBeUndefined();
  expect(()=>new MemoryService(b.db).read(ctx,second.id)).toThrow('forgotten');
  for(let i=1;i<=6;i++) offline.update(ctx,second.id,{source,body:`stale-${i}`,operation_id:`edit-${i}`,expected_revision:i});
  a.write('restore');
  memory.update(ctx,second.id,{source:{...source,message_id:'restore'},restore:true,expected_revision:2,
    operation_id:'restore',body:'explicit restore',description:'restored'});
  await settle(b,c);
  await link(a,c);
  await settle(c,b);
  for (const site of [a,b,c]) {
    const m = new MemoryService(site.db);
    expect(m.read(ctx,second.id).body).toBe('explicit restore');
    expect(m.read(ctx,second.id).revision).toBe(9);
    expect(m.read(ctx,first.id).related_memories).toBeUndefined();
    expect(m.index(ctx).markdown).not.toContain('offline group');
  }
  a.write('forget-again');
  memory.forget(ctx,second.id,{source:{...source,message_id:'forget-again'},expected_revision:9,operation_id:'forget-again'});
  await settle(c,b);
  for (const s of [a,b,c]) {
    expect(s.db.query("SELECT status,body,description FROM memories WHERE id=?").get(second.id)).toEqual({status:'forgotten',body:'',description:''});
    expect(s.db.query("SELECT 1 FROM bridge_conflicts WHERE entity='memory' AND record_id=?").get(second.id)).toBeNull();
  }
},30000);

test("client-reported session totals keep the unitemized balance across peers and replay", async () => {
  const a = node("a"),
    b = node("b");
  a.db.exec("UPDATE sessions SET total_tokens=total_tokens+5500,total_cost_usd=total_cost_usd+7.5");
  await link(a, b);
  b.write("more");
  await settle(b);
  for (const s of [a, b])
    expect(s.db.query("SELECT total_tokens,total_cost_usd,request_count FROM sessions").get()).toEqual({
      total_tokens: 5512,
      total_cost_usd: 8,
      request_count: 4,
    });
});

test("populated peers sync both ways through B and converge after a cycle, even when B goes away", async () => {
  const a = node("a"),
    b = node("b"),
    c = node("c");
  await link(a, b);
  await link(b, c);
  a.write("via-a");
  c.write("via-c");
  await settle(b, c);
  const check = (s: Site, total: number) => {
    for (const t of ["turns", "tool_calls", "messages"])
      expect(s.db.query(`select count(*) n from ${t}`).get()).toEqual({ n: total });
    expect(s.db.query("select total_tokens,total_cost_usd from sessions").get()).toEqual({
      total_tokens: 3 * total,
      total_cost_usd: total * 0.125,
    });
    expect(s.db.query("pragma foreign_key_check").all()).toEqual([]);
  };
  for (const s of [a, b, c]) check(s, 6);
  expect(
    hydrateTools(
      a.db,
      a.db
        .query<{ id: string; output_text: string }, []>(
          "SELECT id,output_text FROM tool_calls WHERE call_id='call-via-c'"
        )
        .all()
    )[0].output_text
  ).toBe("via-c".repeat(5000));
  await link(c, a);
  await settle(a, b, c);
  const heads = () => [a, b, c].map((s) => s.bridge.peers!.head());
  const prev = heads();
  await settle(a, b, c);
  expect(heads()).toEqual(prev);
  await b.post("settings", { enabled: false, seconds: 5, limitKiB: 512 });
  c.write("direct");
  await a.sync();
  check(a, 7);
  check(b, 6);
  await b.post("settings", { enabled: true, seconds: 5, limitKiB: 512 });
  await settle(a, b, c);
  check(b, 7);
  a.db.exec("DELETE FROM messages WHERE id='via-a'");
  await settle(a, b, c);
  for (const s of [a, b, c]) expect(s.db.query("SELECT id FROM messages WHERE id='via-a'").get()).toBeNull();
}, 30000);

test("field merge, forgotten memory, recall counters and device restart", async () => {
  const a = node("a"),
    b = node("b"),
    c = node("c");
  a.db
    .exec(`INSERT INTO memories(id,project_id,name,description,type,body,origin_session_id,revision,status,created_at,updated_at) VALUES('m','p','pref','old','user','old','shared',1,'active','now','now');
  INSERT INTO memory_recall_stats VALUES('m',5,'a')`);
  const { id } = new ProjectBoard(a.db).create("p", "issue", "manual", "add");
  await link(a, b);
  await link(b, c);
  await settle(b, c);
  a.db.exec("UPDATE memories SET body='A',revision=2; UPDATE memory_recall_stats SET recall_count=recall_count+1");
  b.db.exec(
    "UPDATE memories SET description='B',revision=2; UPDATE memory_recall_stats SET recall_count=recall_count+1"
  );
  c.db.exec("UPDATE memories SET body='C',revision=2; UPDATE memory_recall_stats SET recall_count=recall_count+1");
  new ProjectBoard(a.db).change(id, 0, { stage: "done" }, "manual", "done");
  new ProjectBoard(c.db).change(id, 0, { public_title: "C" }, "manual", "title");
  await settle(c, b);
  await link(a, c);
  await settle(c, b);
  for (const s of [a, b, c]) {
    expect(s.db.query("SELECT body,description,revision FROM memories").get()).toEqual(
      a.db.query("SELECT body,description,revision FROM memories").get()
    );
    expect(s.db.query("SELECT description,revision FROM memories").get()).toEqual({ description: "B", revision: 4 });
    expect(s.db.query("SELECT recall_count FROM memory_recall_stats").get()).toEqual({ recall_count: 8 });
    expect(new ProjectBoard(s.db).state(id)).toMatchObject({ stage: "done", public_title: "C" });
    expect(s.bridge.status().conflicts).toBeGreaterThan(0);
  }
  a.db.exec("UPDATE memories SET body='',description='',status='forgotten',revision=revision+1");
  c.db.exec("UPDATE memories SET body='stale',revision=revision+1");
  await settle(c, b);
  for (const s of [a, b, c])
    expect(s.db.query("SELECT status,body FROM memories").get()).toEqual({ status: "forgotten", body: "" });
  const restarted = new Bridge(c.db, { role: "peer", directory: c.directory });
  expect(restarted.status().devices).toHaveLength(2);
  a.write("restart");
  await restarted.sync();
  expect(c.db.query("select id from messages where id='restart'").get()).toBeTruthy();
}, 30000);
