/**
 * Antigravity 本地 transcript 重建（与 packages/plugin-antigravity/src/map.ts 口径对齐）
 *
 * 目录：~/.gemini/{antigravity-cli,antigravity,antigravity-ide}/brain/<uuid>/.system_generated/logs/transcript.jsonl
 */
import path from "node:path";
import { inferProvider } from "./provider.mjs";

function obj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

function str(v) {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function uint(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}

function userText(v) {
  const content = str(v);
  if (!content) return undefined;
  if (content.startsWith("<USER_REQUEST>")) {
    return str(content.match(/^<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/)?.[1]);
  }
  return content;
}

export function rebuildAntigravityTranscript(file, fs, util) {
  const { safeJson, iso } = util;
  // .../<uuid>/.system_generated/logs/transcript.jsonl
  const uuid = path.basename(path.resolve(file, "../../.."));
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(uuid)) return [];
  const sessionId = `antigravity:${uuid}`;

  const rows = new Map();
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  for (const line of lines) {
    const row = obj(safeJson(line));
    const step = uint(row?.step_index);
    if (row && step !== undefined) rows.set(step, row);
  }
  const ordered = [...rows.entries()].sort((a, b) => a[0] - b[0]);
  if (!ordered.length) return [];

  let firstAt = null;
  let lastAt = null;
  let sessionModel;
  const events = [];
  let turns = 0;

  for (const [step, row] of ordered) {
    const createdAt = iso(row.created_at);
    if (!createdAt) continue;
    if (!firstAt || createdAt < firstAt) firstAt = createdAt;
    if (!lastAt || createdAt > lastAt) lastAt = createdAt;

    if (row.source === "USER_EXPLICIT" && row.type === "USER_INPUT" && row.status === "DONE") {
      const prompt = userText(row.content);
      if (prompt) {
        events.push({
          type: "message",
          session_id: sessionId,
          client_id: "antigravity",
          message_id: `${sessionId}:user:${step}`,
          dedupe_by_content: false,
          role: "user",
          content: prompt,
          created_at: createdAt,
        });
      }
      continue;
    }

    if (row.source !== "MODEL" || row.type !== "PLANNER_RESPONSE" || row.status !== "DONE") continue;
    const rowModel = str(row.model);
    if (rowModel) sessionModel = rowModel;
    const content = str(row.content);
    if (content) {
      events.push({
        type: "message",
        session_id: sessionId,
        client_id: "antigravity",
        message_id: `${sessionId}:assistant:${step}`,
        role: "assistant",
        content,
        model: rowModel,
        provider: rowModel ? inferProvider(rowModel) : undefined,
        created_at: createdAt,
      });
    }

    const input = uint(row.input_tokens);
    const output = uint(row.output_tokens);
    const cache = row.cache_read_tokens === undefined ? 0 : uint(row.cache_read_tokens);
    if (!rowModel || input === undefined || output === undefined || cache === undefined) continue;
    const total = input + output + cache;
    if (!Number.isSafeInteger(total) || total === 0) continue;
    turns += 1;
    events.push({
      type: "turn.completed",
      session_id: sessionId,
      client_id: "antigravity",
      turn_id: `${sessionId}:turn:${step}`,
      message_id: content ? `${sessionId}:assistant:${step}` : undefined,
      model: rowModel,
      provider: inferProvider(rowModel),
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cache,
      total_tokens: total,
      duration_ms: 0,
      created_at: createdAt,
    });
  }

  if (!events.length) return [];
  const startedAt = firstAt || new Date(0).toISOString();
  const endedAt = lastAt || startedAt;
  return [
    {
      type: "session.created",
      session_id: sessionId,
      agent: "antigravity",
      model: sessionModel,
      metadata: { compensated: true },
      started_at: startedAt,
      created_at: startedAt,
    },
    ...events,
    {
      type: "session.idle",
      session_id: sessionId,
      agent: "antigravity",
      ended_at: endedAt,
      request_count: turns,
      created_at: endedAt,
    },
  ];
}
