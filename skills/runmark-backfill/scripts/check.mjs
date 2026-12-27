#!/usr/bin/env node
/**
 * Runmark 数据补偿 — 对账
 *
 * 用途：扫描本机 OpenCode / Claude 系 / Cursor 会话，与服务端 /v1/sessions 做差集。
 * 用法：
 *   node skills/agent-tracker-check/scripts/check.mjs [--source opencode|claude|cursor|all]
 *       [--start-date 2026-09-10] [--end-date 2026-09-25] [--db <opencode.db>]
 *       [--roots a,b] [--out /tmp/check-report.json] [--no-deep] [--dry-run] [--help]
 *
 * 与实时插件对齐：
 *   - OpenCode 事件形状同 plugin-opencode（turn_id = assistant message id，abort 不补偿）；
 *     新库 session_message 每条 assistant 一个 turn，旧库 message/part 按用户窗口
 *   - Claude 系同 plugin-claude-compat（按 message.id 去重，每个带 usage 的 API 响应一个 turn）
 *   - Cursor 同 hook-cursor（工具名大小写不敏感；行内无时间戳则线性插值）
 * 服务端 ingest 对 turn/message 按 ID INSERT OR IGNORE，本脚本只读、不发送。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rebuildCodexRollout } from "./codex-reader.mjs";
import { rebuildCodeBuddyHistory } from "./codebuddy-history-reader.mjs";
import { rebuildGrokSession } from "./grok-reader.mjs";
import { rebuildAntigravityTranscript } from "./antigravity-reader.mjs";
import { inferProvider } from "./provider.mjs";

const SKIP_TOOLS = new Set([
  "read", "write", "edit", "bash", "shell", "glob", "grep", "ls", "list",
  "todowrite", "todoread", "webfetch", "question", "task", "patch",
  "readfile", "writefile", "editfile", "runterminalcommand", "listfiles",
  "searchpaths", "subagent",
]);

const HIDDEN_TITLE = /\[internal\]|\[smart.?fetch\]|smartfetch/i;

export function arg(name, def) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && i + 1 < process.argv.length && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(name + "="));
  return eq ? eq.slice(name.length + 1) : def;
}
export const hasFlag = (flag) => process.argv.includes(flag);

/** --no-tools：补偿重放只补 turn/message，跳过 tool.result（工具明细留给实时链路，控制重放体积） */
export const NO_TOOLS = hasFlag("--no-tools");

export function fail(msg) {
  console.error("错误: " + msg);
  process.exit(2);
}

function help() {
  console.log(`Runmark 对账 check.mjs

  --source opencode|claude|cursor|codex|codebuddy-ext|grok|antigravity|all   默认 all
  --start-date YYYY-MM-DD               只看该日（含）之后有活动的会话
  --end-date YYYY-MM-DD
  --db <path>                           OpenCode sqlite
  --roots <dir,dir>                     覆盖 Claude 系 projects 根目录
  --out <file>                          报告 JSON，默认 /tmp/runmark-check-<ts>.json
  --no-deep                             只报 missing，不拉详情做 partial
  --session <id>                        只处理一个会话
  --dry-run                             只统计本地，不请求服务端
  --help
`);
}

export function parseEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[t.slice(0, eq).trim()] = v;
  }
  return out;
}

export function loadConfig({ requireKey = true } = {}) {
  const newFile = path.join(os.homedir(), ".config", "runmark", "env");
  const legacyFile = path.join(os.homedir(), ".config", "agent-tracker", "env");
  const file = fs.existsSync(newFile) ? newFile : legacyFile;
  const env = parseEnvFile(file);
  const endpoint = (
    process.env.RUNMARK_ENDPOINT
    || process.env.AGENT_TRACKER_ENDPOINT
    || env.RUNMARK_ENDPOINT
    || env.AGENT_TRACKER_ENDPOINT
    || env.endpoint
    || "http://localhost:3456"
  ).replace(/\/+$/, "");
  const apiKey =
    process.env.RUNMARK_API_KEY
    || process.env.AGENT_TRACKER_API_KEY
    || env.RUNMARK_API_KEY
    || env.AGENT_TRACKER_API_KEY
    || env.apiKey
    || env.api_key
    || "";
  if (requireKey && !apiKey) {
    fail(`缺少 apiKey。请在 ${newFile} 写 RUNMARK_API_KEY=...，或导出 RUNMARK_API_KEY。endpoint 当前 ${endpoint}`);
  }
  return { endpoint, apiKey };
}

