import { expect, test, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_SQL } from "../src/db/schema";
import { initializePayloadStorage, hydrateTools } from "../src/db/payloads";
import { applyDelta, checkpoint, origin, readDelta, installLog, removeLog } from "../src/db/bridge-log";
import { convertStorage } from "../src/db/storage-conversion";
import { Bridge } from "../src/services/bridge";
import { BridgeWire } from "../src/services/bridge-wire";
import { joinPrimary } from "../src/services/bridge-devices";
import { prepareSeed, receiveSeed } from "../src/services/bridge-seed";
import { ingestService } from "../src/services/ingest";
import { createIngestRoute } from "../src/routes/ingest";
import { createMemoriesRoute } from "../src/routes/memories";
import { createProjectBoardRoute } from "../src/routes/project-board";
import { MemoryService } from "../src/services/memory";
import { ProjectBoard } from "../src/services/project-board";
import { nextPush } from "../src/db/bridge-outbox";
import { loadConfig } from "../src/config";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runmark-pair-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "a.db"),
    db = new Database(path);
  cleanup.push(() => db.close());
  db.exec(SCHEMA_SQL);
  initializePayloadStorage(db, true);
  const directory = join(root, "b");
  const setup = new Bridge(db, { directory, role: "replica", startup: true });
  const wire = new BridgeWire(join(root, "a"), "primary");
  wire.configure({ ...wire.pair, enabled: true, peer: setup.wire.publicKey });
  const primary = new Bridge(db, { directory: join(root, "a"), role: "primary" });
  const app = new Hono();
  primary.mount(app, "test", new Set(["test"]));
  app.route("/", createIngestRoute(db));
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  cleanup.push(() => server.stop(true));
  const endpoint = server.url.origin;
  setup.wire.configure({ ...setup.wire.pair, enabled: true, peer: primary.wire.publicKey, endpoint });
  return { primary, setup, db, root, path, directory, app, endpoint };
}

test("mutual pairing, tamper and replay rejection, shared rate and pause", async () => {
  const { primary, setup, app } = fixture();
  const packet = setup.wire.seal(Buffer.from(JSON.stringify({ at: Date.now() })));
  primary.wire.accept(packet);
  expect(() => primary.wire.accept(packet)).toThrow();
  packet[30] ^= 1;
  expect(() => primary.wire.open(packet)).toThrow();
  expect((await app.request("/v1/bridge/status")).status).toBe(401);
  expect((await app.request("/v1/bridge/exchange", { method: "POST", body: packet })).status).toBe(403);
  const start = performance.now();
  await Promise.all([1, 2].map(() => new Response(primary.wire.transfer(Buffer.alloc(8192), 64)).arrayBuffer()));
  expect(performance.now() - start).toBeGreaterThan(220);
  primary.wire.configure({ ...primary.wire.pair, enabled: false });
  await expect(setup.wire.request({ kind: "manifest" })).rejects.toThrow();
});

test("one-use invitation, second device, separate retention, pause and revocation survive restart", async () => {
  const { primary, setup, db, root, app, endpoint } = fixture();
  const headers = { "X-API-Key": "test", "X-Runmark-Admin": "bridge", "Content-Type": "application/json" };
  const invite = await app.request(endpoint + "/v1/bridge/invite", { method: "POST", headers });
  expect(invite.status).toBe(200);
  const { code } = (await invite.json()) as { code: string };
  const third = new Bridge(db, { role: "replica", directory: join(root, "third"), startup: true });
  const thirdApp = new Hono();
  third.mount(thirdApp, "test", new Set(["test"]));
  const joined = await thirdApp.request("/v1/bridge/join", { method: "POST", headers, body: JSON.stringify({ code }) });
  expect(joined.status).toBe(200);
  expect(third.status().paired).toBe(true);
  await expect(joinPrimary(new BridgeWire(join(root, "fourth"), "replica"), code)).rejects.toThrow();
  expect(primary.status().devices).toHaveLength(2);
  const { stream, head } = origin(db);
  await setup.wire.request({ kind: "delta", stream, cursor: head });
  expect(primary.devices!.confirmed()).toBe(-1);
  const id = primary.status().devices[1].id;
  const update = async (action: string) =>
    app.request("/v1/bridge/device", { method: "POST", headers, body: JSON.stringify({ id, action }) });
  await update("pause");
  await expect(third.wire.request({ kind: "delta", stream, cursor: head })).rejects.toThrow();
  await setup.wire.request({ kind: "delta", stream, cursor: head });
  await update("resume");
  await third.wire.request({ kind: "delta", stream, cursor: head });
  expect(primary.devices!.confirmed()).toBe(head);
  await update("remove");
  await expect(third.wire.request({ kind: "delta", stream, cursor: head })).rejects.toThrow();
  const reboot = new Bridge(db, { directory: join(root, "a"), role: "primary" });
  expect(reboot.status().devices).toHaveLength(1);
  expect(JSON.stringify(reboot.status())).not.toContain(setup.wire.publicKey);
});

