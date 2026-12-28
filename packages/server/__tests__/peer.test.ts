import { test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_SQL } from "../src/db/schema";
import { initializePayloadStorage, hydrateTools } from "../src/db/payloads";
import { Bridge } from "../src/services/bridge";
import { ingestService } from "../src/services/ingest";
import { ProjectBoard } from "../src/services/project-board";
import { adoptCommonHistory, PeerStore } from "../src/db/peer-store";
import { initCheckpoint, installLog, origin } from "../src/db/bridge-log";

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
