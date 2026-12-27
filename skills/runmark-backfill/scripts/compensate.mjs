#!/usr/bin/env node
/**
 * Runmark 数据补偿 — 发送
 *
 * 用途：把 check 报告里的 missing / partial 会话重建为 ingest 事件并 POST /v1/ingest。
 * 用法：
 *   node skills/agent-tracker-check/scripts/compensate.mjs --report /tmp/check-report.json
 *       [--dry-run] [--session <id>] [--force-session <id>] [--force-all]
 *       [--source opencode] [--start-date YYYY-MM-DD] [--end-date YYYY-MM-DD]
       [--db <path>] [--all-local] [--dry-run]
 *
 * 与实时插件对齐：事件按 created_at 升序；session.idle 必须带 request_count=本地 turn 总数
 * （服务端会用该字段覆写，缺省会把 request_count 清零）。
 * 幂等：~/.config/runmark/compensate/state.json 记录 done/failed；服务端 INSERT OR IGNORE。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { arg, hasFlag, fail, loadConfig, loadOpenCode, loadClaude, loadCursor, loadCodex, loadCodeBuddyHistory, loadGrok, loadAntigravity } from "./check.mjs";

const STATE = path.join(os.homedir(), ".config", "runmark", "compensate", "state.json");

function help() {
  console.log(`Runmark 补偿 compensate.mjs

  --report <check.json>     对账报告；省略则按 --source 现场重算（需能连上服务端除非 --dry-run）
  --dry-run                 不发送，打印统计，并输出首个会话的前 3 条事件 JSON
  --session <id>            只补偿这一条
  --force-session <id>      忽略 done 重做一条
  --force-all               忽略全部 done
  --trigger-agents          允许服务端实时 Agent 调度（默认携带 skip_agents=true 避免补报触发风暴）
  --source / --start-date / --db / --roots   与 check.mjs 相同
`);
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return { done: {}, failed: {} }; }
}
function saveState(state) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  const tmp = STATE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE);
}

async function collect(opts) {
  const source = opts.source || "all";
  const names = source === "all"
    ? ["opencode", "claude", "cursor", "codex", "codebuddy-ext", "grok", "antigravity"]
    : [source];
  const map = new Map();
  for (const name of names) {
    let bag;
    if (name === "opencode") bag = await loadOpenCode(opts);
    else if (name === "claude") bag = loadClaude(opts);
    else if (name === "cursor") bag = await loadCursor(opts);
    else if (name === "codex") bag = await loadCodex(opts);
    else if (name === "codebuddy-ext") bag = loadCodeBuddyHistory(opts);
    else if (name === "grok") bag = loadGrok(opts);
    else if (name === "antigravity") bag = loadAntigravity(opts);
    else fail("--source 只能是 opencode、claude、cursor、codex、codebuddy-ext、grok、antigravity 或 all");
    for (const s of bag.sessions) map.set(s.id, s);
  }
  return map;
}

function selectEvents(session, mode, detail) {
  if (mode === "missing" || detail?.degraded) return session.events;
  const turnIds = new Set(detail?.missing_turn_ids || []);
  const msgIds = new Set(detail?.missing_message_ids || []);
  const picked = session.events.filter((e) => {
    if (e.type === "turn.completed") return turnIds.has(String(e.turn_id));
    if (e.type === "message") return msgIds.has(String(e.message_id));
    if (e.type === "tool.result") return turnIds.has(String(e.turn_id || ""));
    if (e.type === "session.created" || e.type === "session.updated") return false;
    return false;
  });
  const idle = session.events.find((e) => e.type === "session.idle");
  if (idle) picked.push(idle);
  return picked;
}

// 网关（nginx）请求体上限约 1MiB，单块目标体积留出 multipart/headers 余量
export const MAX_BODY_BYTES = 768 * 1024;
const MAX_TEXT_CHARS = 200 * 1024;
const MAX_ARGS_BYTES = 50 * 1024;
const TRUNC_MARK = "\n…[truncated by compensate]";
const sizeOf = (e) => Buffer.byteLength(JSON.stringify(e));

// 按序列化体积贪心切块；单事件自身超限时仍单独成块
export function splitForSize(events, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let cur = [];
  let size = 0;
  for (const e of events) {
    const n = sizeOf(e) + 1;
    if (cur.length && size + n > maxBytes) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(e);
    size += n;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// 截断单事件的大字段（content / output_text / args），返回新对象
export function truncateEvent(e) {
  const out = { ...e };
  for (const k of ["content", "output_text"]) {
    if (typeof out[k] === "string" && out[k].length > MAX_TEXT_CHARS) out[k] = out[k].slice(0, MAX_TEXT_CHARS) + TRUNC_MARK;
  }
  if (out.args !== undefined && Buffer.byteLength(JSON.stringify(out.args) ?? "") > MAX_ARGS_BYTES) out.args = { truncated: true };
  return out;
}

async function postOnce(cfg, events, { skipAgents = true } = {}) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(cfg.endpoint + "/v1/ingest", {
        method: "POST",
        headers: { "X-API-Key": cfg.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(skipAgents ? { events, skip_agents: true } : { events }),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 180)}`);
        err.status = res.status;
        throw err;
      }
      const body = await res.json();
      return body.errors || [];
    } catch (e) {
      lastErr = e;
      // 413 重试无意义，交给上层缩小/截断
      if (e.status === 413) throw e;
      const wait = 200 * 2 ** i;
      console.error(`  批次失败（${i + 1}/3）: ${e.message}，${wait}ms 后重试`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

// 发送一块：413 → 多事件对半拆，单事件截断重发一次，仍失败则丢弃并记入 errors
async function sendChunk(cfg, events, truncated = false, opts = {}) {
  if (events.length === 1 && !truncated && sizeOf(events[0]) > MAX_BODY_BYTES) {
    return sendChunk(cfg, [truncateEvent(events[0])], true, opts);
  }
  try {
    return await postOnce(cfg, events, opts);
  } catch (e) {
    if (e.status !== 413) throw e;
    if (events.length > 1) {
      const mid = Math.ceil(events.length / 2);
      return [...await sendChunk(cfg, events.slice(0, mid), false, opts), ...await sendChunk(cfg, events.slice(mid), false, opts)];
    }
    if (!truncated) return sendChunk(cfg, [truncateEvent(events[0])], true, opts);
    const ev = events[0];
    console.error(`  丢弃超限事件 type=${ev.type} session_id=${ev.session_id} turn_id=${ev.turn_id ?? ""}`);
    return [{ type: ev.type, session_id: ev.session_id, turn_id: ev.turn_id, error: "HTTP 413 事件过大已丢弃" }];
  }
}

export async function postBatch(cfg, events, opts = {}) {
  const skipAgents = opts.skipAgents ?? !hasFlag("--trigger-agents");
  const errors = [];
  const chunks = splitForSize(events);
  for (let i = 0; i < chunks.length; i++) {
    errors.push(...await sendChunk(cfg, chunks[i], false, { skipAgents }));
    if (i + 1 < chunks.length) await new Promise((r) => setTimeout(r, 50));
  }
  return errors;
}

async function main() {
  if (hasFlag("--help") || hasFlag("-h")) { help(); return; }
  const dry = hasFlag("--dry-run");
  const cfg = dry ? loadConfig({ requireKey: false }) : loadConfig();
  const reportPath = arg("--report");
  let report = null;
  if (reportPath) {
    if (!fs.existsSync(reportPath)) fail(`找不到报告 ${reportPath}。先跑 check.mjs --out 该路径。`);
    report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  }
  const only = arg("--session") || arg("--force-session");
  const forceAll = hasFlag("--force-all");
  const forceOne = arg("--force-session");
  const opts = {
    source: arg("--source", "all"),
    startDate: arg("--start-date"),
    endDate: arg("--end-date"),
    db: arg("--db"),
    roots: arg("--roots"),
    session: only || undefined,
  };
  const local = await collect(opts);
  const state = loadState();
  state.done ||= {};
  state.failed ||= {};

  const jobs = [];
  if (hasFlag("--all-local")) {
    // 历史月份批量补偿：不做远端差集（逐条探针在大历史库上要几十分钟），
    // 直接重放全部有 turn 的本地会话——服务端按 ID INSERT OR IGNORE + 聚合只增不减，幂等
    for (const s of local.values()) if (s.turnCount > 0 || s.messages?.length) jobs.push({ id: s.id, mode: "missing" });
  } else if (report) {
    for (const id of report.missing_ids || []) jobs.push({ id, mode: "missing" });
    for (const [id, detail] of Object.entries(report.partial_details || {})) jobs.push({ id, mode: "partial", detail });
  } else if (dry) {
    for (const s of local.values()) if (s.turnCount > 0 || s.messages?.length) jobs.push({ id: s.id, mode: "missing" });
  } else {
    fail("没有 --report。请先 check.mjs 生成报告，或加 --all-local 全量重放，或 --dry-run 只预览。");
  }

  const filtered = jobs.filter((j) => !only || j.id === only);
  console.error(`待处理 ${filtered.length} 个会话（本地索引命中 ${[...local.keys()].length}）`);
  let shown = false;
  for (const job of filtered) {
    if (!forceAll && job.id !== forceOne && state.done[job.id] && !state.failed[job.id]) {
      console.error(`跳过已完成 ${job.id}`);
      continue;
    }
    const session = local.get(job.id);
    if (!session) {
      console.error(`本地没有 ${job.id}。若库在别的机器，请在对应机器运行或拷出后加 --db 指定路径。`);
      continue;
    }
    const events = selectEvents(session, job.mode, job.detail);
    console.error(`${job.mode} ${job.id} 事件 ${events.length} turns=${session.turnCount}`);
    if (dry && !shown) {
      console.log(JSON.stringify(events.slice(0, 3), null, 2));
      shown = true;
    }
    if (dry) continue;
    try {
      const errors = [];
      for (let i = 0; i < events.length; i += 40) {
        const chunk = events.slice(i, i + 40);
        errors.push(...await postBatch(cfg, chunk));
        if (i + 40 < events.length) await new Promise((r) => setTimeout(r, 200));
      }
      if (errors.length) throw new Error(JSON.stringify(errors).slice(0, 300));
      delete state.failed[job.id];
      state.done[job.id] = { at: new Date().toISOString(), events: events.length, mode: job.mode };
      saveState(state);
    } catch (e) {
      state.failed[job.id] = { at: new Date().toISOString(), error: String(e.message || e), mode: job.mode };
      saveState(state);
      console.error(`失败 ${job.id}: ${e.message}（已写入 state.failed，下次会自动重试）`);
    }
  }
  if (dry && !shown) console.log("[]");
  console.error(`状态文件 ${STATE}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main().catch((e) => fail(e.stack || e.message));
