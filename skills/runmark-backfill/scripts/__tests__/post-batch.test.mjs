/**
 * compensate.mjs 分块发送单测：node --test skills/agent-tracker-check/scripts/__tests__/*.test.mjs
 * 零依赖；mock globalThis.fetch，不连真实服务端。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { postBatch, splitForSize, MAX_BODY_BYTES } from "../compensate.mjs";

const cfg = { endpoint: "http://x.test", apiKey: "k" };

const ev = (i, extra = {}) => ({ type: "message", session_id: "ses_x", message_id: `m${i}`, role: "assistant", content: "a".repeat(80 * 1024), ...extra });

// 替换 fetch，返回调用记录；handler(bodyText) 返回 status
async function withFetch(handler, fn) {
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, bytes: Buffer.byteLength(init.body), body: init.body });
    const status = handler(init.body);
    return new Response(status === 200 ? JSON.stringify({ errors: [] }) : "too large", { status });
  };
  try { return await fn(calls); } finally { globalThis.fetch = orig; }
}

test("20 个 ~80KB 事件：切成多块、每块 < 768KB、事件不丢", async () => {
  const events = Array.from({ length: 20 }, (_, i) => ev(i));
  const chunks = splitForSize(events, MAX_BODY_BYTES);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.flat().length, 20);
  await withFetch(() => 200, async (calls) => {
    const errors = await postBatch(cfg, events);
    assert.deepEqual(errors, []);
    assert.equal(calls.length, chunks.length);
    const ids = [];
    for (const c of calls) {
      assert.ok(c.bytes < MAX_BODY_BYTES, `body ${c.bytes}`);
      ids.push(...JSON.parse(c.body).events.map((e) => e.message_id));
    }
    assert.deepEqual(ids, events.map((e) => e.message_id));
  });
});

test("单事件 2MB content：截断后发送一次成功", async () => {
  const big = ev(1, { content: "b".repeat(2 * 1024 * 1024), args: { q: "z".repeat(100 * 1024) } });
  await withFetch(() => 200, async (calls) => {
    const errors = await postBatch(cfg, [big]);
    assert.deepEqual(errors, []);
    assert.equal(calls.length, 1);
    const sent = JSON.parse(calls[0].body).events[0];
    assert.ok(sent.content.endsWith("[truncated by compensate]"));
    assert.ok(sent.content.length < 201 * 1024);
    assert.deepEqual(sent.args, { truncated: true });
  });
});

test("某块持续 413：其余块照常、errors 聚合", async () => {
  const events = Array.from({ length: 20 }, (_, i) => ev(i));
  events[10].content = "POISON" + events[10].content;
  const origErr = console.error;
  console.error = () => {};
  try {
    await withFetch((body) => (body.includes("POISON") ? 413 : 200), async (calls) => {
      const errors = await postBatch(cfg, events);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].session_id, "ses_x");
      const okIds = new Set();
      for (const c of calls) if (!c.body.includes("POISON")) for (const e of JSON.parse(c.body).events) okIds.add(e.message_id);
      assert.equal(okIds.size, 19);
      assert.ok(!okIds.has("m10"));
    });
  } finally { console.error = origErr; }
});
