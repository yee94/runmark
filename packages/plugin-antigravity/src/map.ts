import { hostname } from "node:os";
import type { IngestEvent } from "@agent-tracker/shared";
import { object, readTranscript, text, uint, userText } from "./transcript";

export const hookEvents = ["SessionStart", "PreInvocation", "PostToolUse", "Stop"] as const;
export type HookEvent = typeof hookEvents[number];
type Options = { includeMessages: boolean; includeToolOutput: boolean; appDataRoot?: string };

function provider(model: string): string {
  if (/^gemini(?:[-\s]|$)/i.test(model)) return "google";
  if (/^claude(?:[-\s]|$)/i.test(model)) return "anthropic";
  if (/^gpt(?:[-\s]|$)/i.test(model)) return "openai";
  return "unknown";
}

function timestamp(value: unknown): string | undefined {
  const date = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? new Date(date).toISOString() : undefined;
}

function userRow(row: Record<string, unknown>): boolean {
  return row.source === "USER_EXPLICIT" && row.type === "USER_INPUT" && row.status === "DONE";
}

export function mapHook(event: HookEvent, input: unknown, options: Options, now = new Date().toISOString()): IngestEvent[] {
  const payload = object(input);
  const id = text(payload?.conversationId);
  if (!payload || !id || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return [];
  const session_id = `antigravity:${id}`;
  const model = text(payload.modelName);
  const firstInvocation = event === "PreInvocation" && payload.invocationNum === 0;
  if (event === "PreInvocation" && (!firstInvocation || !options.includeMessages)) return [];
  const rows = event === "Stop" || firstInvocation || (event === "PostToolUse" && options.includeToolOutput)
    ? readTranscript(payload.transcriptPath, id, options.appDataRoot)
    : new Map<number, Record<string, unknown>>();
  const session = {
    session_id,
    agent: "antigravity",
    model,
    directory: text(payload.cwd) ?? (Array.isArray(payload.workspacePaths) ? text(payload.workspacePaths[0]) : undefined),
    hostname: hostname(),
  };
  const events: IngestEvent[] = [{
    type: "session.created",
    ...session,
    metadata: event === "Stop" ? { antigravity_termination_reason: text(payload.terminationReason) } : undefined,
  }];
  const addMessage = (step: number, role: "user" | "assistant", content: string, created_at: string, model?: string) => {
    events.push({
      type: "message",
      session_id,
      client_id: "antigravity",
      message_id: `${session_id}:${role}:${step}`,
      dedupe_by_content: role === "user" ? false : undefined,
      role,
      content,
      created_at,
      model,
      provider: model ? provider(model) : undefined,
    });
  };

  if (firstInvocation) {
    const bound = uint(payload.initialNumSteps);
    if (bound !== undefined && bound > 0) {
      const step = bound - 1;
      const row = rows.get(step);
      // 若已看到非用户步骤，lastUserInput 可能只是后台任务唤醒时携带的旧快照。
      const prompt = row ? (userRow(row) ? userText(row.content) : undefined) : text(payload.lastUserInput);
      if (prompt) addMessage(step, "user", prompt, timestamp(row?.created_at) ?? now);
    }
  } else if (event === "PostToolUse") {
    const call = object(payload.toolCall);
    const name = text(call?.name);
    const step = uint(payload.stepIdx);
    const callId = step !== undefined ? `step:${step}` : text(call?.id);
    const row = step === undefined ? undefined : rows.get(step);
    if (name && callId) {
      events.push({
        type: "tool.result",
        session_id,
        agent: session.agent,
        tool_name: name,
        call_id: callId,
        args: options.includeToolOutput ? object(call?.args) : undefined,
        output_text: row?.source === "MODEL" && row.type === "GENERIC" && row.status === "DONE"
          ? text(row.content)
          : undefined,
        error: text(payload.error) ? (options.includeToolOutput ? text(payload.error) : "tool failed") : undefined,
        duration_ms: 0,
        created_at: timestamp(row?.created_at) ?? now,
      });
    }
  } else if (event === "Stop") {
    const latestPlanner = Math.max(-1, ...[...rows].filter(([, row]) => row.source === "MODEL" && row.type === "PLANNER_RESPONSE").map(([step]) => step));
    for (const [step, row] of rows) {
      const created_at = timestamp(row.created_at);
      if (!created_at) continue;
      if (userRow(row)) {
        const prompt = userText(row.content);
        if (options.includeMessages && prompt) addMessage(step, "user", prompt, created_at);
        continue;
      }
      if (options.includeToolOutput && row.source === "MODEL" && row.type === "GENERIC" && row.status === "DONE") {
        const planner = rows.get(step - 1);
        const calls = planner?.tool_calls;
        // 只补齐能与前一模型步骤唯一匹配的工具结果，不猜测并行工具的顺序。
        const call = planner?.source === "MODEL" && planner.type === "PLANNER_RESPONSE" &&
          Array.isArray(calls) && calls.length === 1 ? object(calls[0]) : undefined;
        const name = text(call?.name);
        const output = text(row.content);
        if (name && output) events.push({
          type: "tool.result",
          session_id,
          agent: session.agent,
          call_id: `step:${step}`,
          tool_name: name,
          args: object(call?.args),
          output_text: output,
          duration_ms: 0,
          created_at,
        });
      }
      if (row.source !== "MODEL" || row.type !== "PLANNER_RESPONSE" || row.status !== "DONE") continue;
      const rowModel = text(row.model) ?? (step === latestPlanner ? model : undefined);
      const content = options.includeMessages ? text(row.content) : undefined;
      if (content) addMessage(step, "assistant", content, created_at, rowModel);
      const input = uint(row.input_tokens);
      const output = uint(row.output_tokens);
      const cache = row.cache_read_tokens === undefined ? 0 : uint(row.cache_read_tokens);
      if (!rowModel || input === undefined || output === undefined || cache === undefined) continue;
      const total = input + output + cache;
      if (!Number.isSafeInteger(total) || total === 0) continue;
      events.push({
        type: "turn.completed",
        session_id,
        client_id: "antigravity",
        turn_id: `${session_id}:turn:${step}`,
        message_id: content ? `${session_id}:assistant:${step}` : undefined,
        model: rowModel,
        provider: provider(rowModel),
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache,
        total_tokens: total,
        duration_ms: 0,
        created_at,
      });
    }
    if (payload.fullyIdle === true) events.push({ ...session, type: "session.idle", ended_at: now });
  }
  return events;
}