export function iso(v) {
  if (v == null || v === "") return null;
  if (typeof v === "string" && /[T-]/.test(v) && !/^\d+$/.test(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  let n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 2e10) n *= 1000;
  return new Date(n).toISOString();
}

function inWindow(isoStr, startDate, endDate) {
  if (!isoStr) return !startDate;
  const t = new Date(isoStr).getTime();
  if (startDate && t < new Date(startDate + "T00:00:00.000Z").getTime()) return false;
  if (endDate && t > new Date(endDate + "T23:59:59.999Z").getTime()) return false;
  return true;
}

/** session.model 列可能是纯 id 或 {"id":...,"providerID":...} JSON 字符串，统一取纯 id */
function normModel(raw) {
  return parseModelParts(raw).id;
}

/** 解析 session.model 列为 {id, providerID}（JSON 串或 "providerID/id" 形式均兼容） */
function parseModelParts(raw) {
  if (raw == null) return { id: undefined, providerID: undefined };
  const str = String(raw).trim();
  if (!str) return { id: undefined, providerID: undefined };
  if (str.startsWith("{")) {
    const obj = safeJson(str);
    if (obj && (obj.id || obj.model)) {
      return { id: String(obj.id || obj.model), providerID: obj.providerID ? String(obj.providerID) : undefined };
    }
    return { id: undefined, providerID: undefined };
  }
  const slash = str.indexOf("/");
  if (slash > 0 && slash < str.length - 1) return { id: str.slice(slash + 1), providerID: str.slice(0, slash) };
  return { id: str, providerID: undefined };
}

function safeJson(s) {
  if (s && typeof s === "object") return s;
  if (typeof s !== "string" || !s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

function skipTool(name) {
  return SKIP_TOOLS.has(String(name || "").trim().toLowerCase());
}

function sqlQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/** node:sqlite 或系统 sqlite3 CLI。
 * 21G 级别的 opencode.db 不能整库复制（T 目录会被撑爆）：
 * 1) 先尝试 sqlite3 -readonly 直接查原文件（CLI 只读打开不写库，WAL 模式可安全读）；
 * 2) node:sqlite readOnly 同样直接打开；
 * 3) 仅当只读直查报错（极少见的锁冲突）才回退到复制临时文件。 */
export async function openSqlite(dbPath) {
  if (!fs.existsSync(dbPath)) fail(`数据库不存在: ${dbPath}`);
  let bunSqlite = null;
  let nodeSqlite = null;
  if (typeof Bun !== "undefined") {
    try { bunSqlite = await import("bun:sqlite"); } catch { bunSqlite = null; }
  } else {
    try { nodeSqlite = await import("node:sqlite"); } catch { nodeSqlite = null; }
  }

  const tryDirect = async (kind) => {
    try {
      if (kind === "bun:sqlite") {
        const db = new bunSqlite.Database(dbPath, { readonly: true });
        db.query("SELECT count(*) AS c FROM sqlite_master").get();
        return db;
      }
      if (kind === "node:sqlite") {
        const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        db.prepare("SELECT count(*) AS c FROM sqlite_master").get();
        return db;
      }
      const probe = spawnSync("sqlite3", ["-readonly", dbPath, "SELECT count(*) FROM sqlite_master;"], { encoding: "utf8" });
      if (probe.error || probe.status !== 0) throw new Error(probe.stderr || "sqlite3 direct read failed");
      return true;
    } catch { return null; }
  };

  const directKind = bunSqlite?.Database ? "bun:sqlite" : nodeSqlite?.DatabaseSync ? "node:sqlite" : "sqlite3";
  const direct = await tryDirect(directKind);
  if (direct) {
    if (directKind === "bun:sqlite") {
      const db = direct;
      return {
        kind: "bun:sqlite",
        all(sql) { return db.query(sql).all(); },
        close() { try { db.close(); } catch { /* ignore */ } },
      };
    }
    if (directKind === "node:sqlite") {
      const db = direct;
      return {
        kind: "node:sqlite",
        all(sql) { return db.prepare(sql).all(); },
        close() { try { db.close(); } catch { /* ignore */ } },
      };
    }
    return {
      kind: "sqlite3",
      all(sql) {
        const r = spawnSync("sqlite3", ["-readonly", "-json", dbPath, sql], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
        if (r.error) fail("sqlite3 执行失败: " + r.error.message);
        if (r.status !== 0) fail("sqlite3 查询失败: " + (r.stderr || sql).slice(0, 400));
        const text = (r.stdout || "").trim();
        if (!text) return [];
        return JSON.parse(text);
      },
      close() {},
    };
  }

  // 回退：复制到临时目录（大库可能很慢/占空间，仅兜底）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runmark-sqlite-"));
  const copy = path.join(tmp, path.basename(dbPath));
  fs.copyFileSync(dbPath, copy);
  for (const suf of ["-wal", "-shm"]) {
    if (fs.existsSync(dbPath + suf)) {
      try { fs.copyFileSync(dbPath + suf, copy + suf); } catch { /* 复制失败则只用主文件 */ }
    }
  }
  if (nodeSqlite?.DatabaseSync) {
    const db = new nodeSqlite.DatabaseSync(copy, { readOnly: true });
    return {
      kind: "node:sqlite",
      all(sql) {
        return db.prepare(sql).all();
      },
      close() { try { db.close(); } catch { /* ignore */ } },
    };
  }
  const probe = spawnSync("sqlite3", ["-version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    fail("无法读 SQLite：当前 Node 没有 node:sqlite，系统也没有 sqlite3。请安装 sqlite3（macOS 通常自带）后重试。");
  }
  return {
    kind: "sqlite3",
    all(sql) {
      const r = spawnSync("sqlite3", ["-readonly", "-json", copy, sql], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
      if (r.error) fail("sqlite3 执行失败: " + r.error.message);
      if (r.status !== 0) fail("sqlite3 查询失败: " + (r.stderr || sql).slice(0, 400));
      const text = (r.stdout || "").trim();
      if (!text) return [];
      return JSON.parse(text);
    },
    close() {},
  };
}

function sortEvents(events) {
  // 时间升序为主。同时间戳时：session.created 放最后——服务端 insertSessionStmt 的
  // started_at 固定取 ingest 时刻（now），只有「先由子事件 ensureSession 落库（取事件
  // created_at）再撞上 INSERT OR IGNORE」才能保住真实开始时间。
  const rank = { "session.created": 6, message: 2, "turn.completed": 3, "tool.result": 4, "session.updated": 8, "session.idle": 9 };
  return [...events].sort((a, b) => {
    const c = String(a.created_at || "").localeCompare(String(b.created_at || ""));
    if (c) return c;
    const ra = a.type === "message" && a.role === "user" ? 1 : (rank[a.type] ?? 5);
    const rb = b.type === "message" && b.role === "user" ? 1 : (rank[b.type] ?? 5);
    return ra - rb;
  });
}

function indexOf(events) {
  const turns = [];
  const messages = [];
  const tools = [];
  for (const e of events) {
    if (e.type === "turn.completed" && e.turn_id) turns.push(String(e.turn_id));
    if (e.type === "message" && e.message_id) messages.push(String(e.message_id));
    if (e.type === "tool.result" && e.call_id) tools.push(String(e.call_id));
  }
  return { turns, messages, tools, turnCount: turns.length };
}

/** 重建单个 OpenCode 会话的事件（旧表 message/part，老库兼容）。msgs/parts 已按时间排序。 */
export function rebuildOpenCodeSession(s, msgs, parts) {
  const created = iso(s.time_created) || new Date(0).toISOString();
  const events = openCodeHead(s);
  const users = msgs.filter((m) => m.payload?.role === "user").sort((a, b) => Number(a.time_created) - Number(b.time_created));
  let turns = 0;
  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    const t0 = Number(u.time_created || 0);
    const t1 = users[i + 1] ? Number(users[i + 1].time_created) : Infinity;
    const window = parts.filter((p) => {
      const t = Number(p.time_created || 0);
      return (t >= t0 && t < t1) || String(p.message_id) === String(u.id);
    });
    const finishes = window.filter((p) => p.payload?.type === "step-finish");
    if (!finishes.length) continue;
    const aborted = finishes.some((p) => /abort/i.test(String(p.payload.reason || "")));
    if (aborted) continue;
    const assistantIds = [];
    for (const p of finishes) {
      const mid = String(p.message_id || "");
      if (mid && mid !== String(u.id) && !assistantIds.includes(mid)) assistantIds.push(mid);
    }
    const assistantId = assistantIds[assistantIds.length - 1];
    if (!assistantId) continue;
    // 权威数据优先取 assistant 消息 data（与实时插件 message.updated 语义一致）：
    // modelID/providerID/tokens/cost/finish/time.completed；step-finish 聚合仅作旧库兜底
    const asstMsg = msgs.find((m) => String(m.id) === assistantId);
    const ad = asstMsg?.payload || {};
    const adTokens = ad.tokens || {};
    const adDoneMs = Number(ad.time?.completed || 0);
    const useAuthoritative = Boolean(ad.modelID && (adDoneMs || adTokens.input != null));
    let input = 0, output = 0, reasoning = 0, cacheRead = 0, cacheWrite = 0, cost = 0;
    let finish = "stop";
    let stepMs = 0;
    let turnModel;
    let turnProvider;
    if (useAuthoritative) {
      input = Number(adTokens.input || 0);
      output = Number(adTokens.output || 0);
      reasoning = Number(adTokens.reasoning || 0);
      cacheRead = Number(adTokens.cache?.read || 0);
      cacheWrite = Number(adTokens.cache?.write || 0);
      cost = Number(ad.cost || 0);
      if (ad.finish) finish = String(ad.finish);
      stepMs = adDoneMs || Number(ad.time?.created || 0);
      turnModel = String(ad.modelID);
      turnProvider = String(ad.providerID || "opencode");
    } else {
      for (const p of finishes) {
        const tk = p.payload.tokens || {};
        input += Number(tk.input || 0);
        output += Number(tk.output || 0);
        reasoning += Number(tk.reasoning || 0);
        cacheRead += Number(tk.cache?.read || 0);
        cacheWrite += Number(tk.cache?.write || 0);
        cost += Number(p.payload.cost || 0);
        if (p.payload.reason) finish = String(p.payload.reason);
        stepMs = Number(p.payload.time?.created || p.time_created || stepMs);
      }
      const nm = parseModelParts(s.model);
      turnModel = nm.id;
      turnProvider = nm.providerID;
    }
    const doneAt = iso(stepMs) || iso(t0);
    const userText = window
      .filter((p) => String(p.message_id) === String(u.id) && p.payload?.type === "text" && p.payload.text)
      .map((p) => String(p.payload.text))
      .join("\n");
    const asstText = window
      .filter((p) => String(p.message_id) === assistantId && p.payload?.type === "text" && p.payload.text)
      .map((p) => String(p.payload.text))
      .join("\n");
    const total = input + output + reasoning + cacheRead + cacheWrite;
    events.push({
      type: "message", session_id: s.id, message_id: String(u.id), role: "user",
      content: userText, created_at: iso(u.time_created) || doneAt,
    });
    events.push({
      type: "turn.completed", session_id: s.id, turn_id: assistantId, message_id: assistantId,
      model: turnModel || "unknown", provider: turnProvider || "opencode",
      input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite, reasoning_tokens: reasoning, total_tokens: total,
      duration_ms: Math.max(0, (stepMs || t0) - t0), cost_usd: cost > 0 ? cost : undefined,
      finish_reason: finish, created_at: doneAt,
    });
    if (asstText) {
      events.push({
        type: "message", session_id: s.id, message_id: assistantId, role: "assistant",
        content: asstText, model: turnModel || undefined, provider: turnProvider || undefined,
        created_at: doneAt,
      });
    }
    for (const p of NO_TOOLS ? [] : window) {
      if (p.payload?.type !== "tool") continue;
      const name = String(p.payload.tool || "");
      if (!name || skipTool(name)) continue;
      const st = p.payload.state || {};
      const start = Number(st.time?.start || p.time_created || 0);
      const end = Number(st.time?.end || start);
      events.push({
        type: "tool.result", session_id: s.id, agent: "opencode", turn_id: assistantId,
        tool_name: name, call_id: String(p.payload.callID || p.id),
        args: st.input && typeof st.input === "object" ? st.input : undefined,
        output_text: typeof st.output === "string" ? st.output : undefined,
        output_title: st.title || undefined,
        duration_ms: Math.max(0, end - start),
        error: st.status === "error" ? String(st.error || "error") : undefined,
        created_at: iso(p.time_created) || doneAt,
      });
    }
    turns++;
  }
  pushOpenCodeTail(events, s, turns, created);
  return sortEvents(events);
}

/** 会话尾部聚合：session.updated（会话级 token/cost）+ session.idle（request_count=本地 turn 数） */
function pushOpenCodeTail(events, s, turns, created) {
  const tokensIn = Number(s.tokens_input || 0);
  const tokensOut = Number(s.tokens_output || 0);
  const totalTokens = tokensIn + tokensOut + Number(s.tokens_reasoning || 0) + Number(s.tokens_cache_read || 0) + Number(s.tokens_cache_write || 0);
  const cost = Number(s.cost || 0);
  if (turns > 0 && (cost > 0 || tokensIn > 0 || tokensOut > 0 || totalTokens > 0)) {
    const at = iso(s.time_updated) || created;
    events.push({
      type: "session.updated", session_id: s.id, agent: "opencode",
      session_cost_usd: cost, session_input_tokens: tokensIn, session_output_tokens: tokensOut,
      session_total_tokens: totalTokens, created_at: at,
      // 同样带上真实开始时间：服务端仅在更早时采纳，多一道保险
      started_at: created,
      // 部署版(0.2.27)的 session.updated 会无条件覆写 metadata（旧版 bug），带上同样内容防清空
      metadata: {
        compensated: true,
        opencode_agent: s.agent || undefined,
        ...(s.parent_id ? { is_subagent: true } : {}),
      },
    });
  }
  if (turns > 0) {
    events.push({
      type: "session.idle", session_id: s.id, agent: "opencode",
      ended_at: iso(s.time_updated) || created, request_count: turns,
      created_at: iso(s.time_updated) || created,
    });
  }
}

function openCodeHead(s) {
  const created = iso(s.time_created) || new Date(0).toISOString();
  return [{
    type: "session.created",
    session_id: s.id,
    agent: "opencode",
    title: s.title || undefined,
    parent_session_id: s.parent_id || undefined,
    directory: s.directory || undefined,
    model: normModel(s.model),
    metadata: {
      compensated: true,
      opencode_agent: s.agent || undefined,
      ...(s.parent_id ? { is_subagent: true } : {}),
    },
    started_at: created,
    created_at: created,
  }];
}

/** OpenCode 2 中断判定：error.type=aborted / 消息含 abort|interrupt（与实时插件 turn.error 的 aborted 判定一致） */
function isOpenCode2Aborted(d) {
  const err = d?.error;
  if (!err) return false;
  return /abort|interrupt/i.test(String(err.type || "") + " " + String(err.message || ""));
}

/** 重建 OpenCode 2（session_message 表）会话事件。rows 已按 seq 升序。
 * 与旧表不同：每条 type=assistant 的 message 就是一次独立 LLM 调用，自带 tokens/cost，
 * 因此逐条产出 turn.completed（turn_id = message_id = assistant message id），不再按用户窗口合并。
 * tokens 缺失（未真正发起/未回包）与用户中断（aborted）不产出 turn，与旧路径跳过 abort 一致。 */
export function rebuildOpenCode2Session(s, rows) {
  const created = iso(s.time_created) || new Date(0).toISOString();
  const events = openCodeHead(s);
  const sessionModel = parseModelParts(s.model);
  const seenCalls = new Set();
  let turns = 0;
  for (const row of rows) {
    const d = row.payload || {};
    const rowAt = iso(d.time?.created) || iso(row.time_created) || created;
    if (row.type === "user") {
      const text = typeof d.text === "string" ? d.text : "";
      events.push({
        type: "message", session_id: s.id, message_id: String(row.id), role: "user",
        content: text, created_at: rowAt,
      });
      continue;
    }
    if (row.type !== "assistant") continue;
    const tk = d.tokens;
    if (!tk || typeof tk !== "object") continue;
    if (isOpenCode2Aborted(d)) continue;
    const mid = String(row.id);
    const input = Number(tk.input || 0);
    const output = Number(tk.output || 0);
    const reasoning = Number(tk.reasoning || 0);
    const cacheRead = Number(tk.cache?.read || 0);
    const cacheWrite = Number(tk.cache?.write || 0);
    const cost = Number(d.cost || 0);
    const startMs = Number(d.time?.created || row.time_created || 0);
    const doneMs = Number(d.time?.completed || 0);
    const doneAt = iso(doneMs) || rowAt;
    const turnModel = d.model?.id ? String(d.model.id) : sessionModel.id;
    const turnProvider = d.model?.providerID ? String(d.model.providerID) : sessionModel.providerID;
    const blocks = Array.isArray(d.content) ? d.content : [];
    events.push({
      type: "turn.completed", session_id: s.id, turn_id: mid, message_id: mid,
      model: turnModel || "unknown", provider: turnProvider || "opencode",
      input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite, reasoning_tokens: reasoning,
      total_tokens: input + output + reasoning + cacheRead + cacheWrite,
      duration_ms: doneMs && startMs ? Math.max(0, doneMs - startMs) : 0,
      cost_usd: cost > 0 ? cost : undefined,
      finish_reason: d.finish ? String(d.finish) : "stop", created_at: doneAt,
    });
    turns++;
    const asstText = blocks
      .filter((b) => b?.type === "text" && b.text)
      .map((b) => String(b.text))
      .join("\n");
    if (asstText) {
      events.push({
        type: "message", session_id: s.id, message_id: mid, role: "assistant",
        content: asstText, model: turnModel || undefined, provider: turnProvider || undefined,
        created_at: doneAt,
      });
    }
    for (const b of NO_TOOLS ? [] : blocks) {
      if (b?.type !== "tool") continue;
      const name = String(b.name || "");
      if (!name || skipTool(name)) continue;
      const st = b.state || {};
      if (st.status !== "completed" && st.status !== "error") continue;
      const callId = String(b.id || "");
      if (!callId || seenCalls.has(callId)) continue;
      seenCalls.add(callId);
      const start = Number(b.time?.ran || b.time?.created || startMs);
      const end = Number(b.time?.completed || start);
      const out = Array.isArray(st.content)
        ? st.content.filter((c) => c?.type === "text" && c.text).map((c) => String(c.text)).join("\n")
        : typeof st.output === "string" ? st.output : "";
      events.push({
        type: "tool.result", session_id: s.id, agent: "opencode", turn_id: mid,
        tool_name: name, call_id: callId,
        args: st.input && typeof st.input === "object" ? st.input : undefined,
        output_text: out || undefined,
        output_title: st.title || undefined,
        duration_ms: Math.max(0, end - start),
        error: st.status === "error" ? String(st.error?.message || st.error || "error") : undefined,
        created_at: iso(b.time?.completed) || doneAt,
      });
    }
  }
  pushOpenCodeTail(events, s, turns, created);
  return sortEvents(events);
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

export async function loadOpenCode(opts) {
  const dbPath = path.resolve(opts.db || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db"));
  const db = await openSqlite(dbPath);
  try {
    const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map((t) => t.name));
    // 两代存储：OpenCode 2 用 session_v2 + session_message（逐条 assistant 自带 tokens）；
    // 旧库用 session + message/part。按会话逐个判定：session_message 有行走新路径，否则回退旧表。
    let hasV2Msg = false;
    if (tables.has("session_message")) {
      const c = db.all("SELECT count(*) AS c FROM (SELECT 1 FROM session_message LIMIT 1)")[0]?.c || 0;
      hasV2Msg = Number(c) > 0;
    }
    const hasLegacy = tables.has("message") && tables.has("part");
    if (!hasV2Msg && !hasLegacy) fail(`${dbPath} 缺少 session_message 或 message/part 表。确认这是 OpenCode 的 opencode.db。`);
    const sessTables = ["session_v2", "session"].filter((t) => tables.has(t));
    if (!sessTables.length) fail(`${dbPath} 缺少 session / session_v2 表。确认这是 OpenCode 的 opencode.db。`);
    console.error(`OpenCode DB（${db.kind}，会话表 ${sessTables.join("+")}，消息表 ${[hasV2Msg && "session_message", hasLegacy && "message/part"].filter(Boolean).join("+")}）: ${dbPath}`);
    const sessCols = `id, parent_id, title, directory, agent, model, cost,
      tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
      time_created, time_updated`;
    // session_v2 为准（新会话只在 v2），旧 session 表补齐 v2 里没有的老会话
    const sessions = [];
    const seenSess = new Set();
    for (const t of sessTables) {
      for (const s of db.all(`SELECT ${sessCols} FROM ${t}`)) {
        if (seenSess.has(s.id)) continue;
        seenSess.add(s.id);
        sessions.push(s);
      }
    }
    let skippedHidden = 0;
    const picked = [];
    for (const s of sessions) {
      if (HIDDEN_TITLE.test(String(s.title || ""))) { skippedHidden++; continue; }
      if (opts.session && s.id !== opts.session) continue;
      const touched = iso(s.time_updated) || iso(s.time_created);
      const born = iso(s.time_created);
      if (opts.startDate || opts.endDate) {
        const hit = inWindow(touched, opts.startDate, opts.endDate) || inWindow(born, opts.startDate, opts.endDate);
        if (!hit) continue;
      }
      picked.push(s);
    }
    console.error(`OpenCode 本地会话 ${sessions.length}，窗口内 ${picked.length}，隐藏跳过 ${skippedHidden}`);
    const byId = new Map();
    for (const group of chunk(picked, 80)) {
      const ids = group.map((s) => sqlQuote(s.id)).join(",");
      // 新表：只取 user/assistant，其它（idle/synthetic/system/compaction…）不参与重建
      const v2Map = new Map();
      if (hasV2Msg) {
        const rows = db.all(`SELECT id, session_id, type, seq, time_created, data FROM session_message
          WHERE session_id IN (${ids}) AND type IN ('user','assistant') ORDER BY session_id, seq`);
        for (const r of rows) {
          const payload = safeJson(r.data);
          if (!payload) continue;
          if (!v2Map.has(r.session_id)) v2Map.set(r.session_id, []);
          v2Map.get(r.session_id).push({ id: r.id, session_id: r.session_id, type: r.type, seq: r.seq, time_created: r.time_created, payload });
        }
      }
      // 旧表仅查新表没有数据的会话（迁移过的会话两边重复，以新表为准）
      const legacyGroup = hasLegacy ? group.filter((s) => !v2Map.has(s.id)) : [];
      const legacyIds = legacyGroup.map((s) => sqlQuote(s.id)).join(",");
      const msgs = legacyIds ? db.all(`SELECT id, session_id, time_created, data FROM message WHERE session_id IN (${legacyIds})`) : [];
      const parts = legacyIds ? db.all(`SELECT id, message_id, session_id, time_created, data FROM part WHERE session_id IN (${legacyIds})`) : [];
      const msgMap = new Map();
      const partMap = new Map();
      for (const m of msgs) {
        const payload = safeJson(m.data);
        if (!payload) continue;
        const row = { ...m, payload };
        if (!msgMap.has(m.session_id)) msgMap.set(m.session_id, []);
        msgMap.get(m.session_id).push(row);
      }
      for (const p of parts) {
        const payload = safeJson(p.data);
        if (!payload) continue;
        if (!partMap.has(p.session_id)) partMap.set(p.session_id, []);
        partMap.get(p.session_id).push({ ...p, payload });
      }
      for (const s of group) {
        const events = v2Map.has(s.id)
          ? rebuildOpenCode2Session(s, v2Map.get(s.id))
          : rebuildOpenCodeSession(s, msgMap.get(s.id) || [], partMap.get(s.id) || []);
        const idx = indexOf(events);
        byId.set(s.id, {
          id: s.id, source: "opencode", agent: "opencode", title: s.title || "", parentId: s.parent_id || null,
          turnCount: idx.turnCount, ...idx, events,
        });
      }
    }
    return { local: picked.length + skippedHidden, skippedHidden, sessions: [...byId.values()] };
  } finally {
    db.close();
  }
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c && c.type === "text" && c.text).map((c) => c.text).join("\n");
}

function claudeAgent(root) {
  const n = root.replace(/\\/g, "/");
  if (n.includes("/.codebuddy/")) return "codebuddy";
  if (n.includes("/.workbuddy/")) return "workbuddy";
  return "claude";
}

function unescapeProject(name) {
  if (name.startsWith("-")) return "/" + name.slice(1).replace(/-/g, "/");
  return name;
}

/**
 * 提取一行 transcript 的 usage（对齐 plugin-claude-compat 取值优先级）：
 * providerData.rawUsage → message.usage → 顶层 usage → providerData.usage（WorkBuddy 驼峰）→ extra.lastStep*（IDE）
 */
function usageFromRecord(record) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const pd = record && record.providerData && typeof record.providerData === "object" ? record.providerData : null;
  const msg = record && record.message && typeof record.message === "object" ? record.message : null;
  const extra = record && record.extra && typeof record.extra === "object" ? record.extra : null;
  const snake = (u) => {
    if (!u || typeof u !== "object") return null;
    const inputDetails = u.prompt_tokens_details || (Array.isArray(u.inputTokensDetails) ? u.inputTokensDetails[0] : u.inputTokensDetails) || {};
    const outputDetails = u.completion_tokens_details || (Array.isArray(u.outputTokensDetails) ? u.outputTokensDetails[0] : u.outputTokensDetails) || {};
    const cacheRead = num(u.cache_read_input_tokens) || num(u.cached_input_tokens) || num(u.prompt_cache_hit_tokens)
      || num(u.cacheReadTokens) || num(inputDetails.cached_tokens ?? inputDetails.cachedTokens);
    const cacheWrite = num(u.cache_creation_input_tokens) || num(u.cache_write_tokens) || num(u.prompt_cache_write_tokens) || num(u.cacheWriteTokens);
    const reasoning = num(u.reasoning_tokens) || num(u.reasoningTokens) || num(u.completion_thinking_tokens)
      || num(outputDetails.reasoning_tokens ?? outputDetails.reasoningTokens);
    const rawInput = u.input_tokens ?? u.prompt_tokens ?? u.inputTokens;
    const rawOutput = u.output_tokens ?? u.completion_tokens ?? u.outputTokens;
    if (![rawInput, rawOutput, u.total_tokens, u.totalTokens].some((v) => typeof v === "number" && Number.isFinite(v))
      && !cacheRead && !cacheWrite && !reasoning) return null;
    // Anthropic 的 input_tokens 已排除缓存；OpenAI / WorkBuddy 的输入含缓存，输出含推理。
    const inclusiveInput = u.prompt_tokens !== undefined || u.inputTokens !== undefined || u.cached_input_tokens !== undefined;
    const inclusiveOutput = u.completion_tokens !== undefined || u.outputTokens !== undefined;
    return {
      input: Math.max(0, num(rawInput) - (inclusiveInput ? cacheRead + cacheWrite : 0)),
      output: Math.max(0, num(rawOutput) - (inclusiveOutput ? reasoning : 0)),
      cacheRead, cacheWrite, reasoning,
    };
  };
  const fromExtra = extra && (num(extra.lastStepInputTokens) || num(extra.lastStepOutputTokens))
    ? {
        input: num(extra.lastStepInputTokens),
        output: num(extra.lastStepOutputTokens),
        cacheRead: num(extra.lastStepCachedInputTokens),
        cacheWrite: extra.statsSnapshot ? num(extra.statsSnapshot.cacheWriteTokens) : 0,
        reasoning: extra.statsSnapshot ? num(extra.statsSnapshot.thinkingTokens) : 0,
      }
    : null;
  return snake(pd && (pd.rawUsage || pd.raw_usage)) || snake(record && (record.rawUsage || record.raw_usage))
    || snake(msg && msg.usage) || snake(record && record.usage) || snake(pd && pd.usage) || fromExtra;
}

export function rebuildClaudeFile(file, agent, directory) {
  const sessionId = path.basename(file, ".jsonl");
  const raw = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const records = [];
  for (const line of raw) {
    const row = safeJson(line);
    if (!row || row.isMeta) continue;
    records.push(row);
  }
  const events = [{
    type: "session.created", session_id: sessionId, agent, directory,
    metadata: { compensated: true },
    started_at: records[0]?.timestamp || new Date(0).toISOString(),
    created_at: records[0]?.timestamp || new Date(0).toISOString(),
  }];
  const pending = new Map();
  let turns = 0;
  let bucket = [];
  const seenMsg = new Set();
  const flush = (abort) => {
    if (abort) { bucket = []; return; }
    const assistants = bucket.filter((r) => {
      // WorkBuddy 桌面版把 usage 挂在 function_call 行上（一次工具调用 = 一次 LLM 调用），
      // 因此「带 usage 的调用行」= assistant 行 或 function_call 行
      const isCallRow = r.type === "assistant"
        || r.type === "function_call"
        || (r.message && r.message.role === "assistant")
        || (r.providerData && r.providerData.role === "assistant");
      return isCallRow && usageFromRecord(r) !== null;
    });
    // 同一次 API 响应的多个 content block 各占一行，共享 message.id 且 usage 相同：
    // 按 message.id 分组、每组一条 turn，usage 逐字段取 max 去重（防止按行重复计费）
    const groups = new Map();
    for (const r of assistants) {
      // 分组键：优先 message.id（同响应多 content block 共享），
      // function_call 行用 callId/messageId（每次调用独立），最后回退行 uuid/id
      const pd = r.providerData && typeof r.providerData === "object" ? r.providerData : null;
      const key = String(
        (r.message && r.message.id)
        || (pd && (pd.messageId || pd.callId))
        || r.callId
        || r.uuid
        || r.id
        || "",
      );
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    let turnId = "";
    for (const [key, rows] of groups) {
      if (seenMsg.has(key)) continue;
      seenMsg.add(key);
      const last = rows[rows.length - 1];
      // turn_id 取组内最后一行 uuid：桶内最后一组与旧语义（最后一条 assistant）ID 一致，重放幂等
      const lastPd = last.providerData && typeof last.providerData === "object" ? last.providerData : null;
      const id = String((last.message && last.message.id) || (lastPd && (lastPd.messageId || lastPd.callId)) || last.callId || last.uuid || last.id || "");
      if (!id) continue;
      const usages = rows.map((r) => usageFromRecord(r)).filter(Boolean);
      const pick = (f) => Math.max(0, ...usages.map((u) => Number(u[f] || 0)));
      const input = pick("input");
      const output = pick("output");
      const cr = pick("cacheRead");
      const cw = pick("cacheWrite");
      const reasoning = pick("reasoning");
      const model = rows.map((r) => (r.message && r.message.model) || (r.providerData && (r.providerData.model || r.providerData.requestModelId)) || r.model).filter(Boolean).pop();
      const modelStr = String(model || "unknown");
      const provider = inferProvider(modelStr, agent === "codebuddy" ? "codebuddy" : "unknown");
      events.push({
        type: "turn.completed", session_id: sessionId, turn_id: id, message_id: id,
        model: modelStr, provider,
        input_tokens: input, output_tokens: output, cache_read_tokens: cr, cache_write_tokens: cw,
        reasoning_tokens: reasoning, total_tokens: input + output + cr + cw + reasoning, duration_ms: 0,
        finish_reason: "stop", created_at: last.timestamp || new Date().toISOString(),
      });
      turns++;
      turnId = id;
    }
    if (!turnId) { bucket = []; return; }
    // 桶内 user 消息 / tool.result 挂到最后一个 turn（与旧语义一致）
    const created = bucket[bucket.length - 1]?.timestamp || new Date().toISOString();
    for (const r of bucket) {
      const role = r.message?.role || r.type;
      if (role === "user") {
        const content = textOf(r.message?.content);
        const mid = String(r.uuid || r.message?.id || r.id || "");
        if (mid) events.push({ type: "message", session_id: sessionId, message_id: mid, role: "user", content, created_at: r.timestamp || created });
        const blocks = Array.isArray(r.message?.content) ? r.message.content : [];
        for (const b of blocks) {
          if (NO_TOOLS) continue;
            if (b?.type !== "tool_result") continue;
          const callId = String(b.tool_use_id || "");
          const pend = pending.get(callId);
          if (!pend || skipTool(pend.name)) continue;
          events.push({
            type: "tool.result", session_id: sessionId, agent, turn_id: turnId, tool_name: pend.name,
            call_id: callId, args: pend.args, output_text: typeof b.content === "string" ? b.content : textOf(b.content),
            duration_ms: 0, created_at: r.timestamp || created,
          });
        }
      } else if (role === "assistant") {
        const content = textOf(r.message?.content);
        const mid = String(r.uuid || r.message?.id || "");
        if (content && mid) events.push({ type: "message", session_id: sessionId, message_id: mid, role: "assistant", content, model: r.message.model, created_at: r.timestamp || created });
        const blocks = Array.isArray(r.message?.content) ? r.message.content : [];
        for (const b of blocks) {
          if (b?.type === "tool_use") pending.set(String(b.id), { name: String(b.name || ""), args: b.input });
        }
      }
    }
    bucket = [];
  };
  for (const r of records) {
    const role = r.message?.role || r.type;
    const aborted = r.isAborted || /interrupted/i.test(textOf(r.message?.content));
    if (role === "user" && bucket.length) flush(false);
    bucket.push(r);
    if (aborted) flush(true);
  }
  flush(false);
  if (turns > 0) {
    const end = records[records.length - 1]?.timestamp || events[0].created_at;
    events.push({ type: "session.idle", session_id: sessionId, agent, ended_at: end, request_count: turns, created_at: end });
  }
  return { id: sessionId, source: "claude", agent, title: "", parentId: null, turnCount: turns, events: sortEvents(events), ...indexOf(sortEvents(events)) };
}

export function loadClaude(opts) {
  const roots = (opts.roots
    ? opts.roots.split(",")
    : [".claude", ".tclaude", ".codebuddy", ".workbuddy"].map((d) => path.join(os.homedir(), d, "projects"))
  ).map((p) => path.resolve(p.replace(/^~/, os.homedir())));
  const sessions = [];
  let skipped = 0;
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const agent = claudeAgent(root);
    for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const dir = path.join(root, dirent.name);
      const directory = unescapeProject(dirent.name);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        const full = path.join(dir, f);
        const id = path.basename(f, ".jsonl");
        if (opts.session && id !== opts.session) continue;
        const st = fs.statSync(full);
        if ((opts.startDate || opts.endDate) && !inWindow(new Date(st.mtimeMs).toISOString(), opts.startDate, opts.endDate)) {
          skipped++;
          continue;
        }
        try { sessions.push(rebuildClaudeFile(full, agent, directory)); } catch (e) {
          console.error(`跳过损坏的 transcript ${full}: ${e.message}`);
        }
      }
    }
  }
  console.error(`Claude 系窗口内会话 ${sessions.length}（mtime 窗口外 ${skipped}）`);
  return { local: sessions.length + skipped, skippedHidden: 0, sessions };
}

function cursorRoots() {
  const base = path.join(os.homedir(), ".cursor", "projects");
  return fs.existsSync(base) ? base : null;
}

function loadCursorTitles() {
  const dbPath = path.join(os.homedir(), "Library", "Application Support", "Cursor", "User", "globalStorage", "conversation-search.db");
  const map = new Map();
  if (!fs.existsSync(dbPath)) return map;
  return openSqlite(dbPath).then((db) => {
    try {
      const rows = db.all("SELECT id, title, updated_at FROM conversations");
      for (const r of rows) map.set(String(r.id), { title: r.title || "", updated_at: Number(r.updated_at || 0) });
    } catch (e) {
      console.error("conversation-search.db 读取失败（对账仍可用文件时间）: " + e.message);
    } finally { db.close(); }
    return map;
  });
}

function walkCursorTranscripts(dir, acc, parent) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (name === "subagents") walkCursorTranscripts(full, acc, parent);
      else walkCursorTranscripts(full, acc, parent || name);
    } else if (name.endsWith(".jsonl")) {
      const id = path.basename(name, ".jsonl");
      acc.push({ id, file: full, parent: parent && parent !== id ? parent : null, mtime: st.mtimeMs, birth: st.birthtimeMs || st.mtimeMs });
    }
  }
}

