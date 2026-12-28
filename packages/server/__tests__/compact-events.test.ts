import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_PRICING } from "@agent-tracker/shared";
import { SCHEMA_SQL } from "../src/db/schema";
import { initializeDatabase } from "../src/db/index";
import { compactEventIndex } from "../src/db/compact-events";
import { digest, initializePayloadStorage, verifyPayloads } from "../src/db/payloads";
import { inlinePayloads, migratePayloads } from "../src/db/storage-maintenance";
import { backupStorage, restoreStorage } from "../src/db/storage-backup";
import { costService } from "../src/services/cost";
import { ingestService } from "../src/services/ingest";
import { createIngestRoute } from "../src/routes/ingest";
import { createOtlpRoute } from "../src/routes/otlp";
import { createSessionsRoute, createStatsRoute, createTurnsRoute } from "../src/routes/sessions";

const START = "2026-10-20T08:00:00.000Z";
const END = "2026-10-20T08:00:01.500Z";
const ns = (iso: string) => String(BigInt(new Date(iso).getTime()) * 1_000_000n);
const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
const int = (key: string, value: number) => ({ key, value: { intValue: String(value) } });

const roots: string[] = [];
const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    try { db.close(); } catch { /* ignore */ }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createFixture(options: { withPayloadCatalog?: boolean; initFull?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "runmark-compact-"));
  roots.push(root);
  const path = join(root, "main.db");
  const db = new Database(path);
  databases.push(db);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  if (options.initFull) {
    initializeDatabase(db);
  } else {
    db.exec(SCHEMA_SQL);
    if (options.withPayloadCatalog) initializePayloadStorage(db);
  }
  costService.setPricing(DEFAULT_PRICING);
  const notifications: Array<Array<{ session_id: string; type: string }>> = [];
  const app = new Hono();
  app.onError((error, c) => c.text(error.message, 500));
  app.route("/", createIngestRoute(db, undefined, (events) => notifications.push(events)));
  app.route("/", createOtlpRoute(db, undefined, (events) => notifications.push(events)));
  app.route("/", createSessionsRoute(db));
  app.route("/", createTurnsRoute(db));
  app.route("/", createStatsRoute(db));
  return { root, path, db, app, notifications };
}

function ingestEventIndexes(db: Database) {
  const list = db.query('PRAGMA index_list("ingest_events")').all() as Array<{ name: string; unique: number; origin: string }>;
  return list.map((idx) => {
    const cols = db.query(`PRAGMA index_info("${idx.name}")`).all() as Array<{ seqno: number; name: string }>;
    cols.sort((a, b) => a.seqno - b.seqno);
    return { ...idx, columns: cols.map((c) => c.name) };
  });
}

function generationSpan(overrides: {
  traceId?: string;
  spanId?: string;
  attributes?: ReturnType<typeof str | typeof int>[];
} = {}) {
  return {
    traceId: overrides.traceId ?? "a".repeat(32),
    spanId: overrides.spanId ?? "b".repeat(16),
    name: "chat gpt-5",
    kind: 3,
    startTimeUnixNano: ns(START),
    endTimeUnixNano: ns(END),
    attributes: overrides.attributes ?? [
      str("gen_ai.operation.name", "chat"),
      str("gen_ai.provider.name", "openai"),
      str("gen_ai.request.model", "gpt-5"),
      str("magpie.agent", "opencode"),
      str("langfuse.session.id", "ses-magpie-1"),
      str("langfuse.trace.name", "opencode interaction"),
      str("langfuse.observation.type", "generation"),
      int("gen_ai.usage.input_tokens", 100),
      int("gen_ai.usage.output_tokens", 30),
    ],
    status: { code: 0 },
  };
}

function otlpPayload(spans: unknown[]) {
  return {
    resourceSpans: [{
      resource: { attributes: [str("service.name", "magpie")] },
      scopeSpans: [{ scope: { name: "github.com/yetone/magpie" }, spans }],
    }],
  };
}

async function postJson(app: Hono, path: string, body: unknown) {
  const response = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}

