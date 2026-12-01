import { PUBLIC_BOARD_STAGES, type PublicBoardMetrics, type PublicBoardStage, type PublicBoardWorkflow, type PublicStatsFamilyUsage } from "../../shared/src/public-stats";

const DAY = 86_400_000;
const BEIJING_OFFSET = 8 * 3_600_000;
type UsageRow = PublicStatsFamilyUsage & { date: string };

const dateAt = (time: number) => new Date(time + BEIJING_OFFSET).toISOString().slice(0, 10);
const atMidnight = (date: string) => `${date}T00:00:00+08:00`;

function demoUsage(now: number): UsageRow[] {
  const families = ["GPT", "Claude", "Gemini", "DeepSeek", "Grok"] as const;
  const today = dateAt(now);
  const minute = Math.floor((now - Date.parse(atMidnight(today))) / 60_000);
  return Array.from({ length: 70 }, (_, index) => 69 - index).flatMap((age) => {
    if (age > 0 && (age * 7) % 11 < 3) return [];
    const date = dateAt(now - age * DAY);
    return families.map((family, index) => ({
      family, date,
      tokens: age ? 10_000 * (((age * 17 + index * 3) % 40 + 1) * (families.length - index)) : 70_000 * (5 - index) + minute * 1_000,
      turns: age ? 10 * (1 + (age + index * 3) % 8) : 10 * (5 - index),
    }));
  });
}

function demoWorkflow(now: number) {
  const interval = 20_000;
  const step = Math.floor(now / interval);
  const stages: PublicBoardStage[] = ["doing", "review", "done", "blocked"];
  const titles = ["交互细节优化", "页面回归验证", "主题样式检查", "快捷键体验优化", "更新提示校验", "响应式布局验收", "文档示例完善", "状态恢复验证"];
  const events = Array.from({ length: 8 }, (_, offset) => {
    const tick = step - offset;
    const index = tick % titles.length;
    const round = Math.floor(tick / titles.length);
    return {
      key: `demo-${tick}`, card_id: `demo-${index}`, title: titles[index]!,
      from_stage: stages[(round + index + 3) % stages.length]!,
      to_stage: stages[(round + index) % stages.length]!,
      changed_at: new Date(tick * interval).toISOString(), auto: true,
    };
  });
  return {
    cards: events.map((event) => ({ id: event.card_id, title: event.title, stage: event.to_stage, changed_at: event.changed_at })),
    events,
  };
}

function displayWorkflow(workflow: PublicBoardWorkflow) {
  const titles = new Map(workflow.cards.map(({ id, title }) => [id, title || `事项 ${id.slice(0, 6).toUpperCase()}`]));
  return {
    cards: workflow.cards.map(({ id, stage, date, time }) => ({ id, stage, title: titles.get(id), changed_at: time || atMidnight(date) })),
    events: workflow.events.map(({ id, key, from, to, date, time }) => ({
      key, card_id: id, title: titles.get(id), from_stage: from, to_stage: to, changed_at: time || atMidnight(date),
    })),
  };
}

export function boardSnapshot(name: string, demo: boolean, range: string, usage: UsageRow[], workflow: PublicBoardWorkflow,
  liveBoard?: { version: number; metrics: PublicBoardMetrics }) {
  const now = Date.now();
  const today = dateAt(now);
  const yesterday = dateAt(now - DAY);
  const rows = demo ? demoUsage(now) : usage;
  const dayTotals = new Map<string, { tokens: number; turns: number }>();
  const families = new Map<string, number>();
  const rangeStart = range === "today" ? today : range === "yesterday" ? yesterday :
    range === "7d" ? dateAt(now - 6 * DAY) : range === "30d" ? dateAt(now - 29 * DAY) : "";
  const rangeEnd = range === "yesterday" ? yesterday : today;
  const inRange = (date: string) => date >= rangeStart && date <= rangeEnd;
  let tokens = 0;
  let turns = 0;
  let cumulativeTokens = 0;
  let cumulativeTurns = 0;
  for (const row of rows) {
    const day = dayTotals.get(row.date) ?? { tokens: 0, turns: 0 };
    day.tokens += row.tokens;
    day.turns += row.turns;
    dayTotals.set(row.date, day);
    cumulativeTokens += row.tokens;
    cumulativeTurns += row.turns;
    if (inRange(row.date)) {
      tokens += row.tokens;
      turns += row.turns;
      families.set(row.family, (families.get(row.family) ?? 0) + row.tokens);
    }
  }
  const heatmap = Array.from({ length: 42 }, (_, index) => {
    const date = dateAt(now - (41 - index) * DAY);
    const day = dayTotals.get(date) ?? { tokens: 0, turns: 0 };
    const hours = demo ? Array.from({ length: 24 }, (_, hour) => {
      if (hour < 8 || hour > 22) return 0;
      return Math.round(day.tokens * ((hour * (index + 9) + index * 3) % 13) / 105);
    }) : [];
    return { date, ...day, hours };
  });
  const current = demo ? demoWorkflow(now) : displayWorkflow(workflow);
  const cards = current.cards.filter((card) => card.stage !== "done" || inRange(dateAt(Date.parse(card.changed_at))));
  const visibleIds = new Set(cards.map((card) => card.id));
  const firstDay = rows[0]?.date;
  const demoCost = (value: number) => value * 0.000004;
  return {
    project: { id: "public", name },
    public_board: true,
    demo,
    live_board: Boolean(liveBoard),
    updated_at: new Date(liveBoard?.version ?? now).toISOString(),
    stats: { tokens, turns, ...(demo && { usd: demoCost(tokens), cny: demoCost(tokens) * 7 }) },
    live: demo ? { active_sessions: 3, today_sessions: 8, per_min_tokens: 3600, per_min_usd: demoCost(3600), per_min_cny: demoCost(3600) * 7 } : {},
    cumulative: {
      days: firstDay ? Math.round((Date.parse(demo ? today : yesterday) - Date.parse(firstDay)) / DAY) + 1 : 0,
      tokens: cumulativeTokens, turns: cumulativeTurns,
      ...(demo && { usd: demoCost(cumulativeTokens), cny: demoCost(cumulativeTokens) * 7,
        sessions: dayTotals.size * 5, tool_calls: cumulativeTurns * 3, lines_changed: cumulativeTurns * 14 }),
      done_matters: current.cards.filter(({ stage }) => stage === "done").length, total_matters: current.cards.length,
    },
    heatmap,
    models: [...families].sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([model, count]) => ({ model, tokens: count, ...(demo && { cny: demoCost(count) * 7 }) })),
    ...liveBoard?.metrics,
    cards,
    recent_events: current.events.filter(({ card_id }) => visibleIds.has(card_id)),
    hidden_done_count: current.cards.length - cards.length,
  };
}

export const isPublicBoardStage = (value: unknown): value is PublicBoardStage => PUBLIC_BOARD_STAGES.some((stage) => value === stage);