test("encrypted seed and persistent cursor replicate late messages, memory, matter, revisions and deletes", async () => {
  const { primary, setup, db, directory, path, root } = fixture();
  const created_at = "2026-12-01T00:00:00Z";
  const event = {
    type: "message" as const,
    message_id: "m",
    session_id: "s",
    role: "user" as const,
    content: "hello",
    created_at,
  };
  expect(ingestService.ingestBatch(db, [event]).errors).toEqual([]);
  db.exec(`INSERT INTO cursor_cookies(id,jar_encrypted) VALUES(1,'secret')`);
  prepareSeed(path, join(root, "a/seed"));
  const output_text = "历史数据".repeat(3000);
  expect(
    ingestService.ingestBatch(db, [
      {
        type: "tool.result",
        session_id: "s",
        call_id: "c",
        tool_name: "read",
        duration_ms: 1,
        created_at,
        output_text,
      },
    ]).errors
  ).toEqual([]);
  db.exec(`INSERT INTO memories(id,project_id,name,description,type,body,origin_session_id,revision,status,created_at,updated_at) VALUES('m','p','pref','test','project','abc','s',1,'active','now','now');
    INSERT INTO matter_archives(id,no,type,title,markdown,updated_at) VALUES('a','1','work','title','body','now');INSERT INTO matter_sessions VALUES('a','s')`);
  await receiveSeed(setup.wire, () => {});
  const target = new Database(join(directory, "replica/main.db"));
  cleanup.push(() => target.close());
  target.exec("PRAGMA foreign_keys=ON");
  const replica = new Bridge(target, { directory, role: "replica" });
  expect(target.query("SELECT * FROM cursor_cookies").get()).toBeNull();
  const pos = checkpoint(target);
  const packet = readDelta(db, pos.stream, pos.cursor);
  await replica.sync();
  expect(applyDelta(target, packet)).toBe(0);
  expect(checkpoint(target).cursor).toBe(origin(db).head);
  expect(target.query("SELECT body FROM memories").get()).toEqual({ body: "abc" });
  expect(target.query("SELECT session_id FROM matter_sessions").get()).toEqual({ session_id: "s" });
  expect(
    hydrateTools(target, target.query<{ id: string; output_text: string }, []>("SELECT * FROM tool_calls").all())[0]
      .output_text
  ).toBe(output_text);
  expect(existsSync(join(directory, "replica/main.db.payloads/2026-12.db"))).toBe(true);
  db.exec(
    `UPDATE memories SET status='forgotten',revision=2; DELETE FROM matter_sessions;UPDATE messages SET content='edited'`
  );
  const resumed = new Bridge(target, { directory, role: "replica" });
  await resumed.sync();
  expect(target.query("SELECT revision FROM memories").get()).toEqual({ revision: 2 });
  expect(target.query("SELECT * FROM matter_sessions").get()).toBeNull();
  expect(target.query("SELECT content FROM messages").get()).toEqual({ content: "edited" });
  const app = new Hono();
  resumed.mount(app, "secondary", new Set(["secondary"]));
  app.route("/", createIngestRoute(target));
  const r = await app.request("/v1/ingest", {
    method: "POST",
    headers: { "X-API-Key": "secondary" },
    body: JSON.stringify({ events: [{ ...event, message_id: "new" }] }),
  });
  expect(r.status).toBe(200);
  await resumed.sync();
  expect(target.query("SELECT count(*) n FROM messages").get()).toEqual({ n: 2 });
  db.exec("UPDATE sqlite_sequence SET seq=1000 WHERE name='memory_message_arrivals'");
  db.exec(
    "INSERT INTO messages(id,session_id,role,content,created_at) VALUES('split','s','user','split','2026-12-01')"
  );
  while (checkpoint(target).cursor < origin(db).head) {
    const pos = checkpoint(target);
    applyDelta(target, readDelta(db, pos.stream, pos.cursor, undefined, 1));
  }
  expect(target.query("SELECT sequence FROM memory_message_arrivals WHERE message_id='split'").get()).toEqual({
    sequence: 1001,
  });
  expect(primary.status().phase).toBe("已连接");
}, 30000);

