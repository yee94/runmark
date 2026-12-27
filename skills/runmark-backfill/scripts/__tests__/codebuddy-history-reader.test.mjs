import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { rebuildCodeBuddyHistory } from "../codebuddy-history-reader.mjs";
import { iso } from "../check.mjs";

const util = { iso, safeJson: (s) => { try { return JSON.parse(s); } catch { return null; } } };

function fixture(t, withUsage = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "runmark-codebuddy-history-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "Library/Application Support/CodeBuddyExtension/Data/default/CodeBuddyIDE",
    Buffer.from("/repo").toString("base64"), "history", "workspace-hash");
  const dir = path.join(root, "conversation-id");
  fs.mkdirSync(path.join(dir, "messages"), { recursive: true });
  fs.writeFileSync(path.join(root, "index.json"), JSON.stringify({ conversations: [{
    id: "conversation-id", name: "测试会话", createdAt: "2026-06-01T00:00:00Z", lastMessageAt: "2026-06-01T00:01:00Z",
  }] }));
  const request = { id: "request-id", state: "complete", messages: ["u1", "a1"] };
  if (withUsage) request.usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 };
  fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({
    messages: [{ id: "u1", role: "user" }, { id: "a1", role: "assistant" }, { id: "missing-file", role: "assistant" }],
    requests: [request, request],
  }));
  for (const [id, role, content] of [["u1", "user", "做事"], ["a1", "assistant", [{ type: "text", text: "完成" }]]]) {
    fs.writeFileSync(path.join(dir, "messages", id + ".json"), JSON.stringify({
      id, role, message: JSON.stringify({ role, content }), extra: JSON.stringify({ requestId: "request-id", modelId: "native-model" }),
    }));
  }
  return { home, file: path.join(dir, "index.json") };
}

test("CodeBuddy history：读取嵌套 JSON 消息，按 request 去重并保留原生会话 ID", (t) => {
  const { file } = fixture(t);
  const events = rebuildCodeBuddyHistory(file, fs, util);
  const head = events.find((e) => e.type === "session.created");
  assert.equal(head.session_id, "conversation-id");
  assert.equal(head.title, "测试会话");
  assert.equal(head.directory, "/repo");
  assert.deepEqual(events.filter((e) => e.type === "message").map((e) => [e.message_id, e.role, e.content]), [
    ["u1", "user", "做事"], ["a1", "assistant", "完成"],
  ]);
  const turns = events.filter((e) => e.type === "turn.completed");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turn_id, "request-id");
  assert.equal(turns[0].input_tokens, 100);
  assert.equal(turns[0].output_tokens, 20);
  assert.equal(turns[0].total_tokens, 120);
  assert.equal(turns[0].model, "native-model");
  assert.equal(events.find((e) => e.type === "session.idle").request_count, 1);
});

test("CodeBuddy history：无 usage 的消息会话仍参与 check 与 compensate，不造 turn", (t) => {
  const { home, file } = fixture(t, false);
  const events = rebuildCodeBuddyHistory(file, fs, util);
  assert.equal(events.filter((e) => e.type === "turn.completed").length, 0);
  const env = { ...process.env, HOME: home };
  const checkUrl = new URL("../check.mjs", import.meta.url).href;
  const checked = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { runCheck } from ${JSON.stringify(checkUrl)};
    globalThis.fetch = async () => Response.json([]);
    console.log(JSON.stringify(await runCheck({ source: "codebuddy-ext", cfg: { endpoint: "http://fixture", apiKey: "fixture" } })));
  `], { env, encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout).missing_ids, ["conversation-id"]);
  const replay = spawnSync(process.execPath, [new URL("../compensate.mjs", import.meta.url).pathname,
    "--source", "codebuddy-ext", "--all-local", "--dry-run"], { env, encoding: "utf8" });
  assert.equal(replay.status, 0, replay.stderr);
  assert.match(replay.stderr, /待处理 1 个会话/);
  assert.ok(JSON.parse(replay.stdout).some((e) => e.type === "message"));
});

test("CodeBuddy history：直挂与工作区 history 副本去重，并支持会话和日期筛选", (t) => {
  const { home, file } = fixture(t);
  const ide = path.join(home, "Library/Application Support/CodeBuddyExtension/Data/default/CodeBuddyIDE");
  fs.cpSync(path.resolve(file, "../.."), path.join(ide, "history", "another-hash"), { recursive: true });
  const checkUrl = new URL("../check.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { loadCodeBuddyHistory } from ${JSON.stringify(checkUrl)};
    console.log(JSON.stringify([
      loadCodeBuddyHistory({}).sessions.map((s) => s.id),
      loadCodeBuddyHistory({ session: "other" }).sessions,
      loadCodeBuddyHistory({ startDate: "2026-07-01" }).sessions,
    ]));
  `], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [["conversation-id"], [], []]);
});