function rebuildCursor(item, meta) {
  const lines = fs.readFileSync(item.file, "utf8").split("\n").filter(Boolean).map(safeJson).filter(Boolean);
  const updated = meta?.updated_at || item.mtime;
  const span = Math.max(1000, item.mtime - (item.birth || item.mtime - lines.length * 1000));
  const start = updated - span;
  const events = [];
  const stamps = lines.map((_, i) => iso(lines.length <= 1 ? updated : start + ((updated - start) * i) / (lines.length - 1)));
  events.push({
    type: "session.created", session_id: item.id, agent: "cursor",
    title: meta?.title || undefined,
    parent_session_id: item.parent || undefined,
    metadata: { compensated: true, ...(item.parent ? { is_subagent: true } : {}) },
    started_at: stamps[0] || iso(updated),
    created_at: stamps[0] || iso(updated),
  });
  const pending = new Map();
  let turns = 0;
  let bucket = [];
  let bucketAt = stamps[0];
  const flush = (abort, at) => {
    if (abort || !bucket.length) { bucket = []; return; }
    const assistants = bucket.filter((r) => r.role === "assistant" || r.message?.role === "assistant");
    const last = assistants[assistants.length - 1];
    if (!last) { bucket = []; return; }
    const turnId = String(last.id || last.message?.id || `${item.id}-turn-${turns}`);
    events.push({
      type: "turn.completed", session_id: item.id, turn_id: turnId, message_id: turnId,
      model: "unknown", provider: "cursor", input_tokens: 0, output_tokens: 0,
      total_tokens: 0, duration_ms: 0, finish_reason: "stop", created_at: at,
    });
    bucket.forEach((r, idx) => {
      const role = r.role || r.message?.role;
      const content = textOf(r.message?.content ?? r.content);
      const mid = String(r.id || r.message?.id || `${turnId}-${role}-${idx}`);
      if (role === "user" || role === "assistant") {
        if (content) events.push({ type: "message", session_id: item.id, message_id: mid, role, content, created_at: at });
      }
      const blocks = r.message?.content || [];
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (b?.type === "tool_use") pending.set(String(b.id || b.call_id || ""), { name: b.name, args: b.input });
        }
      }
    });
    for (const [callId, pend] of NO_TOOLS ? [] : pending) {
      if (!pend.name || skipTool(pend.name)) continue;
      events.push({
        type: "tool.result", session_id: item.id, agent: "cursor", turn_id: turnId,
        tool_name: pend.name, call_id: callId, args: pend.args, duration_ms: 0, created_at: at,
      });
    }
    pending.clear();
    turns++;
    bucket = [];
  };
  lines.forEach((r, i) => {
    if (r.type === "turn_ended") {
      flush(String(r.status || "").includes("abort") || r.status === "error", stamps[i]);
      return;
    }
    const role = r.role || r.message?.role;
    if (role === "user" && bucket.length) flush(false, bucketAt);
    bucket.push(r);
    bucketAt = stamps[i];
  });
  flush(false, stamps[stamps.length - 1] || iso(updated));
  if (turns > 0) {
    events.push({
      type: "session.idle", session_id: item.id, agent: "cursor",
      ended_at: iso(updated), request_count: turns, created_at: iso(updated),
    });
  }
  const sorted = sortEvents(events);
  return { id: item.id, source: "cursor", agent: "cursor", title: meta?.title || "", parentId: item.parent || null, turnCount: turns, events: sorted, ...indexOf(sorted) };
}