describe("compactEventIndex offline migration & provenance dedup", () => {
  it("does not auto-compact legacy DB on startup, compacts explicitly, and stays idempotent", () => {
    const { db } = createFixture({ initFull: true });

    // Startup initializeDatabase must NOT silently remove the legacy UNIQUE(source, event_key, event_json)
    const beforeIndexes = ingestEventIndexes(db);
    expect(beforeIndexes.some((idx) => idx.columns.includes("event_json"))).toBe(true);

    const first = compactEventIndex(db);
    expect(first).toEqual({ compacted: true, skipped: false, rows: 0, hashed: 0, deduplicated: 0 });

    const afterIndexes = ingestEventIndexes(db);
    expect(afterIndexes.some((idx) => idx.columns.includes("event_json"))).toBe(false);
    expect(afterIndexes.some((idx) => idx.name.startsWith("sqlite_autoindex_"))).toBe(false);
    expect(afterIndexes.find((idx) => idx.name === "idx_ingest_event_hash")).toMatchObject({
      unique: 1,
      columns: ["source", "event_key", "event_hash"],
    });
    expect(afterIndexes.map((idx) => idx.name)).toEqual(
      expect.arrayContaining([
        "idx_ingest_event_hash",
        "idx_ingest_events_session",
        "idx_ingest_events_link",
        "idx_ingest_events_trace",
      ]),
    );

    const second = compactEventIndex(db);
    expect(second).toEqual({ compacted: false, skipped: true, rows: 0, hashed: 0, deduplicated: 0 });

    // Re-running startup initialization on an already compacted DB must keep it compacted
    initializeDatabase(db);
    expect(ingestEventIndexes(db).some((idx) => idx.columns.includes("event_json"))).toBe(false);
  });

  it("preserves exact dedup, revisions, and indexed query plans without payload_storage", async () => {
    const { db, app, notifications } = createFixture({ withPayloadCatalog: false });
    const compacted = compactEventIndex(db);
    expect(compacted.compacted).toBe(true);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='payload_storage'").get()).toBeNull();

    const sessionEvent = { type: "session.created", session_id: "s-1", agent: "opencode", title: "compact test" };
    const turnEvent = {
      type: "turn.completed", session_id: "s-1", turn_id: "t-1", message_id: "m-1",
      model: "gpt-5", provider: "openai", input_tokens: 40, output_tokens: 10,
      total_tokens: 50, duration_ms: 100, cost_usd: 0.02, created_at: START,
    };

    expect((await postJson(app, "/v1/ingest", { events: [sessionEvent, turnEvent] })).errors).toEqual([]);
    const rowsAfterFirst = db.query("SELECT id, event_hash FROM ingest_events ORDER BY id").all() as Array<{ id: number; event_hash: string | null }>;
    expect(rowsAfterFirst).toHaveLength(2);
    expect(rowsAfterFirst.every((r) => typeof r.event_hash === "string" && /^[a-f0-9]{64}$/.test(r.event_hash))).toBe(true);

    // Exact duplicate delivery produces zero new ingest_events and zero notifications
    notifications.length = 0;
    expect((await postJson(app, "/v1/ingest", { events: [sessionEvent, turnEvent] })).errors).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS c FROM ingest_events").get()).toEqual({ c: 2 });
    expect(notifications).toEqual([]);

    // OTLP revision with different JSON (updated tokens) archives both revisions and updates visible turn
    const rev1 = generationSpan({
      spanId: "5".repeat(16),
      attributes: [
        str("gen_ai.provider.name", "openai"), str("gen_ai.request.model", "gpt-5"),
        str("magpie.agent", "opencode"), str("langfuse.session.id", "ses-rev"),
        str("langfuse.observation.type", "generation"),
        int("gen_ai.usage.input_tokens", 10), int("gen_ai.usage.output_tokens", 3),
      ],
    });
    const rev2 = generationSpan({
      spanId: "5".repeat(16),
      attributes: [
        str("gen_ai.provider.name", "openai"), str("gen_ai.request.model", "gpt-5"),
        str("magpie.agent", "opencode"), str("langfuse.session.id", "ses-rev"),
        str("langfuse.observation.type", "generation"),
        int("gen_ai.usage.input_tokens", 100), int("gen_ai.usage.output_tokens", 40),
      ],
    });
    await postJson(app, "/v1/traces", otlpPayload([rev1]));
    await postJson(app, "/v1/traces", otlpPayload([rev2]));
    await postJson(app, "/v1/traces", otlpPayload([rev1]));
    await postJson(app, "/v1/traces", otlpPayload([rev2]));

    const otlpTurnEvents = db.query("SELECT event_hash FROM ingest_events WHERE source='otlp' AND event_key LIKE 'turn:%'").all();
    expect(otlpTurnEvents).toHaveLength(2);
    const turns = await (await app.request("/v1/sessions/ses-rev/turns")).json();
    expect(turns).toHaveLength(1);
    expect(turns[0].total_tokens).toBe(140);

    // Verify covering index lookup on idx_ingest_event_hash
    const plan = db.query("EXPLAIN QUERY PLAN SELECT id FROM ingest_events WHERE source = ? AND event_key = ? AND event_hash = ? LIMIT 1").all("otlp", "k", "h") as Array<{ detail: string }>;
    expect(plan.some((p) => p.detail.includes("COVERING INDEX idx_ingest_event_hash"))).toBe(true);
  });

  it("preserves OTLP provenance linking and native priority switching across compaction", async () => {
    const { db, app, notifications } = createFixture({ withPayloadCatalog: true });
    const sid = "ses_runmark_identity_fixture";

    // Arrive OTLP first (before compaction), including root + tool + generation span
    const traceId = "2ca25587e1e02369d26826f863a3da4a";
    const root = generationSpan({ traceId, spanId: "root", attributes: [str("magpie.agent", "opencode"), str("langfuse.observation.type", "span")] });
    const tool = generationSpan({ traceId, spanId: "tool", attributes: [str("magpie.agent", "opencode"), str("langfuse.observation.type", "tool"), str("langfuse.observation.output", "otlp tool output")] });
    const gen = generationSpan({ traceId, spanId: "c7512cf75cbb9b0d", attributes: [str("magpie.agent", "opencode"), str("gen_ai.request.model", "gpt-5"), int("gen_ai.usage.input_tokens", 100)] });
    await postJson(app, "/v1/traces", otlpPayload([root, tool, gen]));

    // Compact between OTLP and native arrival
    const compacted = compactEventIndex(db);
    expect(compacted.compacted).toBe(true);

    // Native events arrive after compaction -> must link exact calls and revoke OTLP projections
    await postJson(app, "/v1/ingest", {
      events: [
        { type: "session.created", session_id: sid, agent: "opencode", title: "native title", metadata: { origin: "native" } },
        {
          type: "turn.completed", session_id: sid, turn_id: "msg_assistant_1", message_id: "msg_assistant_1",
          model: "gpt-5", provider: "openai", input_tokens: 20, output_tokens: 5,
          total_tokens: 25, duration_ms: 100, cost_usd: 0.01, created_at: START,
        },
        { type: "message", session_id: sid, message_id: "msg_user_1", role: "user", content: "hello", created_at: START },
      ],
    });

    const sessions = await (await app.request("/v1/sessions")).json();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: sid, title: "native title", total_tokens: 25 });
    expect(await (await app.request(`/v1/sessions/${traceId}/tool-calls`)).json()).toEqual([]);

    // Re-delivering OTLP after compaction and native switch stays suppressed with zero notifications
    notifications.length = 0;
    await postJson(app, "/v1/traces", otlpPayload([root, tool, gen]));
    expect(notifications).toEqual([]);
    expect(await (await app.request("/v1/sessions")).json()).toHaveLength(1);
  });

  it("safely handles historical empty/NULL hashes, externalized payload_refs, original IDs, and duplicates", async () => {
    const { db, app } = createFixture({ withPayloadCatalog: true });

    const largeOutput1 = "历史外置正文A".repeat(2500);
    const largeOutput2 = "历史外置正文B".repeat(2500);
    const largeEvent1 = {
      type: "tool.result", session_id: "s-hist", call_id: "call-1",
      tool_name: "read", output_text: largeOutput1, duration_ms: 5, created_at: "2026-06-01T00:00:00Z",
    };
    const largeEvent2 = {
      type: "tool.result", session_id: "s-hist", call_id: "call-2",
      tool_name: "read", output_text: largeOutput2, duration_ms: 5, created_at: "2026-06-01T00:00:00Z",
    };
    const smallEvent = {
      type: "session.created", session_id: "s-hist", agent: "opencode", title: "orig-title",
    };

    // Insert rows with explicit non-contiguous IDs and historical NULL / empty event_hash
    db.query("INSERT INTO ingest_events (id, source, event_key, session_id, event_json, event_hash) VALUES (?, ?, ?, ?, ?, ?)")
      .run(5, "native", "session.created:s-hist", "s-hist", JSON.stringify(smallEvent), null);
    db.query("INSERT INTO ingest_events (id, source, event_key, session_id, event_json, event_hash) VALUES (?, ?, ?, ?, ?, ?)")
      .run(12, "native", "tool:s-hist:call-1", "s-hist", JSON.stringify(largeEvent1), null);
    db.query("INSERT INTO ingest_events (id, source, event_key, session_id, event_json, event_hash) VALUES (?, ?, ?, ?, ?, ?)")
      .run(40, "native", "tool:s-hist:call-2", "s-hist", JSON.stringify(largeEvent2), "");

    // Externalize large events via migratePayloads
    expect(migratePayloads(db).complete).toBe(true);
    const hash1 = digest(JSON.stringify(largeEvent1));
    const hash2 = digest(JSON.stringify(largeEvent2));

    // Simulate historical externalized row whose event_hash is NULL (while payload_refs has hash2)
    db.query("UPDATE ingest_events SET event_hash = NULL WHERE id = 40").run();

    // Simulate duplicate rows before compaction:
    // - id=12 is externalized (event_hash=hash1, linked_session=NULL); id=50 is inline duplicate (event_hash=NULL, linked_session='ses-link', native_turn_id='turn-link')
    db.query("INSERT INTO ingest_events (id, source, event_key, session_id, linked_session, native_turn_id, event_json, event_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(50, "native", "tool:s-hist:call-1", "s-hist", "ses-link", "turn-link", JSON.stringify(largeEvent1), null);
    // - id=60 is inline (event_hash=NULL); id=70 is externalized duplicate with payload_refs pointing to '70'
    const dupEvent = {
      type: "tool.result", session_id: "s-hist", call_id: "call-dup",
      tool_name: "read", output_text: "重复外置正文".repeat(2500), duration_ms: 5, created_at: "2026-06-01T00:00:00Z",
    };
    const dupHash = digest(JSON.stringify(dupEvent));
    // Insert & externalize id=70 first (so event_json becomes placeholder), then clear event_hash and insert inline id=60
    db.query("INSERT INTO ingest_events (id, source, event_key, session_id, event_json, event_hash) VALUES (?, ?, ?, ?, ?, ?)")
      .run(70, "native", "tool:s-hist:call-dup", "s-hist", JSON.stringify(dupEvent), null);
    const { externalizePayloads } = await import("../src/db/payloads");
    expect(externalizePayloads(db, "ingest_events", 70)).toBe(1);
    db.query("UPDATE ingest_events SET event_hash = NULL WHERE id = 70").run();
    db.query("INSERT INTO ingest_events (id, source, event_key, session_id, event_json, event_hash) VALUES (?, ?, ?, ?, ?, ?)")
      .run(60, "native", "tool:s-hist:call-dup", "s-hist", JSON.stringify(dupEvent), null);

    // Even BEFORE compaction, provenance dedup must recognize historical NULL-hash externalized row (id=40)
    expect((await postJson(app, "/v1/ingest", { events: [largeEvent2] })).errors).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS c FROM ingest_events WHERE event_key = 'tool:s-hist:call-2'").get()).toEqual({ c: 1 });

    // Run compaction
    const res = compactEventIndex(db);
    expect(res).toMatchObject({ compacted: true, skipped: false, rows: 4, deduplicated: 2 });

    // Original IDs (5, 12, 40, 60) preserved!
    const remaining = db.query("SELECT id, event_key, event_hash, linked_session, native_turn_id FROM ingest_events ORDER BY id")
      .all() as Array<{ id: number; event_key: string; event_hash: string; linked_session: string | null; native_turn_id: string | null }>;
    expect(remaining.map((r) => r.id)).toEqual([5, 12, 40, 60]);
    expect(remaining[0].event_hash).toBe(digest(JSON.stringify(smallEvent)));
    expect(remaining[1].event_hash).toBe(hash1);
    expect(remaining[1].linked_session).toBe("ses-link");
    expect(remaining[1].native_turn_id).toBe("turn-link");
    // Externalized row id=40 must have original payload hash, NOT placeholder hash!
    expect(remaining[2].event_hash).toBe(hash2);
    expect(remaining[3].event_hash).toBe(dupHash);

    // Dangling ref for dropped id=70 must be cleaned up, while id=12 & id=40 refs remain valid!
    const refIds = (db.query("SELECT row_id FROM payload_refs WHERE table_name='ingest_events' ORDER BY CAST(row_id AS INTEGER)").all() as Array<{ row_id: string }>).map((r) => r.row_id);
    expect(refIds).toEqual(["12", "40"]);
    expect(verifyPayloads(db).valid).toBe(true);

    // Re-ingesting the original large externalized events after compaction deduplicates cleanly
    expect((await postJson(app, "/v1/ingest", { events: [largeEvent1, largeEvent2, dupEvent] })).errors).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS c FROM ingest_events").get()).toEqual({ c: 4 });
  });

  it("preserves payload & custom triggers, supports inlinePayloads and backup/restore round-trip", async () => {
    const { root, db, app } = createFixture({ withPayloadCatalog: true });
    const bigText = "触发器与恢复测试正文".repeat(2500);
    await postJson(app, "/v1/ingest", {
      events: [
        { type: "session.created", session_id: "s-trig", agent: "opencode", title: "trig" },
        { type: "tool.result", session_id: "s-trig", call_id: "c-1", tool_name: "shell", output_text: bigText, duration_ms: 10, created_at: "2026-08-01T00:00:00Z" },
      ],
    });
    expect(migratePayloads(db).complete).toBe(true);

    // Add a custom trigger to ensure all user/system triggers on ingest_events survive rebuild
    db.exec("CREATE TABLE custom_audit (event_id INTEGER); CREATE TRIGGER custom_ingest_audit AFTER INSERT ON ingest_events BEGIN INSERT INTO custom_audit VALUES (NEW.id); END;");

    const beforeToolCalls = await (await app.request("/v1/sessions/s-trig/tool-calls")).json();
    expect(compactEventIndex(db).compacted).toBe(true);

    // All triggers preserved
    const triggerNames = (db.query("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='ingest_events'").all() as Array<{ name: string }>).map((t) => t.name);
    expect(triggerNames).toEqual(expect.arrayContaining([
      "payload_delete_ingest_events",
      "payload_update_ingest_events_event_json",
      "custom_ingest_audit",
    ]));

    // Backup -> Restore -> Verify on compacted DB
    const backup = backupStorage(db, join(root, "backup"));
    const restored = restoreStorage(backup.manifest, join(root, "restored"));
    const restoredDb = new Database(restored.db);
    databases.push(restoredDb);
    expect(verifyPayloads(restoredDb).valid).toBe(true);
    expect(ingestEventIndexes(restoredDb).some((idx) => idx.columns.includes("event_json"))).toBe(false);
    expect(await (await createSessionsRoute(restoredDb).request("/v1/sessions/s-trig/tool-calls")).json()).toEqual(beforeToolCalls);

    // Custom trigger fires on new insert
    await postJson(app, "/v1/ingest", {
      events: [{ type: "message", session_id: "s-trig", message_id: "m-new", role: "user", content: "hi", created_at: "2026-08-01T00:00:01Z" }],
    });
    expect((db.query("SELECT COUNT(*) AS c FROM custom_audit").get() as { c: number }).c).toBe(1);

    // Inline rollback works (proves payload_update_ingest_events_event_json trigger fired and deleted payload_refs!)
    const inlined = inlinePayloads(db);
    expect(inlined).toMatchObject({ complete: true, enabled: false });
    expect(verifyPayloads(db)).toMatchObject({ valid: true, references: 0, enabled: false });
    const restoredJson = db.query("SELECT event_json FROM ingest_events WHERE event_key = 'tool:s-trig:c-1'").get() as { event_json: string };
    expect(JSON.parse(restoredJson.event_json).output_text).toBe(bigText);

    // Delete trigger fires and cleans up payload_refs when deleting a row on restoredDb
    const extId = (restoredDb.query("SELECT id FROM ingest_events WHERE event_key = 'tool:s-trig:c-1'").get() as { id: number }).id;
    restoredDb.query("DELETE FROM ingest_events WHERE id = ?").run(extId);
    expect(restoredDb.query("SELECT 1 FROM payload_refs WHERE table_name='ingest_events' AND row_id=?").get(String(extId))).toBeNull();
    expect(verifyPayloads(restoredDb).valid).toBe(true);
  });

  it("stays compatible with legacy app reading/writing and repairs post-compaction NULL hashes on re-run", async () => {
    const { db, app } = createFixture({ withPayloadCatalog: false });
    await postJson(app, "/v1/ingest", {
      events: [
        { type: "session.created", session_id: "s-compat", agent: "opencode", title: "legacy-ok" },
        { type: "turn.completed", session_id: "s-compat", turn_id: "t-1", model: "gpt-5", provider: "openai", input_tokens: 10, output_tokens: 5, total_tokens: 15, duration_ms: 10, cost_usd: 0.001, created_at: START },
      ],
    });
    expect(compactEventIndex(db).compacted).toBe(true);

    // Simulate legacy pre-event_hash app startup (SCHEMA_SQL) + reads + INSERT without event_hash
    db.exec(SCHEMA_SQL);
    const legacyEvent = { type: "message", session_id: "s-compat", message_id: "m-old", role: "user", content: "from old app", created_at: START };
    const legacyJson = JSON.stringify(legacyEvent);
    db.query("INSERT OR IGNORE INTO ingest_events (source, event_key, session_id, trace_id, span_id, linked_session, event_json) VALUES (?, ?, ?, NULL, NULL, NULL, ?)")
      .run("native", "message:m-old", "s-compat", legacyJson);
    // Also simulate old app inserting a duplicate of an already-hashed row with NULL event_hash
    const existingRow = db.query("SELECT event_key, event_json FROM ingest_events WHERE event_key = 'turn:t-1'").get() as { event_key: string; event_json: string };
    db.query("INSERT OR IGNORE INTO ingest_events (source, event_key, session_id, trace_id, span_id, linked_session, event_json) VALUES (?, ?, ?, NULL, NULL, NULL, ?)")
      .run("native", existingRow.event_key, "s-compat", existingRow.event_json);

    // New app deduplicates against the NULL-hash row written by old app
    expect((await postJson(app, "/v1/ingest", { events: [legacyEvent] })).errors).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS c FROM ingest_events WHERE event_key = 'message:m-old'").get()).toEqual({ c: 1 });

    // Re-running compactEventIndex takes non-rebuild path to backfill NULL hash & deduplicate
    const repair = compactEventIndex(db);
    expect(repair).toMatchObject({ compacted: true, skipped: false, hashed: 1, deduplicated: 1 });
    expect(db.query("SELECT COUNT(*) AS c FROM ingest_events WHERE event_hash IS NULL OR event_hash = ''").get()).toEqual({ c: 0 });
    expect(compactEventIndex(db)).toMatchObject({ compacted: false, skipped: true });
  });

  it("fails closed and rolls back atomically on mismatched externalized payload hash", async () => {
    const { db, app } = createFixture({ withPayloadCatalog: true });
    await postJson(app, "/v1/ingest", {
      events: [{ type: "tool.result", session_id: "s-bad", call_id: "c-bad", tool_name: "read", output_text: "损坏校验".repeat(2500), duration_ms: 1, created_at: "2026-06-01T00:00:00Z" }],
    });
    expect(migratePayloads(db).complete).toBe(true);
    // Corrupt event_hash so it disagrees with payload_refs.hash
    db.query("UPDATE ingest_events SET event_hash = ? WHERE event_key = 'tool:s-bad:c-bad'").run("0".repeat(64));

    expect(() => compactEventIndex(db)).toThrow(/Mismatched event_hash/);
    // Full rollback: original index still present, no temp table left behind
    expect(ingestEventIndexes(db).some((idx) => idx.columns.includes("event_json"))).toBe(true);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'ingest_events__compact_tmp'").get()).toBeNull();

    // Also verify normal message mentioning _runmark_payload_hash in content does NOT false-positive
    const { db: db2 } = createFixture({ withPayloadCatalog: false });
    const msg = { type: "message", session_id: "s-ok", message_id: "m-1", role: "user", content: 'discussing "_runmark_payload_hash" field', created_at: START };
    db2.query("INSERT INTO ingest_events (id, source, event_key, session_id, event_json) VALUES (1, 'native', 'message:m-1', 's-ok', ?)").run(JSON.stringify(msg));
    expect(compactEventIndex(db2)).toEqual({ compacted: true, skipped: false, rows: 1, hashed: 1, deduplicated: 0 });
  });

  it("handles concurrent multi-process duplicate retries safely on compacted DB with externalized payloads", async () => {
    const { root, path, db } = createFixture({ withPayloadCatalog: true });
    initializePayloadStorage(db, true);
    expect(compactEventIndex(db).compacted).toBe(true);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    const workerScript = join(root, "worker.ts");
    const ingestPath = resolve(import.meta.dir, "../src/services/ingest.ts");
    const costPath = resolve(import.meta.dir, "../src/services/cost.ts");
    const sharedPath = resolve(import.meta.dir, "../../shared/src/index.ts");
    writeFileSync(workerScript, `
      import { Database } from "bun:sqlite";
      import { DEFAULT_PRICING } from ${JSON.stringify(sharedPath)};
      import { ingestService } from ${JSON.stringify(ingestPath)};
      import { costService } from ${JSON.stringify(costPath)};

      costService.setPricing(DEFAULT_PRICING);
      const [dbPath, workerId] = process.argv.slice(2);
      const db = new Database(dbPath);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000;");
      const sharedLarge = "并发重试大载荷".repeat(2000);
      const events = [
        { type: "session.created", session_id: "ses-race", agent: "opencode", title: "race" },
        { type: "turn.completed", session_id: "ses-race", turn_id: "turn-shared", message_id: "msg-shared", model: "gpt-5", provider: "openai", input_tokens: 50, output_tokens: 10, total_tokens: 60, duration_ms: 20, cost_usd: 0.01, created_at: "2026-10-01T00:00:00Z" },
        { type: "tool.result", session_id: "ses-race", call_id: "call-shared", tool_name: "read", output_text: sharedLarge, duration_ms: 5, created_at: "2026-10-01T00:00:00Z" },
        { type: "message", session_id: "ses-race", message_id: "msg-worker-" + workerId, role: "user", content: "from worker " + workerId, created_at: "2026-10-01T00:00:01Z" },
      ];
      try {
        for (let round = 0; round < 3; round++) {
          const res = ingestService.ingestBatch(db, events as any, "native");
          if (res.errors.length) {
            console.error(JSON.stringify(res.errors));
            process.exit(2);
          }
        }
      } finally {
        db.close();
      }
    `);

    const workers = Array.from({ length: 4 }, (_, i) =>
      Bun.spawn([process.execPath, workerScript, path, String(i)], {
        cwd: resolve(import.meta.dir, "../../.."),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const exits = await Promise.all(workers.map(async (proc) => ({
      code: await proc.exited,
      err: await new Response(proc.stderr).text(),
    })));
    for (const exit of exits) expect(exit.code, exit.err).toBe(0);

    // 3 shared events (session.created, turn.completed, tool.result) + 4 distinct worker messages = 7 rows total
    expect(db.query("SELECT COUNT(*) AS c FROM ingest_events").get()).toEqual({ c: 7 });
    expect(db.query("SELECT COUNT(*) AS c FROM turns WHERE session_id='ses-race'").get()).toEqual({ c: 1 });
    expect(db.query("SELECT COUNT(*) AS c FROM tool_calls WHERE session_id='ses-race'").get()).toEqual({ c: 1 });
    expect(db.query("SELECT COUNT(*) AS c FROM messages WHERE session_id='ses-race'").get()).toEqual({ c: 4 });
    expect(verifyPayloads(db)).toMatchObject({ valid: true, references: 2 });
  }, 20000);

  it("compacts more than one batch (>1000 rows) preserving all IDs and keeps OTLP query plans indexed", async () => {
    const { db, app } = createFixture({ withPayloadCatalog: true });
    // Insert 1250 rows across multiple batches (including id=0 and non-contiguous gaps)
    db.transaction(() => {
      const insert = db.query("INSERT INTO ingest_events (id, source, event_key, session_id, event_json, event_hash) VALUES (?, ?, ?, ?, ?, NULL)");
      for (let i = 0; i < 1250; i++) {
        const id = i === 0 ? 0 : i * 2;
        const payload = JSON.stringify({ type: "message", session_id: "ses-bulk", message_id: `m-${i}`, role: "user", content: `msg-${i}`, created_at: START });
        insert.run(id, "native", `message:m-${i}`, "ses-bulk", payload);
      }
    })();

    const res = compactEventIndex(db);
    expect(res).toEqual({ compacted: true, skipped: false, rows: 1250, hashed: 1250, deduplicated: 0 });
    expect(db.query("SELECT MIN(id) AS minId, MAX(id) AS maxId, COUNT(*) AS c FROM ingest_events").get()).toEqual({
      minId: 0,
      maxId: 2498,
      c: 1250,
    });
    expect(db.query("SELECT COUNT(*) AS c FROM ingest_events WHERE event_hash IS NULL OR event_hash = ''").get()).toEqual({ c: 0 });

    // Verify OTLP/provenance queries remain fully indexed after compaction (no table scans)
    await postJson(app, "/v1/traces", otlpPayload([generationSpan()]));
    const sid = "ses-plan-check";
    await postJson(app, "/v1/ingest", {
      events: [
        { type: "session.created", session_id: sid, agent: "opencode" },
        { type: "message", session_id: sid, message_id: "u1", role: "user", content: "hi", created_at: START },
        { type: "turn.completed", session_id: sid, turn_id: "t1", message_id: "t1", model: "gpt-5", provider: "openai", input_tokens: 10, output_tokens: 5, total_tokens: 15, duration_ms: 10, cost_usd: 0.01, created_at: START },
      ],
    });
    const prepare = db.query.bind(db);
    const queries = new Set<string>();
    Object.defineProperty(db, "query", {
      value: (sql: string) => {
        if (/ingest_events|native_sessions/.test(sql) && /^(SELECT|WITH)/.test(sql.trim()) && !/LIMIT 1$/.test(sql)) queries.add(sql);
        return prepare(sql);
      },
    });
    const nextRes = await postJson(app, "/v1/ingest", {
      events: [{ type: "turn.completed", session_id: sid, turn_id: "t2", message_id: "t2", model: "gpt-5", provider: "openai", input_tokens: 10, output_tokens: 5, total_tokens: 15, duration_ms: 10, cost_usd: 0.01, created_at: END }],
    });
    expect(nextRes).toMatchObject({ ingested: 1, errors: [] });
    const plans = [...queries].flatMap((sql) => {
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql.replace(/\$\w+/g, "?")}`);
      return (plan.all(...Array(plan.paramsCount).fill(sid)) as Array<{ detail: string }>).map((row) => row.detail);
    });
    expect(plans.some((p) => p.includes("idx_ingest_events_session"))).toBe(true);
    expect(plans.filter((p) => /SCAN (n|native_sessions|ingest_events|e)\b|SEARCH (ingest_events|e) .*\(source=\?\)$/.test(p))).toEqual([]);
  });

  it("handles concurrent OTLP retries across processes without duplicate turns or ingest_events", async () => {
    const { root, path, db } = createFixture({ withPayloadCatalog: false });
    expect(compactEventIndex(db).compacted).toBe(true);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    const workerScript = join(root, "otlp-worker.ts");
    const ingestPath = resolve(import.meta.dir, "../src/services/ingest.ts");
    const otlpPath = resolve(import.meta.dir, "../src/services/otlp.ts");
    const costPath = resolve(import.meta.dir, "../src/services/cost.ts");
    const sharedPath = resolve(import.meta.dir, "../../shared/src/index.ts");
    writeFileSync(workerScript, `
      import { Database } from "bun:sqlite";
      import { DEFAULT_PRICING } from ${JSON.stringify(sharedPath)};
      import { ingestService } from ${JSON.stringify(ingestPath)};
      import { otlpService } from ${JSON.stringify(otlpPath)};
      import { costService } from ${JSON.stringify(costPath)};

      costService.setPricing(DEFAULT_PRICING);
      const [dbPath] = process.argv.slice(2);
      const db = new Database(dbPath);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000;");
      const payload = {
        resourceSpans: [{
          resource: { attributes: [{ key: "service.name", value: { stringValue: "magpie" } }] },
          scopeSpans: [{
            scope: { name: "github.com/yetone/magpie" },
            spans: [{
              traceId: "${"c".repeat(32)}",
              spanId: "${"d".repeat(16)}",
              name: "chat gpt-5",
              kind: 3,
              startTimeUnixNano: "${ns(START)}",
              endTimeUnixNano: "${ns(END)}",
              attributes: [
                { key: "gen_ai.provider.name", value: { stringValue: "openai" } },
                { key: "gen_ai.request.model", value: { stringValue: "gpt-5" } },
                { key: "magpie.agent", value: { stringValue: "opencode" } },
                { key: "langfuse.session.id", value: { stringValue: "ses-otlp-race" } },
                { key: "langfuse.observation.type", value: { stringValue: "generation" } },
                { key: "gen_ai.usage.input_tokens", value: { intValue: "100" } },
                { key: "gen_ai.usage.output_tokens", value: { intValue: "30" } },
              ],
              status: { code: 0 },
            }],
          }],
        }],
      };
      try {
        const events = otlpService.spansToIngestEvents(payload);
        for (let i = 0; i < 3; i++) {
          const res = ingestService.ingestBatch(db, events, "otlp");
          if (res.errors.length) {
            console.error(JSON.stringify(res.errors));
            process.exit(2);
          }
        }
      } finally {
        db.close();
      }
    `);

    const workers = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, workerScript, path], {
        cwd: resolve(import.meta.dir, "../../.."),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const exits = await Promise.all(workers.map(async (proc) => ({
      code: await proc.exited,
      err: await new Response(proc.stderr).text(),
    })));
    for (const exit of exits) expect(exit.code, exit.err).toBe(0);

    // 1 session.created + 1 turn.completed = 2 ingest_events rows total
    expect(db.query("SELECT COUNT(*) AS c FROM ingest_events").get()).toEqual({ c: 2 });
    expect(db.query("SELECT COUNT(*) AS c FROM turns WHERE session_id='ses-otlp-race'").get()).toEqual({ c: 1 });
    expect(db.query("SELECT total_tokens, request_count FROM sessions WHERE id='ses-otlp-race'").get()).toEqual({
      total_tokens: 130,
      request_count: 1,
    });
  }, 20000);
});
