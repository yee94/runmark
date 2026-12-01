import { timingSafeEqual } from "node:crypto";
import {
  PUBLIC_BOARD_CARD_LIMIT,
  PUBLIC_BOARD_EVENT_LIMIT,
  PUBLIC_BOARD_RANGES,
  PUBLIC_BOARD_TITLE_LIMIT,
  sanitizePublicBoardTitle,
  type PublicBoardMetrics,
  type PublicBoardRange,
  type PublicBoardWorkflow,
  PUBLIC_STATS_FAMILIES,
  PUBLIC_STATS_MAX_BATCH_DAYS,
  PUBLIC_STATS_MAX_HISTORY_DAYS,
  type PublicStatsFamilyUsage,
  type PublicStatsPayload,
} from "../../shared/src/public-stats";
import { boardSnapshot, isPublicBoardStage } from "./board";

type D1Result<T> = { results: T[] };
export interface D1Statement {
  bind(...values: Array<string | number>): D1Statement;
  all<T>(): Promise<D1Result<T>>;
}
export interface D1Database {
  prepare(sql: string): D1Statement;
  batch<T>(statements: D1Statement[]): Promise<Array<D1Result<T>>>;
}

interface Env {
  DB: D1Database;
  ASSETS: { fetch(request: Request): Promise<Response> };
  INGEST_TOKEN?: string;
  SITE_TITLE?: string;
  SITE_BRAND?: string;
  DEMO_MODE?: string;
}

const MAX_BODY_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const ALLOWED_FAMILIES = new Set<string>(PUBLIC_STATS_FAMILIES);
const PUBLIC_CACHE = { "Cache-Control": "public, max-age=60, s-maxage=300" };
const NO_STORE = { "Cache-Control": "no-store" };
const EMPTY_WORKFLOW = { cards: [], events: [] };

function beijingDate(offset = 0) {
  return new Date(Date.now() + BEIJING_OFFSET_MS + offset * DAY_MS).toISOString().slice(0, 10);
}

function hasKeys(value: unknown, keys: string[], optional: string[] = []): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    keys.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => keys.includes(key) || optional.includes(key));
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(`${value}T`);
}

function isMinute(value: unknown, date: string) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value &&
    new Date(time + BEIJING_OFFSET_MS).toISOString().slice(0, 10) === date;
}

function validate(value: unknown): value is PublicStatsPayload {
  if (!hasKeys(value, ["days"]) || !Array.isArray(value.days) ||
      !value.days.length || value.days.length > PUBLIC_STATS_MAX_BATCH_DAYS) return false;
  const dates = new Set<string>();
  const today = beijingDate();
  for (const day of value.days) {
    if (!hasKeys(day, ["date", "version", "families"]) || !isDate(day.date) || day.date >= today ||
        dates.has(day.date) || !isCount(day.version) || day.version === 0 ||
        !Array.isArray(day.families) || day.families.length > ALLOWED_FAMILIES.size) return false;
    dates.add(day.date);
    const families = new Set<string>();
    for (const row of day.families) {
      if (!hasKeys(row, ["family", "tokens", "turns"]) || typeof row.family !== "string" ||
          !ALLOWED_FAMILIES.has(row.family) || families.has(row.family) ||
          !isCount(row.tokens) || !isCount(row.turns)) return false;
      families.add(row.family);
    }
  }
  return true;
}

async function authenticated(request: Request, token?: string) {
  const provided = request.headers.get("Authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token || !provided) return false;
  const encoder = new TextEncoder();
  const [actual, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(token)),
  ]);
  return timingSafeEqual(new Uint8Array(actual), new Uint8Array(expected));
}

function error(message: string, status: number, allow?: string) {
  return Response.json({ error: message }, {
    status,
    headers: allow ? { ...NO_STORE, Allow: allow } : NO_STORE,
  });
}

