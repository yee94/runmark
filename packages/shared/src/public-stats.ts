export const PUBLIC_STATS_FAMILIES = [
  "GPT", "Claude", "Gemini", "Grok", "DeepSeek", "Kimi", "Qwen", "GLM",
  "Doubao", "Llama", "Mistral", "其他",
] as const;

export const PUBLIC_STATS_MAX_BATCH_DAYS = 31;
export const PUBLIC_STATS_MAX_HISTORY_DAYS = 400;

export type PublicStatsFamily = typeof PUBLIC_STATS_FAMILIES[number];
export type PublicStatsFamilyUsage = { family: PublicStatsFamily; tokens: number; turns: number };
export type PublicStatsDay = { date: string; version: number; families: PublicStatsFamilyUsage[] };
export type PublicStatsPayload = { days: PublicStatsDay[] };

export const PUBLIC_BOARD_STAGES = ["doing", "review", "blocked", "done"] as const;
export const PUBLIC_BOARD_CARD_LIMIT = 120;
export const PUBLIC_BOARD_EVENT_LIMIT = 40;
export const PUBLIC_BOARD_TITLE_LIMIT = 120;
export type PublicBoardStage = typeof PUBLIC_BOARD_STAGES[number];
export type PublicBoardWorkflow = {
  cards: { id: string; stage: PublicBoardStage; date: string; title?: string; time?: string }[];
  events: { id: string; key: string; from: PublicBoardStage | null; to: PublicBoardStage; date: string; time?: string }[];
};

export const PUBLIC_BOARD_RANGES = ["today", "yesterday", "7d", "30d", "all"] as const;
export type PublicBoardRange = typeof PUBLIC_BOARD_RANGES[number];
export type PublicBoardUsage = { tokens: number; turns: number; usd: number; cny: number };
export type PublicBoardMetrics = {
  stats: PublicBoardUsage;
  live: { active_sessions: number; today_sessions: number; per_min_tokens: number; per_min_usd: number; per_min_cny: number };
  cumulative: PublicBoardUsage & {
    days: number; sessions: number; tool_calls: number; lines_changed: number; done_matters: number; total_matters: number;
  };
  heatmap: { date: string; tokens: number; turns: number; hours: number[] }[];
  models: (PublicBoardUsage & { model: string })[];
};

const REDACTED = "[已隐藏]";
const CREDENTIAL_ASSIGNMENT = /\b([\w.-]*(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|private[-_ ]?key|pass(?:word|wd)|secret|token|authorization|api[-_ ]?secret)[\w.-]*)(["'`]?\s*[:=：]\s*)(?:(?:Bearer|Basic)\s+)?(?:\[已隐藏\]|"[^"\r\n]*"|'[^'\r\n]*'|`[^`\r\n]*`|[^\s&;,，；)\]}]+)/gi;

export function sanitizePublicBoardTitle(value: string): string {
  return value.normalize("NFKC")
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*/gi, REDACTED)
    .replace(/\b(?:https?|ssh|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^/\s@]+@/gi, (value) => `${value.split("://")[0]}://${REDACTED}@`)
    .replace(CREDENTIAL_ASSIGNMENT, `$1$2${REDACTED}`)
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, REDACTED)
    .replace(/\b(?:gh[pousr]_|github_pat_|xox[baprs]-|sk[-_](?:proj-|ant-)?|rk_live_|pypi-|npm_|AIza)[\w-]{10,}\b/g, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, REDACTED)
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, PUBLIC_BOARD_TITLE_LIMIT);
}