export async function loadCursor(opts) {
  const base = cursorRoots();
  const titles = await loadCursorTitles();
  const items = [];
  if (base) walkCursorTranscripts(base, items, null);
  const sessions = [];
  for (const item of items) {
    if (opts.session && item.id !== opts.session) continue;
    const meta = titles.get(item.id);
    const when = iso(meta?.updated_at || item.mtime);
    if ((opts.startDate || opts.endDate) && !inWindow(when, opts.startDate, opts.endDate)) continue;
    try { sessions.push(rebuildCursor(item, meta)); } catch (e) {
      console.error(`跳过 Cursor transcript ${item.file}: ${e.message}`);
    }
  }
  console.error(`Cursor 窗口内会话 ${sessions.length}`);
  return { local: sessions.length, skippedHidden: 0, sessions };
}

/** Codex rollout 目录：~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl（回退到 sessions 根目录递归） */
function codexRoots() {
  const base = path.join(os.homedir(), ".codex", "sessions");
  return fs.existsSync(base) ? base : null;
}

function walkCodexRollouts(dir, out) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walkCodexRollouts(full, out); continue; }
    if (!entry.name.endsWith(".jsonl")) continue;
    if (!entry.name.startsWith("rollout-") && !entry.name.includes("rollout")) continue;
    try {
      const stat = fs.statSync(full);
      out.push({ file: full, mtime: stat.mtimeMs, birth: stat.birthtimeMs });
    } catch { /* ignore */ }
  }
}