async function readPayload<T>(request: Request, isValid: (value: unknown) => value is T): Promise<T | Response> {
  const length = request.headers.get("Content-Length");
  if (length !== null && !/^\d+$/.test(length)) return error("Content-Length 无效", 400);
  if (Number(length) > MAX_BODY_BYTES) return error("请求体过大", 413);
  if (!request.body) return error("缺少请求体", 400);

  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > bytes.length) {
        void reader.cancel().catch(() => {});
        return error("请求体过大", 413);
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
    if (isValid(payload)) return payload;
  } catch {
    return error("请求体不是有效的 JSON", 400);
  } finally {
    reader.releaseLock();
  }
  return error("用量统计字段无效", 400);
}

async function ingest(request: Request, env: Env) {
  if (!await authenticated(request, env.INGEST_TOKEN)) return error("鉴权失败", 401);
  const payload = await readPayload(request, validate);
  if (payload instanceof Response) return payload;
  const days = JSON.stringify(payload.days);
  // 写入日版本前，删除和插入使用同一份旧版本判断；三个语句在同一事务内执行。
  const newer = `json_extract(incoming.value, '$.version') > COALESCE((
    SELECT version FROM day_versions WHERE date = json_extract(incoming.value, '$.date')
  ), 0)`;
  const [, , receipt] = await env.DB.batch<{ date: string }>([
    env.DB.prepare(`
      DELETE FROM daily_usage WHERE date IN (
        SELECT json_extract(incoming.value, '$.date') FROM json_each(?) AS incoming WHERE ${newer}
      )
    `).bind(days),
    env.DB.prepare(`
      INSERT INTO daily_usage (date, family, tokens, turns)
      SELECT json_extract(incoming.value, '$.date'), json_extract(usage.value, '$.family'),
        json_extract(usage.value, '$.tokens'), json_extract(usage.value, '$.turns')
      FROM json_each(?) AS incoming, json_each(incoming.value, '$.families') AS usage WHERE ${newer}
    `).bind(days),
    env.DB.prepare(`
      INSERT INTO day_versions (date, version, updated_at)
      SELECT json_extract(incoming.value, '$.date'), json_extract(incoming.value, '$.version'), ?
      FROM json_each(?) AS incoming WHERE ${newer}
      ON CONFLICT(date) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at
      WHERE excluded.version > day_versions.version
      RETURNING date
    `).bind(new Date().toISOString(), days),
  ]);
  const accepted = new Set(receipt!.results.map(({ date }) => date));
  const dates = payload.days.map(({ date }) => date);
  return Response.json({
    accepted: dates.filter((date) => accepted.has(date)),
    ignored: dates.filter((date) => !accepted.has(date)),
  }, { headers: NO_STORE });
}

function validateWorkflow(value: unknown): value is { version: number; workflow: PublicBoardWorkflow } {
  if (!hasKeys(value, ["version", "workflow"]) || !isCount(value.version) || !value.version) return false;
  const { workflow } = value;
  if (!hasKeys(workflow, ["cards", "events"]) || !Array.isArray(workflow.cards) || !Array.isArray(workflow.events) ||
      workflow.cards.length > PUBLIC_BOARD_CARD_LIMIT || workflow.events.length > PUBLIC_BOARD_EVENT_LIMIT) return false;
  const validId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{24}$/.test(id);
  const ids = new Set<string>();
  for (const card of workflow.cards) {
    if (!hasKeys(card, ["id", "stage", "date"], ["title", "time"]) || !validId(card.id) || ids.has(card.id) ||
        !isPublicBoardStage(card.stage) || !isDate(card.date) ||
        (card.title !== undefined && (typeof card.title !== "string" || card.title.length > PUBLIC_BOARD_TITLE_LIMIT)) ||
        (card.time !== undefined && !isMinute(card.time, card.date))) return false;
    ids.add(card.id);
  }
  const keys = new Set<string>();
  for (const event of workflow.events) {
    if (!hasKeys(event, ["id", "key", "from", "to", "date"], ["time"]) || !validId(event.id) || !ids.has(event.id) ||
        !validId(event.key) || keys.has(event.key) || (event.from !== null && !isPublicBoardStage(event.from)) ||
        !isPublicBoardStage(event.to) || event.from === event.to || !isDate(event.date) ||
        (event.time !== undefined && !isMinute(event.time, event.date))) return false;
    keys.add(event.key);
  }
  return true;
}

