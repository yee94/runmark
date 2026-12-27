import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebuildCodexRollout } from "../codex-reader.mjs";

const fs = {
  readFileSync: (p, enc) => readFileSync(p, enc),
};
const util = {
  safeJson: (line) => {
    try { return JSON.parse(line); } catch { return null; }
  },
  iso: (v) => (Number.isFinite(v) ? new Date(v).toISOString() : null),
};

function writeRollout(rows) {
  const dir = mkdtempSync(join(tmpdir(), "codex-test-"));
  const file = join(dir, "rollout.jsonl");
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

const T = (s) => `2026-06-01T00:00:${String(s).padStart(2, "0")}.000Z`;

describe("codex rollout 重建", () => {
  it("按 turn 产出 turn.completed，token 取增量且 input 扣除 cache", () => {
    const file = writeRollout([
      { timestamp: T(0), type: "session_meta", payload: { id: "codex-s1", cwd: "/repo" } },
      { timestamp: T(1), type: "turn_context", payload: { turn_id: "t1", model: "gpt-5-codex" } },
      // 累计快照：input 1000（含 cached 600）, output 50
      { timestamp: T(2), type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 },
      } } },
      { timestamp: T(3), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "text", text: "done t1" }] } },
      { timestamp: T(4), type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } },
      // 第二个 turn：累计继续增长
      { timestamp: T(5), type: "turn_context", payload: { turn_id: "t2", model: "gpt-5-codex" } },
      { timestamp: T(6), type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: 3000, cached_input_tokens: 2600, output_tokens: 150, total_tokens: 3150 },
      } } },
      { timestamp: T(7), type: "event_msg", payload: { type: "task_complete", turn_id: "t2" } },
    ]);

    const events = rebuildCodexRollout(file, fs, util);
    const created = events.find((e) => e.type === "session.created");
    assert.equal(created.session_id, "codex-s1");
    assert.equal(created.agent, "codex");
    assert.equal(created.directory, "/repo");

    const turns = events.filter((e) => e.type === "turn.completed");
    assert.equal(turns.length, 2);

    // t1: 首个 token_count 视为该 turn 全量增量
    assert.equal(turns[0].input_tokens, 400); // 1000 - 600
    assert.equal(turns[0].cache_read_tokens, 600);
    assert.equal(turns[0].output_tokens, 50);
    assert.equal(turns[0].total_tokens, 1050);

    // t2: 累计差 2000 input（含 2000 cached），output +100
    assert.equal(turns[1].input_tokens, 0); // 2000 - 2000
    assert.equal(turns[1].cache_read_tokens, 2000);
    assert.equal(turns[1].output_tokens, 100);
    assert.equal(turns[1].total_tokens, 2100);
  });

  it("assistant 消息与工具结果挂到对应 turn", () => {
    const file = writeRollout([
      { timestamp: T(0), type: "session_meta", payload: { id: "codex-s2" } },
      { timestamp: T(1), type: "turn_context", payload: { turn_id: "t1", model: "gpt-5-codex" } },
      { timestamp: T(2), type: "response_item", payload: { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" } },
      { timestamp: T(3), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "ok" } },
      { timestamp: T(4), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "text", text: "全部完成" }] } },
      { timestamp: T(5), type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      } } },
    ]);

    const events = rebuildCodexRollout(file, fs, util);
    const tool = events.find((e) => e.type === "tool.result");
    assert.equal(tool?.tool_name, "shell");
    assert.equal(tool?.call_id, "c1");
    assert.equal(tool?.turn_id, "t1");
    assert.equal(tool?.output_text, "ok");

    const msg = events.find((e) => e.type === "message");
    assert.equal(msg?.role, "assistant");
    assert.equal(msg?.content, "全部完成");
    assert.equal(msg?.session_id, "codex-s2");
  });

  it("无 token 的 rollout 只产出 session.created（不产生脏 turn）", () => {
    const file = writeRollout([
      { timestamp: T(0), type: "session_meta", payload: { id: "codex-s3" } },
      { timestamp: T(1), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "text", text: "hi" }] } },
    ]);
    const events = rebuildCodexRollout(file, fs, util);
    assert.equal(events.filter((e) => e.type === "turn.completed").length, 0);
    assert.equal(events[0].type, "session.created");
  });

  it("损坏行不影响整体解析", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-test-"));
    const file = join(dir, "rollout.jsonl");
    writeFileSync(file, [
      JSON.stringify({ timestamp: T(0), type: "session_meta", payload: { id: "codex-s4" } }),
      "{not json",
      JSON.stringify({ timestamp: T(1), type: "turn_context", payload: { turn_id: "t1", model: "m" } }),
      JSON.stringify({ timestamp: T(2), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } } }),
    ].join("\n") + "\n");
    const events = rebuildCodexRollout(file, fs, util);
    assert.equal(events.filter((e) => e.type === "turn.completed").length, 1);
  });
});