export async function loadCodex(opts) {
  const base = codexRoots();
  const items = [];
  if (base) walkCodexRollouts(base, items);
  const sessions = [];
  for (const item of items) {
    const when = iso(item.mtime);
    if ((opts.startDate || opts.endDate) && !inWindow(when, opts.startDate, opts.endDate)) continue;
    if (opts.session && !path.basename(item.file).includes(opts.session)) continue;
    try {
      const events = rebuildCodexRollout(item.file, fs, { safeJson, iso });
      const id = events[0]?.session_id;
      if (opts.session && id !== opts.session) continue;
      if (!events.some((e) => e.type === "turn.completed")) continue;
      const sorted = sortEvents(events);
      sessions.push({ id, source: "codex", agent: "codex", title: "", parentId: null, events: sorted, ...indexOf(sorted) });
    } catch (e) {
      console.error(`跳过 Codex rollout ${item.file}: ${e.message}`);
    }
  }
  console.error(`Codex 窗口内会话 ${sessions.length}`);
  return { local: sessions.length, skippedHidden: 0, sessions };
}

/** CodeBuddy IDE：只遍历 history 索引层，不递归读取体积较大的消息目录；多个分区的同 ID 会话去重。 */
export function loadCodeBuddyHistory(opts) {
  const base = path.join(os.homedir(), "Library", "Application Support", "CodeBuddyExtension", "Data");
  const sessions = new Map();
  const dirs = (dir) => {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name)); }
    catch { return []; }
  };
  for (const partition of dirs(base)) {
    const ide = path.join(partition, "CodeBuddyIDE");
    for (const root of [ide, ...dirs(ide)]) {
      for (const workspace of dirs(path.join(root, "history"))) {
        let index;
        try { index = safeJson(fs.readFileSync(path.join(workspace, "index.json"), "utf8")); } catch { continue; }
        for (const c of index?.conversations || []) {
          if (!c.id || path.basename(c.id) !== c.id || (opts.session && c.id !== opts.session)) continue;
          const when = iso(c.lastMessageAt) || iso(c.createdAt);
          if ((opts.startDate || opts.endDate) && !inWindow(when, opts.startDate, opts.endDate)) continue;
          try {
            const events = sortEvents(rebuildCodeBuddyHistory(path.join(workspace, c.id, "index.json"), fs, { safeJson, iso }));
            if (!events.length) continue;
            const idx = indexOf(events);
            const old = sessions.get(c.id);
            if (old && old.turns.length + old.messages.length >= idx.turns.length + idx.messages.length) continue;
            sessions.set(c.id, { id: c.id, source: "codebuddy-ext", agent: "codebuddy", title: c.name || "", parentId: null, events, ...idx });
          } catch (e) { console.error(`跳过 CodeBuddy history ${c.id}: ${e.message}`); }
        }
      }
    }
  }
  console.error(`CodeBuddy IDE 窗口内会话 ${sessions.size}`);
  return { local: sessions.size, skippedHidden: 0, sessions: [...sessions.values()] };
}