async function ingestWorkflow(request: Request, env: Env) {
  if (!await authenticated(request, env.INGEST_TOKEN)) return error("鉴权失败", 401);
  const payload = await readPayload(request, validateWorkflow);
  if (payload instanceof Response) return payload;
  for (const card of payload.workflow.cards) {
    if (card.title) card.title = sanitizePublicBoardTitle(card.title.replaceAll(env.INGEST_TOKEN!, "[已隐藏]"));
  }
  const { results } = await env.DB.prepare(`
    INSERT INTO public_board_workflow (id, version, payload) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET version = excluded.version, payload = excluded.payload
    WHERE excluded.version > public_board_workflow.version RETURNING version
  `).bind(payload.version, JSON.stringify(payload.workflow)).all<{ version: number }>();
  if (!results.length) return error("事项流转版本已过期", 409);
  return Response.json(results[0], { headers: NO_STORE });
}

const isRange = (value: unknown): value is PublicBoardRange => PUBLIC_BOARD_RANGES.some((range) => range === value);
const USAGE_KEYS = ["tokens", "turns", "usd", "cny"];

function isNumberRecord(value: unknown, keys: string[]) {
  return hasKeys(value, keys) && Object.values(value).every((field) => typeof field === "number" && Number.isFinite(field));
}

function validateBoardMetrics(value: unknown): value is { range: PublicBoardRange; version: number; metrics: PublicBoardMetrics } {
  if (!hasKeys(value, ["range", "version", "metrics"]) || !isRange(value.range) || !isCount(value.version) ||
      value.version === 0 || value.version > 8.64e15) return false;
  const { metrics } = value;
  if (!hasKeys(metrics, ["stats", "live", "cumulative", "heatmap", "models"]) ||
      !isNumberRecord(metrics.stats, USAGE_KEYS) ||
      !isNumberRecord(metrics.live, ["active_sessions", "today_sessions", "per_min_tokens", "per_min_usd", "per_min_cny"]) ||
      !isNumberRecord(metrics.cumulative, [...USAGE_KEYS, "days", "sessions", "tool_calls", "lines_changed", "done_matters", "total_matters"]) ||
      !Array.isArray(metrics.heatmap) || metrics.heatmap.length !== 42 ||
      !Array.isArray(metrics.models) || metrics.models.length > 8) return false;
  return metrics.heatmap.every((day) => hasKeys(day, ["date", "tokens", "turns", "hours"]) &&
    isDate(day.date) && Number.isSafeInteger(day.tokens) && Number.isSafeInteger(day.turns) &&
    Array.isArray(day.hours) && day.hours.length === 24 && day.hours.every(Number.isSafeInteger)) &&
    metrics.models.every((model) => {
      if (!hasKeys(model, [...USAGE_KEYS, "model"]) || typeof model.model !== "string" ||
          !model.model || model.model.length > 160) return false;
      const { model: _name, ...usage } = model;
      return isNumberRecord(usage, USAGE_KEYS);
    });
}

async function ingestBoardMetrics(request: Request, env: Env) {
  if (!await authenticated(request, env.INGEST_TOKEN)) return error("鉴权失败", 401);
  const payload = await readPayload(request, validateBoardMetrics);
  if (payload instanceof Response) return payload;
  const { results } = await env.DB.prepare(`
    INSERT INTO public_board_metrics (range, version, payload) VALUES (?, ?, ?)
    ON CONFLICT(range) DO UPDATE SET version = excluded.version, payload = excluded.payload
    WHERE excluded.version > public_board_metrics.version RETURNING version
  `).bind(payload.range, payload.version, JSON.stringify(payload.metrics)).all<{ version: number }>();
  if (!results.length) return error("看板统计版本已过期", 409);
  return Response.json(results[0], { headers: NO_STORE });
}

