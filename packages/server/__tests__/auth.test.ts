import { describe, it, expect, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionToken } from "../src/auth";
import { createApp } from "../src/app";
import type { ServerConfig } from "../src/config";

const testConfig: ServerConfig = {
  port: 3456,
  apiKey: "test-secret-key",
  dbPath: ":memory:",
  publicDir: "./public",
  publicDashboard: false,
  extraApiKeys: [],
  debug: false,
  logFile: "/tmp/agent-tracker-test.log",
  cursorSyncEnabled: false,
  cursorApiKey: "test-secret-key",
  llmBaseUrl: "https://api.example.com/v1/chat/completions",
  llmApiKey: "ac:test",
  llmModel: "deepseek_v4_flash_code",
  agentThrottleMs: 10 * 60 * 1000,
  agentAutoRunEnabled: false,
  updateEnabled: false,
  updateManifestUrl: "",
  updateScript: "/opt/runmark-updater/update.sh",
  updateStatePath: "/opt/runmark-updater/update-state.json",
};

describe("dashboard auth", () => {
  let app: ReturnType<typeof createApp>["app"];

  beforeEach(() => {
    ({ app } = createApp(testConfig));
  });

  it("GET /v1/stats/summary returns 401 without auth", async () => {
    const res = await app.request("/v1/stats/summary");
    expect(res.status).toBe(401);
  });

  it("POST /auth/login sets cookie and unlocks read API", async () => {
    const loginRes = await app.request("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-secret-key" }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("set-cookie");
    expect(setCookie).toContain("at_session=");

    const statsRes = await app.request("/v1/stats/summary", {
      headers: { Cookie: setCookie!.split(";")[0] },
    });
    expect(statsRes.status).toBe(200);
  });

  it("rejects wrong password", async () => {
    const res = await app.request("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(res.status).toBe(401);
  });

  it("agent run detail and retry require auth", async () => {
    expect((await app.request("/v1/agent-runs/job-1")).status).toBe(401);
    expect((await app.request("/v1/agent-runs/job-1/retry", { method: "POST" })).status).toBe(401);
  });

  it("X-API-Key still works for read API", async () => {
    const res = await app.request("/v1/stats/summary", {
      headers: { "X-API-Key": "test-secret-key" },
    });
    expect(res.status).toBe(200);
  });

  it("publicDashboard skips auth", async () => {
    const { app: publicApp } = createApp({ ...testConfig, publicDashboard: true });
    const res = await publicApp.request("/v1/stats/summary");
    expect(res.status).toBe(200);
  });

  for (const sync of [false, true]) {
    for (const publicDashboard of [false, true]) {
      it(`help context requires admin credentials (sync=${sync}, public=${publicDashboard})`, async () => {
        const directory = mkdtempSync(join(tmpdir(), "runmark-help-"));
        try {
          const { app } = createApp({
            ...testConfig, publicDashboard, extraApiKeys: ["extra"],
            bridge: sync ? { role: "peer", directory } : undefined,
          });
          const request = (headers: Record<string, string>) => app.request("/v1/help/context", { headers });
          const cookie = (key: string) => ({ Cookie: `at_session=${createSessionToken(key)}` });
          for (const headers of [{}, { "X-API-Key": "wrong" }, { "X-API-Key": "extra" }, cookie("extra")]) {
            const res = await request(headers);
            expect(res.status).toBe(401);
            expect(await res.text()).not.toContain(testConfig.apiKey);
          }
          for (const headers of [{ "X-API-Key": testConfig.apiKey }, cookie(testConfig.apiKey)]) {
            const res = await request(headers);
            expect(res.status).toBe(200);
            expect(res.headers.get("Cache-Control")).toBe("no-store");
            expect(await res.json()).toMatchObject({ apiKey: testConfig.apiKey, apiKeyVisible: true });
          }
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      });
    }
  }
});