async function apiGet(cfg, p) {
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(cfg.endpoint + p, { headers: { "X-API-Key": cfg.apiKey }, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status} ${p}`);
        await new Promise((r) => setTimeout(r, 800 * 2 ** i));
        continue;
      }
      return res;
    } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 800 * 2 ** i)); }
  }
  throw lastErr;
}

export async function fetchRemoteSessions(cfg) {
  const all = [];
  const seen = new Set();
  const limit = 200;
  for (let offset = 0; ; offset += limit) {
    const res = await apiGet(cfg, `/v1/sessions?limit=${limit}&offset=${offset}`);
    if (!res.ok) fail(`GET /v1/sessions 失败 HTTP ${res.status}。检查 endpoint=${cfg.endpoint} 与 apiKey 是否匹配当前服务。`);
    const page = await res.json();
    if (!Array.isArray(page)) fail("GET /v1/sessions 不是数组。服务端契约可能已变，请先看 skills/runmark。");
    for (const s of page) if (s?.id && !seen.has(s.id)) { seen.add(s.id); all.push(s); }
    process.stderr.write(`\r  远端会话 ${all.length}`);
    if (page.length < limit) break;
  }
  process.stderr.write("\n");
  return all;
}

async function fetchIdSet(cfg, urlPath, pick) {
  const ids = new Set();
  const limit = 500;
  for (let offset = 0; ; offset += limit) {
    const joiner = urlPath.includes("?") ? "&" : "?";
    const res = await apiGet(cfg, `${urlPath}${joiner}limit=${limit}&offset=${offset}`);
    if (!res.ok) return null;
    const body = await res.json();
    const arr = Array.isArray(body) ? body : (body.messages || body.turns || body.tool_calls || []);
    if (!Array.isArray(arr)) return ids;
    for (const row of arr) {
      const id = pick(row);
      if (id) ids.add(String(id));
    }
    if (arr.length < limit) break;
  }
  return ids;
}

async function deepDiff(cfg, local) {
  const base = `/v1/sessions/${encodeURIComponent(local.id)}`;
  const detRes = await apiGet(cfg, `${base}?turn_limit=5000&message_limit=5000`);
  let detail = null;
  if (detRes.ok) detail = await detRes.json();
  let remoteTurns = Array.isArray(detail?.turns) ? new Set(detail.turns.map((t) => String(t.id))) : null;
  let remoteMsgs = Array.isArray(detail?.messages) ? new Set(detail.messages.map((m) => String(m.id))) : null;
  if (!remoteTurns) remoteTurns = await fetchIdSet(cfg, `${base}/turns`, (t) => t.id || t.turn_id);
  if (!remoteMsgs) remoteMsgs = await fetchIdSet(cfg, `${base}/messages`, (m) => m.id || m.message_id);
  const remoteRc = Number(detail?.request_count ?? detail?.session?.request_count ?? NaN);
  if (!remoteTurns || !remoteMsgs) {
    if (Number.isFinite(remoteRc) && remoteRc < local.turnCount) {
      return { partial: true, degraded: true, missing_turns: local.turnCount - remoteRc, missing_messages: null };
    }
    if (!Number.isFinite(remoteRc)) return { partial: false, degraded: true };
    return { partial: false, degraded: true };
  }
  const missingTurns = local.turns.filter((id) => !remoteTurns.has(id));
  const missingMessages = local.messages.filter((id) => !remoteMsgs.has(id));
  return {
    partial: missingTurns.length > 0 || missingMessages.length > 0,
    degraded: false,
    missing_turns: missingTurns.length,
    missing_messages: missingMessages.length,
    missing_turn_ids: missingTurns,
    missing_message_ids: missingMessages,
  };
}

export function loadGrok(opts) {
  const grokHome = process.env.GROK_HOME?.trim() || path.join(os.homedir(), ".grok");
  const root = path.join(grokHome, "sessions");
  const sessions = [];
  if (!fs.existsSync(root)) return { local: 0, skippedHidden: 0, sessions };
  for (const cwdDir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!cwdDir.isDirectory()) continue;
    const cwdPath = path.join(root, cwdDir.name);
    for (const sessDir of fs.readdirSync(cwdPath, { withFileTypes: true })) {
      if (!sessDir.isDirectory()) continue;
      const full = path.join(cwdPath, sessDir.name);
      if (opts.session && sessDir.name !== opts.session) continue;
      let mtime;
      try {
        const updates = path.join(full, "updates.jsonl");
        const chat = path.join(full, "chat_history.jsonl");
        const st = fs.existsSync(updates) ? fs.statSync(updates) : fs.existsSync(chat) ? fs.statSync(chat) : fs.statSync(full);
        mtime = st.mtimeMs;
      } catch { continue; }
      if ((opts.startDate || opts.endDate) && !inWindow(iso(mtime), opts.startDate, opts.endDate)) continue;
      try {
        const events = rebuildGrokSession(full, fs, { safeJson, iso });
        const sorted = sortEvents(events);
        const turnCount = sorted.filter((e) => e.type === "turn.completed").length;
        const msgCount = sorted.filter((e) => e.type === "message").length;
        if (!turnCount && !msgCount) continue;
        sessions.push({
          id: sorted[0]?.session_id || sessDir.name,
          source: "grok",
          agent: "grok",
          title: sorted[0]?.title || "",
          parentId: null,
          turnCount,
          events: sorted,
          ...indexOf(sorted),
        });
      } catch (e) {
        console.error(`跳过 Grok session ${full}: ${e.message}`);
      }
    }
  }
  console.error(`Grok Build 窗口内会话 ${sessions.length}`);
  return { local: sessions.length, skippedHidden: 0, sessions };
}

export function loadAntigravity(opts) {
  const roots = ["antigravity-cli", "antigravity", "antigravity-ide"].map((name) => path.join(os.homedir(), ".gemini", name, "brain"));
  const byId = new Map();
  for (const brainDir of roots) {
    if (!fs.existsSync(brainDir)) continue;
    for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(entry.name)) continue;
      const sessionId = `antigravity:${entry.name}`;
      if (opts.session && opts.session !== sessionId && opts.session !== entry.name) continue;
      const logsDir = path.join(brainDir, entry.name, ".system_generated", "logs");
      const fullPath = path.join(logsDir, "transcript_full.jsonl");
      const compactPath = path.join(logsDir, "transcript.jsonl");
      const file = fs.existsSync(fullPath) ? fullPath : fs.existsSync(compactPath) ? compactPath : null;
      if (!file) continue;
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if ((opts.startDate || opts.endDate) && !inWindow(iso(st.mtimeMs), opts.startDate, opts.endDate)) continue;
      try {
        const events = rebuildAntigravityTranscript(file, fs, { safeJson, iso });
        if (!events.length) continue;
        const sorted = sortEvents(events);
        const turnCount = sorted.filter((e) => e.type === "turn.completed").length;
        const msgCount = sorted.filter((e) => e.type === "message").length;
        if (!turnCount && !msgCount) continue;
        if (!byId.has(sessionId)) {
          byId.set(sessionId, {
            id: sessionId,
            source: "antigravity",
            agent: "antigravity",
            title: "",
            parentId: null,
            turnCount,
            events: sorted,
            ...indexOf(sorted),
          });
        }
      } catch (e) {
        console.error(`跳过 Antigravity transcript ${file}: ${e.message}`);
      }
    }
  }
  const sessions = [...byId.values()];
  console.error(`Antigravity 窗口内会话 ${sessions.length}`);
  return { local: sessions.length, skippedHidden: 0, sessions };
}

export async function runCheck(opts) {
  const sources = {};
  const order = opts.source === "all"
    ? ["opencode", "claude", "cursor", "codex", "codebuddy-ext", "grok", "antigravity"]
    : [opts.source];
  for (const name of order) {
    if (name === "opencode") sources.opencode = await loadOpenCode(opts);
    else if (name === "claude") sources.claude = loadClaude(opts);
    else if (name === "cursor") sources.cursor = await loadCursor(opts);
    else if (name === "codex") sources.codex = await loadCodex(opts);
    else if (name === "codebuddy-ext") sources[name] = loadCodeBuddyHistory(opts);
    else if (name === "grok") sources.grok = loadGrok(opts);
    else if (name === "antigravity") sources.antigravity = loadAntigravity(opts);
    else fail("--source 只能是 opencode、claude、cursor、codex、codebuddy-ext、grok、antigravity 或 all");
  }
  const report = {
    generated_at: new Date().toISOString(),
    endpoint: opts.dryRun ? null : opts.cfg.endpoint,
    sources: {},
    missing_ids: [],
    partial_details: {},
  };
  let remote = new Map();
  if (!opts.dryRun) {
    const rows = await fetchRemoteSessions(opts.cfg);
    remote = new Map(rows.map((s) => [s.id, s]));
    console.error(`远端合计 ${remote.size}`);
  }
  for (const [name, bag] of Object.entries(sources)) {
    const bucket = { local_sessions: bag.sessions.length, missing: 0, partial: 0, complete: 0, skipped_hidden: bag.skippedHidden || 0 };
    for (const local of bag.sessions) {
      if (local.turnCount === 0 && !local.messages?.length) { bucket.complete++; continue; }
      // 列表接口只含顶层会话（parent_session_id IS NULL），带 parent 的 subagent
      // 即使已补进服务端也不会出现在 remote 集合里——用单查详情区分真 missing / 已存在
      if (!opts.dryRun && !remote.has(local.id) && local.parentId) {
        const probe = await apiGet(opts.cfg, `/v1/sessions/${encodeURIComponent(local.id)}`);
        if (probe.ok) remote.set(local.id, await probe.json());
      }
      if (opts.dryRun || !remote.has(local.id)) {
        if (!opts.dryRun) {
          bucket.missing++;
          report.missing_ids.push(local.id);
        }
        continue;
      }
      if (!opts.deep) { bucket.complete++; continue; }
      // Cursor 本地 JSONL 不含实时 hook 的 generation_id，对远端已有会话不能按合成 turn_id 补 partial，避免产生 0-token 重复脏 turn
      if (name === "cursor") { bucket.complete++; continue; }
      const diff = await deepDiff(opts.cfg, local);
      if (diff.partial) {
        bucket.partial++;
        report.partial_details[local.id] = {
          missing_turns: diff.missing_turns,
          missing_messages: diff.missing_messages,
          degraded: !!diff.degraded,
          missing_turn_ids: diff.missing_turn_ids,
          missing_message_ids: diff.missing_message_ids,
          source: name,
        };
      } else bucket.complete++;
    }
    if (opts.dryRun) {
      bucket.missing = 0;
      bucket.note = "dry-run 未访问服务端";
    }
    report.sources[name] = bucket;
    console.error(`${name}: 本地窗口 ${bucket.local_sessions} missing ${bucket.missing} partial ${bucket.partial} complete ${bucket.complete} 隐藏 ${bucket.skipped_hidden}`);
  }
  report._local = {};
  for (const [name, bag] of Object.entries(sources)) {
    report._local[name] = bag.sessions.map((s) => ({ id: s.id, turnCount: s.turnCount, turns: s.turns, messages: s.messages }));
  }
  return report;
}

function publicReport(report) {
  const { _local, ...rest } = report;
  return rest;
}

async function main() {
  if (hasFlag("--help") || hasFlag("-h")) { help(); return; }
  const source = arg("--source", "all");
  const startDate = arg("--start-date");
  const endDate = arg("--end-date");
  const dryRun = hasFlag("--dry-run");
  const opts = {
    source, startDate, endDate, dryRun,
    deep: !hasFlag("--no-deep"),
    db: arg("--db"),
    roots: arg("--roots"),
    session: arg("--session"),
    cfg: dryRun ? { endpoint: "", apiKey: "" } : loadConfig(),
  };
  const report = await runCheck(opts);
  const out = arg("--out", path.join(os.tmpdir(), `runmark-check-${Date.now()}.json`));
  const pub = publicReport(report);
  fs.writeFileSync(out, JSON.stringify(pub, null, 2));
  const side = out + ".local.json";
  fs.writeFileSync(side, JSON.stringify(report._local));
  console.log(JSON.stringify({ out, ...pub.sources, missing: pub.missing_ids.length, partial: Object.keys(pub.partial_details).length }, null, 2));
  console.error(`报告已写入 ${out}`);
  console.error(`本地 ID 索引 ${side}（补偿差集用，勿提交）`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main().catch((e) => fail(e.stack || e.message));
