/**
 * check.mjs 重建语义单测：node --test skills/agent-tracker-check/scripts/__tests__/*.test.mjs
 * 零依赖；用 node:sqlite 在临时目录造 OpenCode 新/旧两代库，不碰本机真实数据。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const DatabaseSync = typeof Bun !== "undefined"
  ? (await import("bun:sqlite")).Database
  : (await import("node:sqlite")).DatabaseSync;
import { rebuildOpenCode2Session, rebuildClaudeFile, loadOpenCode } from "../check.mjs";

const T0 = Date.parse("2026-10-18T01:00:00Z");
const sess = { id: "ses_x", title: "t", model: '{"id":"m0","providerID":"p0"}', time_created: T0, time_updated: T0 + 60000, cost: 1, tokens_input: 10 };

function asst(id, seq, extra = {}) {
  return {
    id, type: "assistant", seq, time_created: T0 + seq * 1000,
    payload: {
      time: { created: T0 + seq * 1000, completed: T0 + seq * 1000 + 500 },
      model: { id: "glm", providerID: "imate" },
      tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
      cost: 0.01, finish: "tool-calls",
      content: [
        { type: "reasoning", text: "思考" },
        { type: "text", text: `回答${id}` },
        { type: "tool", id: "call_1", name: "websearch", state: { status: "completed", input: { q: 1 }, content: [{ type: "text", text: "out" }] }, time: { ran: 1, completed: 3 } },
      ],
      ...extra,
    },
  };
}

test("OpenCode 2：每条带 tokens 的 assistant 一个 turn，跳过 aborted / 无 tokens", () => {
  const rows = [
    { id: "u1", type: "user", seq: 1, time_created: T0, payload: { text: "你好", time: { created: T0 } } },
    asst("a1", 2),
    asst("a2", 3),
    asst("a3", 4, { error: { type: "aborted", message: "Step interrupted" } }),
    asst("a4", 5, { tokens: undefined, error: { type: "provider.transport" } }),
  ];
  const ev = rebuildOpenCode2Session(sess, rows);
  const turns = ev.filter((e) => e.type === "turn.completed");
  assert.deepEqual(turns.map((t) => t.turn_id), ["a1", "a2"]);
  const t = turns[0];
  assert.equal(t.message_id, "a1");
  assert.equal(t.total_tokens, 15);
  assert.equal(t.cache_read_tokens, 4);
  assert.equal(t.cache_write_tokens, 5);
  assert.equal(t.reasoning_tokens, 3);
  assert.equal(t.model, "glm");
  assert.equal(t.provider, "imate");
  assert.equal(t.duration_ms, 500);
  assert.equal(t.finish_reason, "tool-calls");
  assert.equal(t.created_at, new Date(T0 + 2500).toISOString());
  const asstMsg = ev.find((e) => e.type === "message" && e.message_id === "a1");
  assert.equal(asstMsg.content, "回答a1");
  assert.equal(ev.find((e) => e.type === "message" && e.role === "user").content, "你好");
  // 同一 call_id 只出一条 tool.result
  const tools = ev.filter((e) => e.type === "tool.result");
  assert.equal(tools.length, 1);
  assert.equal(tools[0].output_text, "out");
  const idle = ev.find((e) => e.type === "session.idle");
  assert.equal(idle.request_count, 2);
});

function makeDb(file, { v2 }) {
  const db = new DatabaseSync(file);
  const cols = "id TEXT, parent_id TEXT, title TEXT, directory TEXT, agent TEXT, model TEXT, cost REAL, tokens_input INT, tokens_output INT, tokens_reasoning INT, tokens_cache_read INT, tokens_cache_write INT, time_created INT, time_updated INT";
  db.exec(`CREATE TABLE session (${cols}); CREATE TABLE message (id TEXT, session_id TEXT, time_created INT, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INT, data TEXT);`);
  // 旧会话：仅旧表
  db.prepare("INSERT INTO session (id, title, model, time_created, time_updated) VALUES (?,?,?,?,?)").run("ses_old", "old", "p/m", T0, T0 + 9000);
  db.prepare("INSERT INTO message VALUES (?,?,?,?)").run("u_old", "ses_old", T0, JSON.stringify({ role: "user" }));
  db.prepare("INSERT INTO message VALUES (?,?,?,?)").run("a_old", "ses_old", T0 + 10, JSON.stringify({ role: "assistant" }));
  db.prepare("INSERT INTO part VALUES (?,?,?,?,?)").run("p1", "a_old", "ses_old", T0 + 20, JSON.stringify({ type: "step-finish", tokens: { input: 7, output: 1 }, reason: "stop" }));
  if (v2) {
    db.exec(`CREATE TABLE session_v2 (${cols}); CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INT, time_created INT, time_updated INT, data TEXT);`);
    db.prepare("INSERT INTO session_v2 (id, title, model, time_created, time_updated) VALUES (?,?,?,?,?)").run("ses_new", "new", "{}", T0, T0 + 9000);
    const ins = db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)");
    ins.run("u1", "ses_new", "user", 1, T0, T0, JSON.stringify({ text: "hi", time: { created: T0 } }));
    for (let i = 0; i < 3; i++) ins.run(`a${i}`, "ses_new", "assistant", 2 + i, T0 + i, T0 + i, JSON.stringify(asst(`a${i}`, 2 + i).payload));
    ins.run("idle1", "ses_new", "idle", 9, T0 + 9, T0 + 9, JSON.stringify({ outcome: "succeeded" }));
  }
  db.close();
}

test("loadOpenCode：新表会话逐条出 turn，旧表会话走兼容路径，--all-local 可选中", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runmark-check-test-"));
  const file = path.join(dir, "opencode.db");
  makeDb(file, { v2: true });
  const r = await loadOpenCode({ db: file });
  const byId = Object.fromEntries(r.sessions.map((s) => [s.id, s]));
  assert.equal(byId.ses_new.turnCount, 3);
  assert.deepEqual(byId.ses_new.turns, ["a0", "a1", "a2"]);
  assert.equal(byId.ses_old.turnCount, 1);
  assert.equal(byId.ses_old.turns[0], "a_old");
  // compensate --all-local 的选择条件
  assert.equal(r.sessions.filter((s) => s.turnCount > 0).length, 2);
});

test("loadOpenCode：纯旧库（无 session_message）仍可用", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runmark-check-test-"));
  const file = path.join(dir, "opencode.db");
  makeDb(file, { v2: false });
  const r = await loadOpenCode({ db: file });
  assert.equal(r.sessions.length, 1);
  assert.equal(r.sessions[0].turnCount, 1);
});

test("Claude：按 message.id 去重，每个 API 响应一个 turn，usage 不重复计", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runmark-claude-test-"));
  const file = path.join(dir, "sess1.jsonl");
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 1 };
  const lines = [
    { type: "user", uuid: "u1", timestamp: "2026-10-18T01:00:00Z", message: { role: "user", content: "做事" } },
    // 响应 msg_A 拆成两行（thinking + tool_use），共享 message.id/usage
    { type: "assistant", uuid: "r1", timestamp: "2026-10-18T01:00:01Z", message: { id: "msg_A", role: "assistant", model: "c", usage, content: [{ type: "thinking", thinking: "x" }] } },
    { type: "assistant", uuid: "r2", timestamp: "2026-10-18T01:00:02Z", message: { id: "msg_A", role: "assistant", model: "c", usage: { ...usage, output_tokens: 8 }, content: [{ type: "tool_use", id: "t1", name: "WebSearch", input: {} }] } },
    { type: "user", uuid: "u2", timestamp: "2026-10-18T01:00:03Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "assistant", uuid: "r3", timestamp: "2026-10-18T01:00:04Z", message: { id: "msg_B", role: "assistant", model: "c", usage, content: [{ type: "text", text: "完成" }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
  const s = rebuildClaudeFile(file, "claude", "/tmp");
  const turns = s.events.filter((e) => e.type === "turn.completed");
  // turn_id 优先 message.id（同一响应跨行稳定），旧库无 message.id 时回退行 uuid
  assert.deepEqual(turns.map((t) => t.turn_id), ["msg_A", "msg_B"]);
  assert.equal(turns[0].output_tokens, 8);
  assert.equal(turns[0].total_tokens, 10 + 8 + 100 + 1);
  assert.equal(s.turnCount, 2);
  assert.equal(s.events.find((e) => e.type === "session.idle").request_count, 2);
});