async function projectBoard(url: URL, env: Env) {
  const range = url.searchParams.get("range") ?? "today";
  if (!isRange(range)) return error("统计区间无效", 400);
  const title = env.SITE_TITLE || "项目实况";
  if (env.DEMO_MODE === "true") return Response.json(boardSnapshot(title, true, range, [], EMPTY_WORKFLOW), { headers: NO_STORE });
  const [storedMetrics, workflow] = await Promise.all([
    env.DB.prepare("SELECT version, payload FROM public_board_metrics WHERE range = ?").bind(range).all<{ version: number; payload: string }>(),
    env.DB.prepare("SELECT payload FROM public_board_workflow WHERE id = 1").all<{ payload: string }>(),
  ]);
  const events = workflow.results[0];
  const metrics = storedMetrics.results[0];
  const usage = metrics ? [] : (await env.DB.prepare("SELECT date, family, tokens, turns FROM daily_usage ORDER BY date, family")
    .all<PublicStatsFamilyUsage & { date: string }>()).results;
  return Response.json(boardSnapshot(title, false, range, usage, events ? JSON.parse(events.payload) : EMPTY_WORKFLOW,
    metrics ? { version: metrics.version, metrics: JSON.parse(metrics.payload) } : undefined), { headers: NO_STORE });
}

async function daily(url: URL, db: D1Database) {
  const raw = url.searchParams.get("days");
  const days = raw === null ? 90 : Number(raw);
  if ((raw !== null && !/^\d+$/.test(raw)) || !Number.isInteger(days) || days < 1 || days > PUBLIC_STATS_MAX_HISTORY_DAYS) {
    return error(`days 必须是 1 到 ${PUBLIC_STATS_MAX_HISTORY_DAYS} 的整数`, 400);
  }
  const from = beijingDate(-days);
  const to = beijingDate(-1);
  const { results } = await db.prepare(`
    SELECT date, family, tokens, turns FROM daily_usage WHERE date BETWEEN ? AND ? ORDER BY date, family
  `).bind(from, to).all<PublicStatsFamilyUsage & { date: string }>();
  return Response.json({ from, to, rows: results }, { headers: PUBLIC_CACHE });
}

async function summary(env: Env) {
  const { results } = await env.DB.prepare(`
    SELECT family, SUM(tokens) AS tokens, SUM(turns) AS turns,
      (SELECT COUNT(DISTINCT date) FROM daily_usage) AS active_days
    FROM daily_usage GROUP BY family ORDER BY tokens DESC, family ASC
  `).all<PublicStatsFamilyUsage & { active_days: number }>();
  const families = results.map(({ family, tokens, turns }) => ({ family, tokens, turns }));
  const tokens = families.reduce((total, row) => total + row.tokens, 0);
  const turns = families.reduce((total, row) => total + row.turns, 0);
  return Response.json({
    ...(env.SITE_TITLE ? { title: env.SITE_TITLE } : {}),
    ...(env.DEMO_MODE === "true" ? { demo: true } : {}),
    tokens,
    turns,
    active_days: results[0]?.active_days ?? 0,
    families: families.map((row) => ({ ...row, share: tokens ? row.tokens / tokens : 0 })),
  }, { headers: PUBLIC_CACHE });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/ingest") {
        if (request.method !== "POST") return error("不支持该方法", 405, "POST");
        return await ingest(request, env);
      }
      if (url.pathname === "/api/ingest/workflow") {
        if (request.method !== "POST") return error("不支持该方法", 405, "POST");
        return await ingestWorkflow(request, env);
      }
      if (url.pathname === "/api/ingest/board") {
        if (request.method !== "POST") return error("不支持该方法", 405, "POST");
        return await ingestBoardMetrics(request, env);
      }
      if (request.method !== "GET" && request.method !== "HEAD") return error("不支持该方法", 405, "GET, HEAD");
      let response: Response;
      switch (url.pathname) {
        case "/v1/project-boards":
          response = Response.json([{ id: "public", name: env.SITE_TITLE || "项目实况", public_board: true, demo: env.DEMO_MODE === "true",
            ...(env.SITE_BRAND === "yuri" && { brand: "yuri" }) }], { headers: NO_STORE });
          break;
        case "/v1/project-boards/public":
          response = await projectBoard(url, env);
          break;
        case "/api/daily":
          response = await daily(url, env.DB);
          break;
        case "/api/summary":
          response = await summary(env);
          break;
        default:
          if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return error("接口不存在", 404);
          return await env.ASSETS.fetch(request);
      }
      return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
    } catch {
      return error("服务暂不可用", 500);
    }
  },
};
