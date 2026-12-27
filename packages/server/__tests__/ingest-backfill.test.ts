import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/db/schema";
import { ingestService } from "../src/services/ingest";
import { createIngestRoute } from "../src/routes/ingest";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
  return db;
}

describe("ingest history backfill contract", () => {
  it("adopts started_at on session.created and only rolls started_at earlier", () => {
    const db = makeDb();
    ingestService.ingestBatch(db, [
      {
        type: "session.created",
        session_id: "s-hist",
        agent: "opencode",
        started_at: "2026-06-10T08:00:00.000Z",
      },
    ]);
    let row = db.query("SELECT started_at FROM sessions WHERE id = 's-hist'").get() as { started_at: string };
    expect(row.started_at).toBe("2026-06-10T08:00:00.000Z");

    // 更晚的 started_at 不应覆盖
    ingestService.ingestBatch(db, [
      {
        type: "session.updated",
        session_id: "s-hist",
        agent: "opencode",
        started_at: "2026-07-01T00:00:00.000Z",
      },
    ]);
    row = db.query("SELECT started_at FROM sessions WHERE id = 's-hist'").get() as { started_at: string };
    expect(row.started_at).toBe("2026-06-10T08:00:00.000Z");

    // 更早的 started_at 可以回拨
    ingestService.ingestBatch(db, [
      {
        type: "session.updated",
        session_id: "s-hist",
        agent: "opencode",
        started_at: "2026-06-01T00:00:00.000Z",
      },
    ]);
    row = db.query("SELECT started_at FROM sessions WHERE id = 's-hist'").get() as { started_at: string };
    expect(row.started_at).toBe("2026-06-01T00:00:00.000Z");
  });

  it("keeps ended_at and request_count monotonic on session.idle replay", () => {
    const db = makeDb();
    ingestService.ingestBatch(db, [
      { type: "session.created", session_id: "s-mono", agent: "opencode", started_at: "2026-06-01T00:00:00.000Z" },
      { type: "session.idle", session_id: "s-mono", agent: "opencode", ended_at: "2026-06-02T12:00:00.000Z", request_count: 5 },
      { type: "session.idle", session_id: "s-mono", agent: "opencode", ended_at: "2026-06-02T08:00:00.000Z", request_count: 2 },
    ]);
    const row = db.query("SELECT ended_at, request_count FROM sessions WHERE id = 's-mono'").get() as { ended_at: string; request_count: number };
    expect(row.ended_at).toBe("2026-06-02T12:00:00.000Z");
    expect(row.request_count).toBe(5);
  });

  it("skips onIngested callback when skip_agents=true in body or query", async () => {
    const db = makeDb();
    let callbackCount = 0;
    const app = createIngestRoute(db, undefined, () => { callbackCount += 1; });

    const payload = {
      events: [{ type: "session.created", session_id: "s-skip-1", agent: "opencode", started_at: "2026-06-01T00:00:00.000Z" }],
      skip_agents: true,
    };
    const res1 = await app.request("/v1/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(res1.status).toBe(200);
    expect(callbackCount).toBe(0);

    const res2 = await app.request("/v1/ingest?skip_agents=1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [{ type: "session.created", session_id: "s-skip-2", agent: "opencode" }],
      }),
    });
    expect(res2.status).toBe(200);
    expect(callbackCount).toBe(0);

    const res3 = await app.request("/v1/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [{ type: "session.created", session_id: "s-live-1", agent: "opencode" }],
      }),
    });
    expect(res3.status).toBe(200);
    expect(callbackCount).toBe(1);
  });
});
