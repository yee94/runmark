import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rebuildGrokSession } from "../grok-reader.mjs";
import { rebuildAntigravityTranscript } from "../antigravity-reader.mjs";
import { rebuildCodexRollout } from "../codex-reader.mjs";
import { rebuildClaudeFile } from "../check.mjs";
import { postBatch } from "../compensate.mjs";

const util = {
  safeJson: (line) => { try { return JSON.parse(line); } catch { return null; } },
  iso: (v) => {
    if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
    if (typeof v === "string") {
      const ms = Date.parse(v);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    }
    return null;
  },
};

describe("Grok Build & Antigravity & Codex/Claude 对齐回归", () => {
  it("Grok Build：按 plugin-grok 同口径重建会话、消息、turn 与原生 costUsdTicks", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sessDir = path.join(root, "%2Ftmp%2Frepo", "grok-s1");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(path.join(sessDir, "summary.json"), JSON.stringify({
      title: "修复 Grok 补账",
      model: "grok-4.5",
      directory: "/tmp/repo",
    }));
    fs.writeFileSync(path.join(sessDir, "chat_history.jsonl"), [
      JSON.stringify({ type: "user", content: "排查问题", timestamp: "2026-06-01T00:00:01.000Z" }),
      JSON.stringify({ type: "assistant", content: "已定位", model_id: "grok-4.5", timestamp: "2026-06-01T00:00:05.000Z" }),
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(sessDir, "updates.jsonl"), [
      JSON.stringify({
        timestamp: "2026-06-01T00:00:06.000Z",
        params: {
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "p-1",
            usage: {
              inputTokens: 1000,
              cachedReadTokens: 400,
              outputTokens: 200,
              reasoningTokens: 50,
              totalTokens: 1250,
              costUsdTicks: 12_500_000,
              modelId: "grok-4.5",
            },
          },
        },
      }),
    ].join("\n") + "\n");

    const events = rebuildGrokSession(sessDir, fs, util);
    assert.equal(events[0].agent, "grok");
    assert.equal(events[0].provider, "xai");
    assert.equal(events[0].started_at, "2026-06-01T00:00:01.000Z");
    const turn = events.find((e) => e.type === "turn.completed");
    assert.ok(turn);
    assert.equal(turn.turn_id, "grok-turn-grok-s1-p-1");
    assert.equal(turn.provider, "xai");
    assert.equal(turn.input_tokens, 600);
    assert.equal(turn.cache_read_tokens, 400);
    assert.equal(turn.cost_usd, 0.0125);
    assert.equal(events.filter((e) => e.type === "message").length, 2);
    assert.equal(events.find((e) => e.type === "session.idle")?.request_count, 1);
  });

  it("Antigravity：按 plugin-antigravity 同口径重建 antigravity:<uuid>、消息与 turn", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const uuid = "11111111-2222-3333-4444-555555555555";
    const logsDir = path.join(root, uuid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const file = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(file, [
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\n分析 PR\n</USER_REQUEST>",
        created_at: "2026-06-02T01:00:00.000Z",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-3-pro",
        content: "已完成分析",
        input_tokens: 800,
        output_tokens: 120,
        cache_read_tokens: 200,
        created_at: "2026-06-02T01:00:05.000Z",
      }),
    ].join("\n") + "\n");

    const events = rebuildAntigravityTranscript(file, fs, util);
    assert.equal(events[0].session_id, `antigravity:${uuid}`);
    assert.equal(events[0].agent, "antigravity");
    const userMsg = events.find((e) => e.type === "message" && e.role === "user");
    assert.equal(userMsg?.message_id, `antigravity:${uuid}:user:1`);
    assert.equal(userMsg?.content, "分析 PR");
    assert.equal(userMsg?.dedupe_by_content, false);
    const turn = events.find((e) => e.type === "turn.completed");
    assert.equal(turn?.turn_id, `antigravity:${uuid}:turn:2`);
    assert.equal(turn?.provider, "google");
    assert.equal(turn?.total_tokens, 1120);
  });

  it("Codex：包含用户消息、fast 档位模型名、openai provider 与 session.idle", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-align-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "rollout-1.jsonl");
    fs.writeFileSync(file, [
      JSON.stringify({ timestamp: "2026-06-03T00:00:00.000Z", type: "session_meta", payload: { id: "cx-1", cwd: "/repo" } }),
      JSON.stringify({ timestamp: "2026-06-03T00:00:01.000Z", type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-5.4", service_tier: "fast" } } }),
      JSON.stringify({ timestamp: "2026-06-03T00:00:02.000Z", type: "turn_context", payload: { turn_id: "t1", model: "gpt-5.4" } }),
      JSON.stringify({ timestamp: "2026-06-03T00:00:03.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "帮我修 bug" }] } }),
      JSON.stringify({ timestamp: "2026-06-03T00:00:04.000Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 80 } } } }),
      JSON.stringify({ timestamp: "2026-06-03T00:00:05.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "修好了" }] } }),
    ].join("\n") + "\n");

    const events = rebuildCodexRollout(file, fs, util);
    const userMsg = events.find((e) => e.type === "message" && e.role === "user");
    const asstMsg = events.find((e) => e.type === "message" && e.role === "assistant");
    const turn = events.find((e) => e.type === "turn.completed");
    const idle = events.find((e) => e.type === "session.idle");
    assert.equal(userMsg?.content, "帮我修 bug");
    assert.equal(asstMsg?.message_id, "t1-assistant-1");
    assert.equal(turn?.model, "gpt-5.4-fast");
    assert.equal(turn?.provider, "openai");
    assert.equal(idle?.request_count, 1);
  });

  it("Claude 系：按模型推断真实 provider，不再硬编码成 agent 名", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-prov-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "s-claude.jsonl");
    fs.writeFileSync(file, [
      JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-06-04T00:00:00.000Z", message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-06-04T00:00:02.000Z", message: { id: "msg-1", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 100, output_tokens: 50 } } }),
    ].join("\n") + "\n");

    const rebuilt = rebuildClaudeFile(file, "workbuddy", "/repo");
    const turn = rebuilt.events.find((e) => e.type === "turn.completed");
    assert.equal(turn?.provider, "anthropic");
  });

  it("compensate postBatch 默认携带 skip_agents: true 防止触发实时 Agent 风暴", async () => {
    const bodies = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return Response.json({ ingested: 1, errors: [] });
    };
    try {
      await postBatch({ endpoint: "http://fixture", apiKey: "k" }, [{ type: "session.created", session_id: "s1", agent: "opencode" }]);
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].skip_agents, true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
