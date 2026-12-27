import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rebuildClaudeFile } from "../check.mjs";

const raw = {
  prompt_tokens: 42627, completion_tokens: 318, total_tokens: 42945,
  cache_read_input_tokens: 0, prompt_cache_hit_tokens: 9152,
  prompt_tokens_details: { cached_tokens: 9152 }, completion_tokens_details: { reasoning_tokens: 250 },
};
const camel = {
  inputTokens: 42627, outputTokens: 318, totalTokens: 42945,
  inputTokensDetails: [{ cached_tokens: 9152 }], outputTokensDetails: [{ reasoning_tokens: 250 }],
};

for (const [name, record] of [
  ["providerData.rawUsage OpenAI", { providerData: { rawUsage: raw, usage: camel } }],
  ["顶层 rawUsage", { rawUsage: raw }],
  ["providerData.usage 驼峰", { providerData: { usage: camel } }],
  ["providerData.usage snake", { providerData: { usage: raw } }],
  ["providerData.rawUsage 驼峰", { providerData: { rawUsage: camel } }],
  ["providerData.raw_usage", { providerData: { raw_usage: raw } }],
  ["usage details 对象", { providerData: { usage: { ...camel,
    inputTokensDetails: { cachedTokens: 9152 }, outputTokensDetails: { reasoningTokens: 250 },
  } } }],
]) {
  test(`Claude 系 usage：${name} 扣缓存、拆推理，同响应多行只计一次`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runmark-usage-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "session.jsonl");
    const call = { ...record, type: "function_call", id: "call-row", callId: "call-1", timestamp: "2026-06-01T00:00:01Z" };
    fs.writeFileSync(file, [
      { type: "user", uuid: "u1", timestamp: "2026-06-01T00:00:00Z", message: { role: "user", content: "开始" } },
      call, call,
    ].map(JSON.stringify).join("\n"));
    const session = rebuildClaudeFile(file, "workbuddy", "/repo");
    assert.equal(session.turnCount, 1);
    const turn = session.events.find((e) => e.type === "turn.completed");
    assert.equal(turn.input_tokens, 33475);
    assert.equal(turn.cache_read_tokens, 9152);
    assert.equal(turn.output_tokens, 68);
    assert.equal(turn.reasoning_tokens, 250);
    assert.equal(turn.total_tokens, 42945);
    assert.equal(session.events.find((e) => e.type === "session.idle").request_count, 1);
  });
}

test("Claude 原生 usage：input_tokens 已排除缓存，保持原口径；Codex 风格 cached_input_tokens 需扣除", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runmark-usage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  fs.writeFileSync(file, [
    { type: "assistant", message: { id: "native", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 2 } } },
    { type: "assistant", message: { id: "cached", usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 5 } } },
    { type: "assistant", message: { id: "zero", usage: { input_tokens: 0, output_tokens: 0 } } },
  ].map(JSON.stringify).join("\n"));
  const turns = rebuildClaudeFile(file, "claude", "/repo").events.filter((e) => e.type === "turn.completed");
  assert.deepEqual(turns.map((e) => [e.input_tokens, e.cache_read_tokens, e.total_tokens]), [[10, 100, 117], [40, 60, 105], [0, 0, 0]]);
});
