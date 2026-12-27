/**
 * Codex rollout JSONL 重建（与 packages/plugin-codex/src/transcript.ts 语义对齐）
 *
 * rollout 事件形态：
 *   { type: "session_meta", payload: { id, cwd, ... } }
 *   { type: "turn_context", payload: { turn_id, model, started_at } }
 *   { type: "response_item", payload: { type: "message"|"function_call"|"function_call_output", ... } }
 *   { type: "event_msg", payload: { type: "token_count"|"user_message"|"thread_settings_applied"|"task_started"|"task_complete", ... } }
 *
 * token 口径：token_count 的 total_token_usage 是累计值，按 turn 取增量；
 * input 要扣掉 cached_input_tokens（已缓存部分单列 cache_read）。
 */
import { inferProvider } from "./provider.mjs";

const FAST_PRICED_MODELS = new Set([
  "gpt-5.4",
  "gpt-5.5",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
]);

function normalizeCodexModelForServiceTier(model, serviceTier) {
  const normalizedModel = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (!normalizedModel) return model;
  const normalizedTier = typeof serviceTier === "string" ? serviceTier.trim().toLowerCase() : "";
  if ((normalizedTier === "fast" || normalizedTier === "priority") && FAST_PRICED_MODELS.has(normalizedModel)) {
    return `${normalizedModel}-fast`;
  }
  return normalizedModel;
}

