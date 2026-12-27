import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app";

const publicDir = join(import.meta.dir, "../public");

describe("favicon assets", () => {
  const { app } = createApp({
    port: 0,
    apiKey: "test-key",
    extraApiKeys: [],
    dbPath: ":memory:",
    publicDir,
    publicDashboard: false,
    debug: false,
    logFile: "/dev/null",
    cursorSyncEnabled: false,
    cursorSyncIntervalMs: 300_000,
    cursorCookieKey: "",
    cursorCryptoKey: "",
    llmApiKey: "",
    agentAutoRunEnabled: false,
    updateCheckUrl: "",
  });

  it("serves favicon.ico and apple-touch-icon.png with explicit content types", async () => {
    const ico = await app.request("/favicon.ico");
    expect(ico.status).toBe(200);
    expect(ico.headers.get("content-type")).toBe("image/x-icon");
    expect((await ico.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const apple = await app.request("/apple-touch-icon.png");
    expect(apple.status).toBe(200);
    expect(apple.headers.get("content-type")).toBe("image/png");
    expect((await apple.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("wires relative paths in dashboard pages and switches favicon on Yuri board", () => {
    const indexHtml = readFileSync(join(publicDir, "index.html"), "utf8");
    const legacyHtml = readFileSync(join(publicDir, "legacy/index.html"), "utf8");
    const projectsHtml = readFileSync(join(publicDir, "projects/index.html"), "utf8");
    const boardJs = readFileSync(join(publicDir, "projects/board.js"), "utf8");

    expect(indexHtml).toContain('href="./favicon.ico"');
    expect(indexHtml).toContain('href="./apple-touch-icon.png"');
    expect(legacyHtml).toContain('href="../favicon.ico"');
    expect(legacyHtml).toContain('href="../apple-touch-icon.png"');
    expect(projectsHtml).toContain('href="/favicon.ico"');
    expect(projectsHtml).toContain('href="/apple-touch-icon.png"');
    expect(boardJs).toContain("/projects/yuri/icon.webp");
  });
});
