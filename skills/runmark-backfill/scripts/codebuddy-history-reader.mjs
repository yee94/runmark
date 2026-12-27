/**
 * CodeBuddy 扩展 history：工作区 hash/index.json 列 conversations，
 * <conversation id>/index.json 列 messages/requests，messages/<id>.json 的 message/extra 为 JSON 字符串。
 * requests[].usage 是请求级用量；无 usage 时仅保留消息，不估算 token。
 */
import path from "node:path";
import { inferProvider } from "./provider.mjs";

/** 重建会话 index.json，返回 check.mjs 通用事件数组（只读）。 */
export function rebuildCodeBuddyHistory(file, fs, util) {
  const { safeJson, iso } = util;
  const read = (p) => { try { return safeJson(fs.readFileSync(p, "utf8")); } catch { return null; } };
  const dir = path.dirname(file);
  const id = path.basename(dir);
  const index = read(file);
  if (!index) return [];
  const workspace = read(path.join(dir, "..", "index.json"));
  const meta = workspace?.conversations?.find((c) => c.id === id) || {};
  const started = iso(meta.createdAt) || new Date(0).toISOString();
  const ended = iso(meta.lastMessageAt) || started;
  const encoded = path.basename(path.resolve(dir, "../../.."));
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const directory = path.isAbsolute(decoded) && Buffer.from(decoded).toString("base64").replace(/=+$/, "") === encoded.replace(/=+$/, "") ? decoded : undefined;
  const events = [{
    type: "session.created", session_id: id, agent: "codebuddy", title: meta.name || undefined, directory,
    metadata: { compensated: true, source: "codebuddy-ext" }, started_at: started, created_at: started,
  }];
  const messages = new Map();
  for (const item of index.messages || []) {
    if (!item.id || path.basename(item.id) !== item.id || messages.has(item.id)) continue;
    const row = read(path.join(dir, "messages", item.id + ".json"));
    if (!row) continue;
    const message = typeof row.message === "string" ? safeJson(row.message) : row.message;
    const extra = typeof row.extra === "string" ? safeJson(row.extra) : row.extra;
    const role = message?.role || row.role || item.role;
    const content = typeof message?.content === "string" ? message.content
      : Array.isArray(message?.content) ? message.content.filter((b) => b?.type === "text" && b.text).map((b) => b.text).join("\n") : "";
    const at = iso(row.timestamp || extra?.timestamp) || (role === "user" ? started : ended);
    messages.set(item.id, { model: extra?.modelId, at });
    if ((role === "user" || role === "assistant") && content) {
      events.push({
        type: "message", session_id: id, message_id: item.id, role, content,
        model: extra?.modelId || undefined, provider: inferProvider(extra?.modelId, "codebuddy"), created_at: at,
      });
    }
  }
  const seen = new Set();
  const num = (v) => typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;
  let turns = 0;
  for (const request of index.requests || []) {
    if (!request.id || seen.has(request.id) || !request.usage) continue;
    seen.add(request.id);
    const u = request.usage;
    if (![u.inputTokens, u.outputTokens, u.totalTokens].some((v) => typeof v === "number")) continue;
    const input = num(u.inputTokens);
    const output = num(u.outputTokens);
    const last = (request.messages || []).map((mid) => messages.get(mid)).filter(Boolean).pop();
    events.push({
      type: "turn.completed", session_id: id, turn_id: request.id, message_id: request.id,
      model: last?.model || "unknown", provider: inferProvider(last?.model, "codebuddy"), input_tokens: input, output_tokens: output,
      total_tokens: num(u.totalTokens) || input + output, duration_ms: 0,
      finish_reason: request.state === "complete" ? "stop" : request.state || "unknown", created_at: last?.at || ended,
    });
    turns++;
  }
  events.push({ type: "session.idle", session_id: id, agent: "codebuddy", ended_at: ended, request_count: turns, created_at: ended });
  return events;
}