function codexObject(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

function codexStr(v) {
  return typeof v === "string" ? v : undefined;
}

function codexNum(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function codexText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = codexObject(part);
      if (!p) return "";
      return typeof p.text === "string" ? p.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function isCodexSystemWrapper(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return true;
  return /^<(?:environment_context|permissions instructions|INSTRUCTIONS|AGENTS\.md)/i.test(trimmed);
}

/** 从 token_count 的 usage 快照取五个字段（cached/created 单列） */
function codexUsageSnapshot(raw) {
  const u = codexObject(raw);
  if (!u) return null;
  const inputRaw = codexNum(u.input_tokens);
  const cacheRead = codexNum(u.cached_input_tokens);
  const cacheWrite = codexNum(u.cache_creation_input_tokens);
  const output = codexNum(u.output_tokens);
  const reasoning = codexNum(u.reasoning_output_tokens);
  return {
    input: Math.max(0, inputRaw - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    total: codexNum(u.total_tokens) || inputRaw + output + reasoning,
  };
}

function codexUsageDelta(next, prev) {
  const pick = (a, b) => Math.max(0, a - b);
  return {
    input: pick(next.input, prev.input),
    cacheRead: pick(next.cacheRead, prev.cacheRead),
    cacheWrite: pick(next.cacheWrite, prev.cacheWrite),
    output: pick(next.output, prev.output),
    reasoning: pick(next.reasoning, prev.reasoning),
  };
}

/**
 * 重建一个 Codex rollout 会话，返回 check.mjs 通用事件数组。
 * @param {string} file rollout JSONL 绝对路径
 * @param {{ readFileSync: Function }} fs
 * @param {{ safeJson: Function, iso: Function }} util
 */
export function rebuildCodexRollout(file, fs, util) {
  const { safeJson } = util;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const records = lines.map(safeJson).filter(Boolean);

  let sessionId = null;
  let directory = null;
  let activeModel = "unknown";
  let activeServiceTier;
  let firstAt = null;
  let lastAt = null;
  const turnsById = new Map();
  const order = [];
  let activeTurnId = null;
  let lastTotal = null;

  const touchTime = (t) => {
    if (!t) return;
    if (!firstAt || t < firstAt) firstAt = t;
    if (!lastAt || t > lastAt) lastAt = t;
  };

  const turnOf = (id, modelHint) => {
    const resolvedModel = normalizeCodexModelForServiceTier(modelHint || activeModel, activeServiceTier) || "unknown";
    if (!turnsById.has(id)) {
      turnsById.set(id, {
        id,
        model: resolvedModel,
        provider: inferProvider(resolvedModel, "openai"),
        userMessages: [],
        seenUserTexts: new Set(),
        messages: [],
        calls: new Map(),
        tools: [],
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
        startedAt: null,
        completedAt: null,
      });
      order.push(id);
    }
    const t = turnsById.get(id);
    if (modelHint) {
      t.model = resolvedModel;
      t.provider = inferProvider(resolvedModel, "openai");
    }
    touchTime(t.startedAt);
    return t;
  };

  const recordUserMessage = (turnId, id, text, at) => {
    if (!turnId || !text || isCodexSystemWrapper(text)) return;
    const t = turnOf(turnId);
    const key = text.trim();
    if (t.seenUserTexts.has(key)) return;
    t.seenUserTexts.add(key);
    t.userMessages.push({
      id: id || `${turnId}-user-${t.userMessages.length + 1}`,
      text,
      at,
    });
  };

  for (const rec of records) {
    const type = codexStr(rec.type);
    const payload = codexObject(rec.payload) || {};
    const ts = util.iso(Date.parse(rec.timestamp || "")) || undefined;
    touchTime(ts);

    if (type === "session_meta") {
      sessionId = sessionId || codexStr(payload.id) || null;
      directory = directory || codexStr(payload.cwd) || null;
      const metaModel = codexStr(payload.model);
      if (metaModel) activeModel = metaModel;
      continue;
    }

    const payloadType = codexStr(payload.type);

    if (type === "event_msg" && payloadType === "thread_settings_applied") {
      const settings = codexObject(payload.thread_settings);
      activeModel = codexStr(settings?.model) || activeModel;
      activeServiceTier = codexStr(settings?.service_tier) ?? activeServiceTier;
      continue;
    }

    if (type === "turn_context") {
      const turnId = codexStr(payload.turn_id);
      if (!turnId) continue;
      activeTurnId = turnId;
      const m = codexStr(payload.model);
      if (m) activeModel = m;
      const t = turnOf(turnId, activeModel);
      const started = payload.started_at ? util.iso(Number(payload.started_at) * 1000) : ts;
      if (started && !t.startedAt) t.startedAt = started;
      touchTime(t.startedAt);
      continue;
    }

    if (type === "event_msg" && payloadType === "task_started") {
      const turnId = codexStr(payload.turn_id);
      if (turnId) {
        activeTurnId = turnId;
        const t = turnOf(turnId);
        const started = payload.started_at ? util.iso(Number(payload.started_at) * 1000) : ts;
        if (started && !t.startedAt) t.startedAt = started;
        touchTime(t.startedAt);
      }
      continue;
    }

    if (type === "event_msg" && payloadType === "user_message") {
      const turnId = codexStr(payload.turn_id) || activeTurnId || `turn-u-${order.length + 1}`;
      const text = codexStr(payload.message) || codexStr(payload.text) || codexText(payload.content);
      recordUserMessage(turnId, codexStr(payload.id), text, ts);
      continue;
    }

    if (type === "event_msg" && payloadType === "token_count") {
      const turnId = activeTurnId;
      if (!turnId) continue;
      const info = codexObject(payload.info);
      const total = codexUsageSnapshot(info?.total_token_usage);
      const last = codexUsageSnapshot(info?.last_token_usage);
      if (!total && !last) continue;
      let delta;
      if (total) {
        if (!lastTotal) {
          delta = last || total;
        } else {
          delta = codexUsageDelta(total, lastTotal);
        }
        lastTotal = total;
      } else {
        delta = last;
      }
      const t = turnOf(turnId);
      t.usage.input += delta.input;
      t.usage.cacheRead += delta.cacheRead;
      t.usage.cacheWrite += delta.cacheWrite;
      t.usage.output += delta.output;
      t.usage.reasoning += delta.reasoning;
      continue;
    }

    if (type === "response_item") {
      const itemType = payloadType;
      const turnId = codexStr(payload.turn_id) || activeTurnId;
      if (itemType === "message" && codexStr(payload.role) === "user") {
        const targetTurnId = turnId || `turn-u-${order.length + 1}`;
        recordUserMessage(targetTurnId, codexStr(payload.id), codexText(payload.content), ts);
        continue;
      }
      if (itemType === "message" && codexStr(payload.role) === "assistant") {
        if (!turnId) continue;
        const text = codexText(payload.content);
        if (!text) continue;
        const t = turnOf(turnId);
        t.messages.push({
          id: codexStr(payload.id) || `${turnId}-assistant-${t.messages.length + 1}`,
          text,
          at: ts,
        });
        if (ts) t.completedAt = ts;
        continue;
      }
      if (itemType === "function_call" || itemType === "custom_tool_call") {
        if (!turnId) continue;
        const callId = codexStr(payload.call_id) || codexStr(payload.id);
        const name = codexStr(payload.name) || itemType;
        if (!callId) continue;
        turnOf(turnId).calls.set(callId, { id: callId, name, at: ts });
        continue;
      }
      if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        const callId = codexStr(payload.call_id);
        if (!callId) continue;
        for (const t of turnsById.values()) {
          const call = t.calls.get(callId);
          if (!call) continue;
          t.tools.push({ ...call, output: codexStr(payload.output) || "", at: ts });
          break;
        }
        continue;
      }
    }

    if (type === "event_msg" && payloadType === "task_complete") {
      const turnId = codexStr(payload.turn_id) || activeTurnId;
      if (turnId && turnsById.has(turnId) && ts) turnsById.get(turnId).completedAt = ts;
    }
  }

  const sessionIdFinal = sessionId || "codex-unknown";
  const startedAt = firstAt || new Date(0).toISOString();
  const endedAt = lastAt || startedAt;
  const sessionModel = normalizeCodexModelForServiceTier(activeModel, activeServiceTier);
  const events = [{
    type: "session.created",
    session_id: sessionIdFinal,
    agent: "codex",
    model: sessionModel !== "unknown" ? sessionModel : undefined,
    provider: inferProvider(sessionModel, "openai"),
    directory: directory || undefined,
    metadata: { compensated: true },
    started_at: startedAt,
    created_at: startedAt,
  }];

  let emittedTurns = 0;
  for (const turnId of order) {
    const t = turnsById.get(turnId);
    const u = t.usage;
    const totalTokens = u.input + u.cacheRead + u.cacheWrite + u.output + u.reasoning;
    const at = t.completedAt || t.startedAt || startedAt;
    for (const um of t.userMessages) {
      events.push({
        type: "message",
        session_id: sessionIdFinal,
        message_id: um.id,
        role: "user",
        content: um.text,
        created_at: um.at || t.startedAt || at,
      });
    }
    if (!totalTokens && !t.messages.length && !t.tools.length) continue;
    const finalMessageId = t.messages[t.messages.length - 1]?.id || turnId;
    if (totalTokens > 0) {
      emittedTurns += 1;
      events.push({
        type: "turn.completed",
        session_id: sessionIdFinal,
        turn_id: turnId,
        message_id: finalMessageId,
        model: t.model || "unknown",
        provider: t.provider || inferProvider(t.model, "openai"),
        input_tokens: u.input,
        output_tokens: u.output,
        cache_read_tokens: u.cacheRead,
        cache_write_tokens: u.cacheWrite,
        reasoning_tokens: u.reasoning,
        total_tokens: totalTokens,
        duration_ms: t.startedAt && t.completedAt ? Math.max(0, Date.parse(t.completedAt) - Date.parse(t.startedAt)) : 0,
        finish_reason: "stop",
        created_at: at,
      });
    }
    for (const m of t.messages) {
      events.push({
        type: "message",
        session_id: sessionIdFinal,
        message_id: m.id,
        role: "assistant",
        content: m.text,
        model: t.model !== "unknown" ? t.model : undefined,
        provider: t.provider || inferProvider(t.model, "openai"),
        created_at: m.at || at,
      });
    }
    for (const tool of t.tools) {
      events.push({
        type: "tool.result",
        session_id: sessionIdFinal,
        agent: "codex",
        turn_id: turnId,
        tool_name: tool.name,
        call_id: tool.id,
        output_text: tool.output ? tool.output.slice(0, 20_000) : undefined,
        duration_ms: 0,
        created_at: tool.at || at,
      });
    }
  }

  if (emittedTurns > 0) {
    events.push({
      type: "session.idle",
      session_id: sessionIdFinal,
      agent: "codex",
      ended_at: endedAt,
      request_count: emittedTurns,
      created_at: endedAt,
    });
  }
  return events;
}
