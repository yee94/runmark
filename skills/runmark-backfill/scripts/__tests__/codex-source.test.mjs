import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

test("Codex：check 深度差集与 compensate 使用同一个本地 rollout", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "runmark-codex-source-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".codex/sessions/2026/06/01");
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    { type: "session_meta", payload: { id: "codex-fixture", cwd: "/repo" } },
    { type: "turn_context", payload: { turn_id: "turn-fixture", model: "test-model" } },
    { type: "response_item", payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "text", text: "done" }] } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20 } } } },
  ].map((r) => ({ timestamp: "2026-06-01T00:00:00Z", ...r }));
  fs.writeFileSync(path.join(dir, "rollout-codex-fixture.jsonl"), rows.map(JSON.stringify).join("\n"));
  const env = { ...process.env, HOME: home };
  const checkUrl = new URL("../check.mjs", import.meta.url).href;
  const check = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { runCheck } from ${JSON.stringify(checkUrl)};
    globalThis.fetch = async (url) => Response.json(url.includes("?limit=") ? [{ id: "codex-fixture" }] : { turns: [], messages: [] });
    const report = await runCheck({ source: "codex", deep: true, cfg: { endpoint: "http://fixture", apiKey: "fixture" } });
    console.log(JSON.stringify(report));
  `], { env, encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  const report = JSON.parse(check.stdout);
  assert.deepEqual(report.partial_details["codex-fixture"].missing_turn_ids, ["turn-fixture"]);
  assert.deepEqual(report.partial_details["codex-fixture"].missing_message_ids, ["a1"]);
  const compensate = spawnSync(process.execPath, [new URL("../compensate.mjs", import.meta.url).pathname,
    "--source", "codex", "--session", "codex-fixture", "--dry-run"], { env, encoding: "utf8" });
  assert.equal(compensate.status, 0, compensate.stderr);
  assert.match(compensate.stderr, /turns=1/);
  assert.ok(JSON.parse(compensate.stdout).some((e) => e.session_id === "codex-fixture"));
});