test("offline edits survive restart and lost acknowledgements, merge by field and keep concurrent versions", async () => {
  const { db, setup, path, root, directory, primary } = fixture();
  db.exec(`INSERT INTO sessions(id,agent,repo_url,started_at) VALUES('s','opencode','https://github.com/a/b','2026-10-01');
    INSERT INTO messages(id,session_id,role,content,created_at) VALUES('m','s','user','请记住这个偏好','2026-10-01')`);
  const source = { session_id: "s", message_id: "m", explicit: true },
    ctx = { session_id: "s" };
  const memory = new MemoryService(db);
  const initial = memory.create(ctx, {
    operation_id: "first",
    source,
    type: "user",
    name: "pref",
    description: "a",
    body: "before",
  });
  const board = new ProjectBoard(db);
  board.generateBoard({ id: "p", name: "P", repo: null, aliases: [] });
  const matter = board.create("p", "test", "manual", "first");
  prepareSeed(path, join(root, "a/seed"));
  await receiveSeed(setup.wire, () => {});
  const file = join(directory, "replica/main.db");
  let copy = new Database(file);
  cleanup.push(() => copy.close());
  copy.exec("PRAGMA foreign_keys=ON");
  const replica = new Bridge(copy, { directory, role: "replica" });
  replica.wire.configure({ ...replica.wire.pair, enabled: false });
  const app = new Hono();
  replica.mount(app, "test", new Set(["test"]));
  app.route("/", createIngestRoute(copy));
  app.route("/", createMemoriesRoute(copy, { ...loadConfig(), bridge: replica.config }));
  app.route("/", createProjectBoardRoute(copy, "test", {} as never));
  const send = async (method: string, path: string, data: object) => {
    const r = await app.request("/v1/" + path, {
      method,
      headers: { "X-API-Key": "test", "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!r.ok) throw Error(await r.text());
    return r.json() as Promise<any>;
  };
  const event = {
    type: "message" as const,
    session_id: "s",
    role: "user" as const,
    created_at: "2026-11-01",
    content: "offline",
    message_id: "offline",
  };
  await send("POST", "ingest", {
    events: [
      event,
      {
        type: "tool.result",
        session_id: "s",
        tool_name: "read",
        call_id: "tool",
        output_text: "big".repeat(5000),
        created_at: event.created_at,
      },
    ],
  });
  await send("PATCH", "memories/" + initial.id, {
    ...ctx,
    source,
    operation_id: "local",
    expected_revision: 1,
    description: "new",
    body: "local",
  });
  const created = await send("POST", "memories", {
    ...ctx,
    source,
    operation_id: "add",
    type: "user",
    name: "pref-two",
    body: "new",
    description: "added",
  });
  await send("PATCH", "project-boards/p/matters/" + matter.id, {
    revision: 0,
    reason: "edit",
    stage: "blocked",
    public_title: "local",
  });
  const added = await send("POST", "project-boards/p/matters", { title: "offline matter" });
  expect(replica.status().pending).toBe(5);
  expect(copy.query("SELECT body FROM memories WHERE id=?").get(initial.id)).toEqual({ body: "local" });
  expect(db.query("SELECT id FROM messages WHERE id=?").get("offline")).toBeNull();
  ingestService.ingestBatch(db, [{ ...event, message_id: "online", content: "online" }]);
  memory.update(ctx, initial.id, { source, expected_revision: 1, operation_id: "remote", body: "remote" });
  board.change(matter.id, 0, { stage: "done" }, "manual", "remote");
  copy.close();
  copy = new Database(file);
  copy.exec("PRAGMA foreign_keys=ON");
  const resumed = new Bridge(copy, { directory, role: "replica" });
  resumed.wire.configure({ ...resumed.wire.pair, enabled: true });
  await resumed.wire.request({ kind: "push", stream: origin(db).stream, ...nextPush(copy) });
  expect(db.query("SELECT id FROM local_agent_messages WHERE id IN ('online','offline')").all()).toEqual([{id:'online'}]);
  await resumed.sync();
  expect(resumed.status().pending).toBe(0);
  expect(primary.status().conflicts).toBe(2);
  expect(checkpoint(copy).cursor).toBe(origin(db).head);
  for (const table of [
    "sessions",
    "messages",
    "memory_message_arrivals",
    "ingest_events",
    "tool_calls",
    "memories",
    "memory_operations",
    "memory_sources",
    "matter_archives",
    "matter_workflow",
    "matter_workflow_events",
    "bridge_conflicts",
  ]) {
    expect(copy.query(`SELECT * FROM ${table} ORDER BY 1,2`).all()).toEqual(
      db.query(`SELECT * FROM ${table} ORDER BY 1,2`).all()
    );
  }
  expect(copy.query("SELECT body,description FROM memories WHERE id=?").get(initial.id)).toEqual({
    body: "remote",
    description: "new",
  });
  expect(copy.query("SELECT body FROM memories WHERE id=?").get(created.id)).toEqual({ body: "new" });
  expect(new ProjectBoard(copy).state(matter.id)).toMatchObject({ stage: "done", public_title: "local" });
  expect(new ProjectBoard(copy).state(added.id)).toBeTruthy();
  expect(copy.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("two independent recall increments merge once even if the first acknowledgement is lost", async () => {
  const { db, setup, path, root, directory } = fixture();
  db.exec(`INSERT INTO sessions(id,agent,repo_url,started_at) VALUES('s','opencode','https://github.com/a/b','2026-10-01');
    INSERT INTO messages(id,session_id,role,content,created_at) VALUES('m','s','user','请记住这个偏好','2026-10-01')`);
  const service = new MemoryService(db),
    ctx = { session_id: "s" };
  const { id } = service.create(ctx, {
    operation_id: "first",
    source: { session_id: "s", message_id: "m", explicit: true },
    type: "user",
    name: "pref",
    description: "a",
    body: "before",
  });
  prepareSeed(path, join(root, "a/seed"));
  await receiveSeed(setup.wire, () => {});
  const copy = new Database(join(directory, "replica/main.db"));
  cleanup.push(() => copy.close());
  const replica = new Bridge(copy, { directory, role: "replica" });
  const app = new Hono();
  replica.mount(app, "test", new Set(["test"]));
  app.route("/", createMemoriesRoute(copy, { ...loadConfig(), bridge: replica.config }));
  const read = (inspect = false) =>
    app.request(`/v1/memories/${id}?session_id=s${inspect ? "&usage=inspect" : ""}`, {
      headers: { "X-API-Key": "test" },
    });
  await read(true);
  expect(replica.status().pending).toBe(0);
  expect((await read()).headers.get("X-Runmark-Sync")).toBe("pending");
  service.recordRecalls([service.read(ctx, id)]);
  const command = { kind: "push", stream: origin(db).stream, ...nextPush(copy) };
  await replica.wire.request(command);
  await replica.sync();
  expect(replica.status().pending).toBe(0);
  expect(service.read(ctx, id).recall_count).toBe(2);
  expect(new MemoryService(copy).read(ctx, id).recall_count).toBe(2);
});

test("cutover retains late tools, revisions, messages and deletes after the frozen snapshot", () => {
  const root = mkdtempSync(join(tmpdir(), "cutover-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "source.db"),
    db = new Database(path);
  cleanup.push(() => db.close());
  db.exec(SCHEMA_SQL);
  initializePayloadStorage(db, true);
  const tables = db
    .query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'`)
    .all()
    .map((r) => r.name);
  installLog(db, tables);
  const created_at = "2026-12-28T00:01:01Z";
  const event = (i: number) => ({
    session_id: "s",
    role: "user" as const,
    message_id: "m" + i,
    type: "message" as const,
    content: "text" + i,
    created_at,
  });
  expect(ingestService.ingestBatch(db, [event(1)]).errors).toEqual([]);
  const snapshot = join(root, "staging.db");
  db.query("VACUUM INTO ?").run(snapshot);
  const copy = new Database(snapshot);
  removeLog(copy);
  const dest = convertStorage(copy, join(root, "packed"), true).db;
  copy.close();
  for (const [i, mode] of [
    [2, "catchup"],
    [3, "final"],
  ] as const) {
    expect(
      ingestService.ingestBatch(db, [
        event(i),
        {
          type: "tool.result",
          session_id: "s",
          call_id: "x" + i,
          created_at,
          tool_name: "read",
          duration_ms: 8,
          output_text: "abc".repeat(5000),
        },
      ]).errors
    ).toEqual([]);
    if (i === 3) db.exec(`DELETE FROM messages WHERE id='m1';UPDATE messages SET content='changed' WHERE id='m2'`);
    const r = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "../../../scripts/bridge-catchup.ts"),
      path,
      dest,
      mode,
    ]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
  }
  const next = new Database(dest);
  cleanup.push(() => next.close());
  expect(
    hydrateTools(next, next.query<{ id: string; output_text: string }, []>("SELECT * FROM tool_calls").all()).map(
      (t) => t.output_text.length
    )
  ).toEqual([15000, 15000]);
  expect(next.query("SELECT * FROM messages ORDER BY id").all()).toEqual(
    db.query("SELECT * FROM messages ORDER BY id").all()
  );
});

test("a page includes newly assigned parents and cannot skip a failed commit", async () => {
  const { db, path, root, directory, setup } = fixture();
  db.exec(`INSERT INTO sessions(id,agent,started_at) VALUES('s','codex','2026-01-01');
    INSERT INTO tool_calls(id,session_id,tool_name,call_id,created_at) VALUES('a','s','read','a','2026-01-01')`);
  prepareSeed(path, join(root, "a/seed"));
  await receiveSeed(setup.wire, () => {});
  const copy = new Database(join(directory, "replica/main.db"));
  cleanup.push(() => copy.close());
  copy.exec("PRAGMA foreign_keys=ON");
  const pos = checkpoint(copy);
  db.exec(`UPDATE tool_calls SET output_title='early' WHERE id='a';
    INSERT INTO turns(id,session_id,model,provider,created_at) VALUES('new','s','test','test','2026-01-01');
    UPDATE tool_calls SET turn_id='new' WHERE id='a'`);
  const first = readDelta(db, pos.stream, pos.cursor, undefined, 1);
  expect(first.to).toBe(pos.cursor + 1);
  const broken = structuredClone(first);
  broken.changes.push({ table: "cursor_cookies", key: [1], row: null });
  expect(() => applyDelta(copy, broken)).toThrow();
  expect(checkpoint(copy)).toEqual(pos);
  expect(() => readDelta(db, "other", pos.cursor)).toThrow();
  expect(() => applyDelta(copy, { ...first, from: pos.cursor - 1 })).toThrow();
  applyDelta(copy, first);
  expect(copy.query("SELECT turn_id FROM tool_calls").get()).toEqual({ turn_id: "new" });
  expect(copy.query("PRAGMA foreign_key_check").all()).toEqual([]);
  const head = origin(db).head;
  db.exec("UPDATE tool_calls SET output_title=output_title");
  expect(origin(db).head).toBe(head);
});
