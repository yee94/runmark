import { resolveModelIconUrl } from "../modules/model-icons.js";
import { formatTokens, formatCost } from "../modules/model-format.js";

const $ = (id) => document.getElementById(id);
const STAGES = [
  { key: "doing", label: "进行中" },
  { key: "review", label: "待验收" },
  { key: "blocked", label: "阻塞" },
  { key: "done", label: "已完成" },
];
const STAGE_LABELS = Object.fromEntries(STAGES.map((s) => [s.key, s.label]));
const RANGE_LABELS = {
  today: { burn: "今日消耗 Token", prefix: "今日" },
  yesterday: { burn: "昨日消耗 Token", prefix: "昨日" },
  "7d": { burn: "近 7 天消耗 Token", prefix: "近 7 天" },
  "30d": { burn: "近 30 天消耗 Token", prefix: "近 30 天" },
  all: { burn: "累计消耗 Token", prefix: "累计" },
};

const integer = new Intl.NumberFormat("zh-CN");
const money2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const clock = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const shortClock = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false });
const stamp = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

const fragment = new URLSearchParams(location.hash.slice(1));
const share = fragment.get("share");
const readOnly = share !== null;
const api = "/v1/project-boards";
const editor = $("editor");
const editForm = $("edit-form");
const unlockDialog = $("unlock-dialog");
const loginForm = $("login");
let pendingActionAfterUnlock = null;

// 只读分享态：进入页面即彻底隐藏所有写操作入口，避免任何写入可能
if (readOnly) {
  document.body.classList.add("share-view");
  for (const id of ["unlock-btn", "new-card", "share-board", "manage-boards-btn"]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
}

const lanes = new Map();
const nodes = new Map();
const expandedLanes = new Set();
const LANE_PREVIEW_LIMIT = 4;

let projects = [];
let project;
let range = "today";
let active = false;
let canEdit = false;
let running = false;
let refreshAgain = false;
let lastSnapshot = null;
let editing = null;
let dragId = null;

// 实时滚数与停留速率估算状态
let visitStartedAt = performance.now();
let displayTokens = 0;
let baseTokens = 0;
let baseUsd = 0;
let baseCny = 0;
let snapshotAtMs = Date.now();
let perSecTokens = 0;
let perSecCny = 0;
let perSecUsd = 0;
let lastTickMs = performance.now();

// 热力图与流水线回放状态
let selectedHeatIndex = -1;
let heatPlayTimer = null;
let replaying = false;
let replayVersion = 0;
let lastSeenEventKey = "";
let kpiAnimatedProject = "";

// ── 工具函数 ──
function element(tag, text, classes) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (classes) node.className = classes;
  return node;
}

function btn(text, action, classes) {
  const node = element("button", text, classes);
  node.type = "button";
  if (action) node.addEventListener("click", action);
  return node;
}

function setNotice(text) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
}

/** 拆分成「亿 / 万 / 个位」中文分组 */
function splitChineseTokens(raw) {
  const n = Math.max(0, Math.floor(Number(raw) || 0));
  const yi = Math.floor(n / 1e8);
  const wan = Math.floor((n % 1e8) / 1e4);
  const rem = n % 1e4;
  const parts = [];
  if (yi > 0) {
    parts.push([integer.format(yi), "亿"]);
    parts.push([String(wan).padStart(4, "0"), "万"]);
    parts.push([String(rem).padStart(4, "0"), ""]);
  } else if (wan > 0) {
    parts.push([integer.format(wan), "万"]);
    parts.push([String(rem).padStart(4, "0"), ""]);
  } else {
    parts.push([integer.format(rem), ""]);
  }
  return parts;
}

function renderGroupedDigits(target, value) {
  const parts = splitChineseTokens(value);
  const sig = parts.map(([, u]) => u).join("|");
  if (target.dataset.units !== sig) {
    target.dataset.units = sig;
    target.replaceChildren(...parts.map(([, unit]) => {
      const span = document.createElement("span");
      span.append(document.createTextNode(""));
      if (unit) {
        const small = document.createElement("small");
        small.className = "tok-unit";
        small.textContent = unit;
        span.append(small);
      }
      return span;
    }));
  }
  parts.forEach(([num], i) => {
    target.children[i].firstChild.data = num;
  });
}

function formatCompactCount(n) {
  const v = Number(n) || 0;
  if (v >= 1e8) return { num: (v / 1e8).toFixed(v >= 1e10 ? 0 : 1), unit: "亿" };
  if (v >= 1e4) return { num: (v / 1e4).toFixed(v >= 1e6 ? 0 : 1), unit: "万" };
  return { num: integer.format(Math.round(v)), unit: "" };
}

function formatShortTokens(n) {
  const { num, unit } = formatCompactCount(n);
  return `${num}${unit}`;
}

function formatMoney(v, forceDecimals) {
  if (forceDecimals || v < 1000) return money2.format(v);
  return money0.format(v);
}

/** 将 Token 与费用折算为可读体感说明 */
function buildEquivalentsText(tokens, cny, turns) {
  const clauses = [`按官方 API 价折算，共 ${integer.format(turns)} 次模型推理`];
  const santi = tokens / 1_200_000;
  if (santi >= 0.5) {
    clauses.push(`约合 ${santi >= 100 ? integer.format(Math.round(santi)) : santi.toFixed(1)} 套《三体》字量`);
  } else if (tokens > 0) {
    const pages = Math.max(1, Math.round(tokens / 700));
    clauses.push(`约合 ${integer.format(pages)} 页技术文档`);
  }
  if (cny >= 3000) {
    clauses.push(`费用约折合 ${(cny / 1500).toFixed(1)} 个人天`);
  } else if (cny >= 25) {
    clauses.push(`约 ${integer.format(Math.round(cny / 25))} 杯手冲咖啡`);
  }
  return clauses.join("，");
}

async function request(path, options = {}) {
  if (readOnly && options.method && options.method !== "GET") throw new Error("分享看板为只读");
  const response = await fetch(path, {
    ...options,
    cache: "no-store",
    credentials: share ? "omit" : "same-origin",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(share ? { Authorization: `Bearer ${share}` } : {}),
    },
  });
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(body.error || "暂时无法获取数据"), { status: response.status });
  return body;
}

const projectPath = () => `${api}/${encodeURIComponent(project)}`;
const cardPath = (id) => `${projectPath()}/matters/${encodeURIComponent(id)}`;
const getCard = (id) => lastSnapshot?.cards.find((card) => card.id === id);

// ── 构建 5 条状态泳道 ──
for (const { key: stage, label } of STAGES) {
  const lane = element("section", null, "column");
  const heading = element("h3");
  const left = element("span", null, "lane-name");
  left.append(element("span", null, "lane-dot"), document.createTextNode(label));
  const count = element("span", "0", "lane-count");
  heading.append(left, count);
  const list = element("div", null, "card-list");
  const empty = element("p", "暂无事项", "empty");
  const more = btn("", () => {
    if (expandedLanes.has(stage)) expandedLanes.delete(stage);
    else expandedLanes.add(stage);
    if (lastSnapshot) renderCards(lastSnapshot.cards, false);
  }, "lane-more");
  more.hidden = true;
  lane.dataset.stage = stage;
  lane.append(heading, empty, list, more);
  lanes.set(stage, { lane, list, count, empty, more });
  $("board").append(lane);

  if (share !== null) continue;
  lane.addEventListener("dragover", (event) => {
    if (!canEdit || !dragId) return;
    event.preventDefault();
    lane.classList.add("target");
  });
  lane.addEventListener("dragleave", (event) => {
    if (!lane.contains(event.relatedTarget)) lane.classList.remove("target");
  });
  lane.addEventListener("drop", (event) => {
    event.preventDefault();
    lane.classList.remove("target");
    if (!canEdit) return;
    const card = getCard(dragId);
    if (!card || card.stage === stage) return;
    if (stage === "blocked") void openEditor(card, stage);
    else void moveCard(card, stage);
  });
}

function bumpLane(stage) {
  const info = lanes.get(stage);
  if (!info) return;
  for (const el of [info.lane, info.count]) {
    el.classList.remove("bump");
    void el.offsetWidth;
    el.classList.add("bump");
  }
}

function wireTone(ev) {
  if (ev.to_stage === "done") return "go";
  if (ev.to_stage === "blocked") return "warn";
  if (ev.to_stage === "review") return "review";
  return "active";
}

function pushWireLine(ev) {
  const wire = $("flow-wire");
  wire.querySelector(".flow-wire-empty")?.remove();
  const fromLabel = ev.from_stage ? STAGE_LABELS[ev.from_stage] || ev.from_stage : "新建";
  const toLabel = STAGE_LABELS[ev.to_stage] || ev.to_stage;
  const line = element("p", null, `flow-wire-line ${wireTone(ev)}`);
  const titleEl = element("span", ev.title, "flow-wire-title");
  titleEl.title = ev.title;
  line.append(
    element("span", clock.format(new Date(ev.changed_at)), "flow-wire-time"),
    titleEl,
    element("span", `${ev.auto ? "智能体" : "人工"}：${fromLabel} → ${toLabel}`, "flow-wire-action"),
  );
  wire.prepend(line);
  [...wire.children].slice(3).forEach((child) => child.remove());
}

function renderWireFromEvents(events) {
  const wire = $("flow-wire");
  if (!events?.length) {
    wire.replaceChildren(element("p", "暂无近期状态推进记录", "flow-wire-empty"));
    return;
  }
  wire.replaceChildren();
  [...events.slice(0, 3)].reverse().forEach((ev) => pushWireLine(ev));
}

function renderCards(cards, allowHighlight = true, moveDuration = 580) {
  const animate = !reducedMotion.matches && !document.hidden;
  const before = new Map();
  const prevStages = new Map();
  if (animate) {
    for (const [id, node] of nodes) {
      node.getAnimations().forEach((animation) => animation.cancel());
      const rect = node.getBoundingClientRect();
      if (rect.width || rect.height) {
        before.set(id, rect);
        prevStages.set(id, node.dataset.stage);
      }
    }
  }
  const remaining = new Set(nodes.keys());
  const focused = document.activeElement;

  for (const [stage, info] of lanes) {
    const allGroup = cards.filter((card) => card.stage === stage);
    const expanded = expandedLanes.has(stage) && allGroup.length > LANE_PREVIEW_LIMIT;
    const visible = expanded ? allGroup : allGroup.slice(0, LANE_PREVIEW_LIMIT);
    info.lane.classList.toggle("expanded", expanded);
    info.count.textContent = integer.format(allGroup.length);
    info.empty.hidden = allGroup.length > 0;
    if (allGroup.length > LANE_PREVIEW_LIMIT) {
      info.more.hidden = false;
      info.more.textContent = expanded ? "收起" : `展开其余 ${allGroup.length - LANE_PREVIEW_LIMIT} 件`;
    } else {
      info.more.hidden = true;
    }

    visible.forEach((card, index) => {
      let node = nodes.get(card.id);
      if (!node) {
        node = element(readOnly ? "article" : "button", null, "card");
        node.append(element("strong"), element("small"));
        if (!readOnly) {
          node.type = "button";
          node.addEventListener("click", () => {
            if (canEdit) void openEditor(getCard(card.id));
            else openUnlock();
          });
          node.addEventListener("dragstart", (event) => {
            if (!canEdit) { event.preventDefault(); return; }
            dragId = card.id;
            event.dataTransfer.setData("text/plain", card.id);
            event.dataTransfer.effectAllowed = "move";
          });
          node.addEventListener("dragend", () => {
            dragId = null;
            document.querySelectorAll(".column.target").forEach((target) => target.classList.remove("target"));
          });
        }
        nodes.set(card.id, node);
      }
      if (!readOnly) node.draggable = canEdit;
      remaining.delete(card.id);
      node.dataset.stage = stage;
      node.title = card.title;
      node.firstElementChild.textContent = card.title;
      const meta = node.lastElementChild;
      meta.replaceChildren(
        ...[card.no, stamp.format(new Date(card.changed_at)), card.locked ? "已锁定" : ""]
          .filter(Boolean)
          .map((part) => element("span", part)),
      );
      if (info.list.children[index] !== node) info.list.insertBefore(node, info.list.children[index] ?? null);
    });
  }

  for (const id of remaining) {
    nodes.get(id).remove();
    nodes.delete(id);
  }
  if (focused?.isConnected && focused.classList.contains("card")) focused.focus({ preventScroll: true });
  if (!animate) return;

  for (const [id, node] of nodes) {
    const old = before.get(id);
    if (!old) {
      node.animate(
        [{ opacity: 0, transform: "translateY(-10px) scale(0.98)" }, { opacity: 1, transform: "none" }],
        { duration: 320, easing: "cubic-bezier(.22,.72,.22,1)" },
      );
      continue;
    }
    const current = node.getBoundingClientRect();
    const x = old.left - current.left;
    const y = old.top - current.top;
    const changedLane = prevStages.get(id) && prevStages.get(id) !== node.dataset.stage;
    if (x || y) {
      if (changedLane) node.classList.add("moving");
      const anim = node.animate(
        changedLane
          ? [
              { transform: `translate(${x}px, ${y}px) scale(1.03)` },
              { transform: `translate(${x * 0.48}px, ${Math.min(y, 0) - 18}px) scale(1.04)`, offset: 0.45 },
              { transform: "translate(0, 0) scale(1)" },
            ]
          : [
              { transform: `translate(${x}px, ${y}px)` },
              { transform: "none" },
            ],
        { duration: changedLane ? moveDuration : 300, easing: "cubic-bezier(.4, 0, .2, 1)" },
      );
      anim.finished.catch(() => {}).finally(() => {
        node.classList.remove("moving");
      });
      if (changedLane && allowHighlight) {
        bumpLane(node.dataset.stage);
        node.classList.add("arrived");
        setTimeout(() => node.classList.remove("arrived"), 780);
      }
    }
  }
}

// ── 实时数字与首屏渲染 ──
function syncHeroCounters(snapshot) {
  const { stats, live, cumulative } = snapshot;
  const meta = RANGE_LABELS[range] || RANGE_LABELS.today;
  $("burn-label").textContent = meta.burn;
  $("cny-label").textContent = `${meta.prefix}估算人民币`;
  $("usd-label").textContent = `${meta.prefix}估算美元`;

  const isLiveRange = range !== "yesterday";
  baseTokens = stats.tokens;
  baseUsd = stats.usd;
  baseCny = stats.cny;
  snapshotAtMs = Date.parse(snapshot.updated_at) || Date.now();
  perSecTokens = isLiveRange ? (live?.per_min_tokens || 0) / 60 : 0;
  perSecUsd = isLiveRange ? (live?.per_min_usd || 0) / 60 : 0;
  perSecCny = isLiveRange ? (live?.per_min_cny || 0) / 60 : 0;

  if (!lastSnapshot || lastSnapshot.range !== range || !isLiveRange) {
    displayTokens = reducedMotion.matches ? baseTokens : baseTokens * 0.994;
  }

  const activeCount = live?.active_sessions || 0;
  const todayCount = live?.today_sessions || 0;
  $("pulse-dot").classList.toggle("idle", activeCount === 0);
  $("live-text").textContent = activeCount > 0
    ? `${activeCount} 个会话进行中，今日共 ${todayCount} 场`
    : todayCount > 0
      ? `当前空闲，今日共 ${todayCount} 场会话`
      : "监听新会话";
  $("live-stamp").textContent = `${shortClock.format(new Date(snapshot.updated_at))} 更新`;

  $("equiv-strip").textContent = buildEquivalentsText(stats.tokens, stats.cny, stats.turns);

  if (cumulative) {
    const cumTok = formatCompactCount(cumulative.tokens);
    const cumCny = formatCompactCount(cumulative.cny);
    const cumUsd = formatCompactCount(cumulative.usd);
    const line = $("cum-line");
    line.replaceChildren(
      element("strong", `${cumulative.days || 1}`),
      document.createTextNode(" 天累计 "),
      element("strong", `${cumTok.num}${cumTok.unit} Token`),
      document.createTextNode("，估算 "),
      element("strong", `¥${cumCny.num}${cumCny.unit}`),
      document.createTextNode(`（$${cumUsd.num}${cumUsd.unit}）`),
    );
  }

  renderAgentMatrix(activeCount, todayCount);
  paintLiveDigits();
}

function paintLiveDigits() {
  if (!lastSnapshot && baseTokens === 0 && displayTokens === 0) return;
  const isLiveRange = range !== "yesterday";
  const now = performance.now();
  const dt = Math.min(1, (now - lastTickMs) / 1000);
  lastTickMs = now;

  if (isLiveRange) {
    const elapsedSinceSnap = Math.min(60, Math.max(0, (Date.now() - snapshotAtMs) / 1000));
    const target = baseTokens + elapsedSinceSnap * perSecTokens;
    if (target > displayTokens) {
      const gap = target - displayTokens;
      displayTokens += gap > Math.max(perSecTokens * 3, 200) ? Math.max(gap * 0.16, perSecTokens * dt) : Math.min(gap, Math.max(perSecTokens * dt * 1.4, gap * 0.25));
    }
  } else {
    displayTokens = baseTokens;
  }

  const extraTokens = Math.max(0, displayTokens - baseTokens);
  const ratio = baseTokens > 0 ? extraTokens / baseTokens : 0;
  const showCny = baseCny + (perSecTokens > 0 ? extraTokens * (perSecCny / perSecTokens) : baseCny * ratio);
  const showUsd = baseUsd + (perSecTokens > 0 ? extraTokens * (perSecUsd / perSecTokens) : baseUsd * ratio);

  renderGroupedDigits($("tokens"), displayTokens);
  $("cost-cny").textContent = `¥${formatMoney(showCny, isLiveRange)}`;
  $("cost-usd").textContent = `$${formatMoney(showUsd, isLiveRange)}`;

  const watchSecs = Math.max(0, Math.floor((now - visitStartedAt) / 1000));
  const watchTok = Math.round(watchSecs * perSecTokens);
  const watchCny = watchSecs * perSecCny;
  const watchLine = $("watch-line");
  if (perSecTokens > 0.5) {
    watchLine.replaceChildren(
      document.createTextNode("当前速率约 "),
      element("strong", `${formatShortTokens(perSecTokens * 60)}/分`),
      document.createTextNode(`，停留 ${watchSecs} 秒估算增量 `),
      element("strong", `+${formatShortTokens(watchTok)}`),
      document.createTextNode("（"),
      element("span", `¥${money2.format(watchCny)}`, "watch-money"),
      document.createTextNode("）"),
    );
  } else {
    watchLine.textContent = `已持续观察 ${watchSecs} 秒，有新推理记录时自动累加`;
  }
}

function renderAgentMatrix(activeCount, todayCount) {
  const totalSlots = Math.max(12, Math.min(20, Math.max(todayCount, activeCount) + 4));
  const box = $("agent-matrix");
  const cells = [];
  for (let i = 0; i < totalSlots; i++) {
    const cls = i < activeCount ? "agent-cell hot" : i < todayCount ? "agent-cell warm" : "agent-cell";
    const cell = element("span", null, cls);
    if (i < activeCount) cell.style.animationDelay = `${(i * 211) % 1600}ms`;
    cells.push(cell);
  }
  box.replaceChildren(...cells);
  const label = $("agent-matrix-label");
  label.replaceChildren(
    element("strong", String(todayCount)),
    document.createTextNode(" 场今日会话，"),
    element("strong", String(activeCount)),
    document.createTextNode(" 场近 10 分钟活跃"),
  );
}

function animateKpiNumber(el, target, formatFn) {
  if (reducedMotion.matches || !Number.isFinite(target) || target <= 0) {
    el.textContent = formatFn(target);
    return;
  }
  const started = performance.now();
  const duration = 900;
  function tick(now) {
    const t = Math.min(1, (now - started) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = formatFn(target * eased);
    if (t < 1) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

// ── 累计 6 列指标 ──
function renderKpiGrid(cumulative, projectIdKey) {
  if (!cumulative) return;
  $("stats-grid-label").textContent = `累计投入（${cumulative.days || 1} 天）`;
  const shouldAnimate = kpiAnimatedProject !== projectIdKey;
  kpiAnimatedProject = projectIdKey;
  const tok = formatCompactCount(cumulative.tokens);
  const turns = formatCompactCount(cumulative.turns);
  const tools = formatCompactCount(cumulative.tool_calls);
  const lines = formatCompactCount(cumulative.lines_changed);
  const items = [
    { raw: cumulative.tokens, unit: tok.unit, fmt: (v) => formatCompactCount(v).num, label: "累计消耗 Token" },
    { raw: cumulative.turns, unit: turns.unit, fmt: (v) => formatCompactCount(v).num, label: "模型推理轮次" },
    { raw: cumulative.sessions, unit: "", fmt: (v) => integer.format(Math.round(v)), label: "协作会话数" },
    { raw: cumulative.tool_calls, unit: tools.unit, fmt: (v) => formatCompactCount(v).num, label: "工具调用次数" },
    { raw: cumulative.lines_changed, unit: lines.unit, fmt: (v) => formatCompactCount(v).num, label: "代码改动行数" },
    { raw: null, text: `${cumulative.done_matters}/${cumulative.total_matters}`, unit: "", label: "事项完成／总数" },
  ];
  $("kpi-grid").replaceChildren(...items.map((item) => {
    const box = element("div", null, "kpi-box");
    const numEl = element("div", null, "kpi-num");
    const valSpan = element("span", item.raw == null ? item.text : item.fmt(item.raw));
    numEl.append(valSpan);
    if (item.unit) numEl.append(element("small", item.unit));
    if (shouldAnimate && item.raw != null) animateKpiNumber(valSpan, item.raw, item.fmt);
    box.append(numEl, element("div", item.label, "kpi-label"));
    return box;
  }));
}

// ── 42 天 × 24 小时开发节律 ──
function renderHeatmap(heatmap) {
  if (!Array.isArray(heatmap) || !heatmap.length) return;
  if (selectedHeatIndex < 0 || selectedHeatIndex >= heatmap.length) {
    const lastActive = heatmap.findLastIndex((d) => d.tokens > 0);
    selectedHeatIndex = lastActive >= 0 ? lastActive : heatmap.length - 1;
  }

  const maxDay = Math.max(1, ...heatmap.map((d) => d.tokens));
  const maxHour = Math.max(1, ...heatmap.flatMap((d) => d.hours));

  const dailyWrap = $("heat-daily-bars");
  const gridWrap = $("heat-grid");

  dailyWrap.replaceChildren(...heatmap.map((day, idx) => {
    const bar = element("button", null, `heat-day-bar${day.tokens === 0 ? " zero" : ""}${idx === selectedHeatIndex ? " selected" : ""}`);
    bar.type = "button";
    bar.style.setProperty("--h", `${day.tokens > 0 ? Math.max(4, Math.round((day.tokens / maxDay) * 54)) : 2}px`);
    bar.title = `${day.date}：${formatShortTokens(day.tokens)} Token（${day.turns} 次推理）`;
    bar.addEventListener("click", () => selectHeatDay(idx));
    bar.addEventListener("mouseenter", () => { if (!heatPlayTimer) selectHeatDay(idx); });
    return bar;
  }));

  gridWrap.replaceChildren(...heatmap.map((day, idx) => {
    const col = element("div", null, `heat-col${idx === selectedHeatIndex ? " selected" : ""}`);
    for (let h = 0; h < 24; h++) {
      const val = day.hours[h] || 0;
      const ratio = val / maxHour;
      const lvl = val === 0 ? "" : ratio > 0.68 ? " l4" : ratio > 0.36 ? " l3" : ratio > 0.12 ? " l2" : " l1";
      const cell = element("span", null, `heat-cell${lvl}`);
      cell.title = `${day.date} ${String(h).padStart(2, "0")}:00  ${formatShortTokens(val)} Token`;
      col.append(cell);
    }
    col.addEventListener("click", () => selectHeatDay(idx));
    col.addEventListener("mouseenter", () => { if (!heatPlayTimer) selectHeatDay(idx); });
    return col;
  }));

  const firstDate = heatmap[0].date.slice(5).replace("-", "月") + "日";
  const midDate = heatmap[Math.floor(heatmap.length / 2)].date.slice(5).replace("-", "月") + "日";
  $("heat-x-labels").replaceChildren(
    element("span", firstDate),
    element("span", midDate),
    element("span", "今天"),
  );

  updateSelectedHeatDay(heatmap);
}

function selectHeatDay(idx) {
  if (!lastSnapshot?.heatmap?.length) return;
  selectedHeatIndex = idx;
  $("heat-daily-bars").querySelectorAll(".heat-day-bar").forEach((el, i) => el.classList.toggle("selected", i === idx));
  $("heat-grid").querySelectorAll(".heat-col").forEach((el, i) => el.classList.toggle("selected", i === idx));
  updateSelectedHeatDay(lastSnapshot.heatmap);
}

function updateSelectedHeatDay(heatmap) {
  const day = heatmap[selectedHeatIndex];
  if (!day) return;
  let peakHour = -1;
  let peakVal = 0;
  day.hours.forEach((v, h) => { if (v > peakVal) { peakVal = v; peakHour = h; } });
  const sumEl = $("heat-summary");
  const dateLabel = selectedHeatIndex === heatmap.length - 1 ? `${day.date}（今天）` : day.date;
  sumEl.replaceChildren(
    element("strong", dateLabel),
    element("span", `${formatShortTokens(day.tokens)} Token`),
    element("span", `${integer.format(day.turns)} 次推理`),
    element("span", peakVal > 0 ? `峰值在 ${peakHour} 点（${formatShortTokens(peakVal)}）` : "当日无推理记录"),
  );

  const maxH = Math.max(1, ...day.hours);
  $("heat-hour-bars").replaceChildren(...day.hours.map((v, h) => {
    const b = element("span", null, `heat-hour-bar${v > 0 && h === peakHour ? " peak" : ""}`);
    b.style.setProperty("--h", `${v > 0 ? Math.max(4, Math.round((v / maxH) * 40)) : 2}px`);
    b.title = `${String(h).padStart(2, "0")}:00  ${formatShortTokens(v)} Token`;
    return b;
  }));
}

$("heat-play").addEventListener("click", () => {
  if (heatPlayTimer) {
    clearInterval(heatPlayTimer);
    heatPlayTimer = null;
    $("heat-play").textContent = "从第 1 天快进";
    return;
  }
  const heatmap = lastSnapshot?.heatmap;
  if (!heatmap?.length) return;
  let i = 0;
  $("heat-play").textContent = "暂停快进";
  selectHeatDay(0);
  heatPlayTimer = setInterval(() => {
    i += 1;
    if (i >= heatmap.length) {
      clearInterval(heatPlayTimer);
      heatPlayTimer = null;
      $("heat-play").textContent = "从第 1 天快进";
      return;
    }
    selectHeatDay(i);
  }, 140);
});

// ── 模型分布 ──
function renderModels(models) {
  const wrap = $("model-bars");
  if (!Array.isArray(models) || !models.length) {
    wrap.replaceChildren(element("p", "当前区间暂无模型用量记录", "empty"));
    return;
  }
  const max = Math.max(1, ...models.map((m) => m.tokens));
  wrap.replaceChildren(...models.map((m) => {
    const row = element("div", null, "model-row");
    const identity = element("div", null, "model-identity");
    const icon = element("img", null, "model-icon");
    icon.alt = "";
    icon.addEventListener("error", () => { icon.src = "/model-icons/unknown.svg"; }, { once: true });
    icon.src = resolveModelIconUrl(m.model);
    const name = element("span", m.model, "model-name");
    name.title = m.model;
    identity.append(icon, name);
    const track = element("div", null, "model-track");
    const fill = element("div", null, "model-fill");
    fill.style.width = `${(m.tokens / max) * 100}%`;
    track.append(fill);
    const stat = element("span", null, "model-stat");
    stat.append(
      element("strong", formatTokens(m.tokens)),
      element("span", formatCost(m.cny)),
    );
    row.append(identity, track, stat);
    return row;
  }));
}

// ── 实时回放引擎（进场自动回放最近推进 + 增量动画 + 一键全量重放） ──
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function eventKey(ev) {
  return ev ? `${ev.card_id}|${ev.to_stage}|${ev.changed_at}` : "";
}

/** 回放一组按时间正序排列的流转事件，带动卡片真实跨列飞动与播报 */
async function playTransitionSequence(snapshot, orderedEvents, options = {}) {
  const { badgeText = "刚才的实况回放", stepMs = 880, moveMs = 620, showTimestamp = false } = options;
  if (!orderedEvents.length || reducedMotion.matches || document.hidden) {
    renderCards(snapshot.cards, false);
    renderWireFromEvents(snapshot.recent_events);
    return;
  }

  const version = ++replayVersion;
  replaying = true;
  const badge = $("replay-badge");
  const button = $("replay-flow");
  button.disabled = true;
  badge.textContent = badgeText;
  badge.hidden = false;

  // 构造模拟卡片池：先把涉及到的卡回拨到回放起点（新建卡先移除，移动卡回退到 from_stage）
  const simMap = new Map(snapshot.cards.map((c) => [c.id, { ...c }]));
  const hiddenDuringRewind = new Map();
  for (let i = orderedEvents.length - 1; i >= 0; i--) {
    const ev = orderedEvents[i];
    const card = simMap.get(ev.card_id);
    if (!card) continue;
    if (ev.from_stage) {
      card.stage = ev.from_stage;
    } else {
      hiddenDuringRewind.set(ev.card_id, { ...card });
      simMap.delete(ev.card_id);
    }
  }

    const firstEv = orderedEvents[0];
    if (firstEv) {
      const firstCard = simMap.get(firstEv.card_id);
      if (firstCard) {
        const list = [firstCard, ...[...simMap.values()].filter((c) => c.id !== firstCard.id)];
        renderCards(list, false);
      } else {
        renderCards([...simMap.values()], false);
      }
    } else {
      renderCards([...simMap.values()], false);
    }
    $("flow-wire").replaceChildren();
    await sleep(520);

    for (let idx = 0; idx < orderedEvents.length; idx++) {
      const ev = orderedEvents[idx];
      if (version !== replayVersion) return;
      if (showTimestamp) {
        badge.textContent = `回放 ${shortClock.format(new Date(ev.changed_at))}`;
      }
      let card = simMap.get(ev.card_id);
      if (!card) {
        const restored = hiddenDuringRewind.get(ev.card_id) ?? {
          id: ev.card_id,
          title: ev.title,
          stage: ev.to_stage,
          changed_at: ev.changed_at,
          no: "",
          locked: false,
        };
        card = { ...restored, stage: ev.to_stage, changed_at: ev.changed_at };
        simMap.set(ev.card_id, card);
      } else {
        card.stage = ev.to_stage;
        card.changed_at = ev.changed_at;
      }
      // 把本步与下一步涉及的卡片置顶，确保起点和落点都在折叠线之内，能完整呈现跨列飞动
      const nextId = orderedEvents[idx + 1]?.card_id;
      const priority = new Set([card.id, ...(nextId ? [nextId] : [])]);
      const orderedSim = [
        card,
        ...(nextId && nextId !== card.id && simMap.has(nextId) ? [simMap.get(nextId)] : []),
        ...[...simMap.values()].filter((c) => !priority.has(c.id)),
      ];
      pushWireLine(ev);
      renderCards(orderedSim, true, moveMs);
      bumpLane(ev.to_stage);
      await sleep(stepMs);
    }

  if (version !== replayVersion) return;
  await sleep(420);
  badge.hidden = true;
  renderCards(snapshot.cards, false);
  renderWireFromEvents(snapshot.recent_events);
  button.disabled = false;
  if (snapshot.recent_events?.length) {
    button.textContent = `重放最近 ${snapshot.recent_events.length} 次推进`;
  }
  replaying = false;
}

$("replay-flow").addEventListener("click", async () => {
  if (replaying || !lastSnapshot?.recent_events?.length) return;
  const ordered = [...lastSnapshot.recent_events].reverse();
  const totalBudget = Math.min(12000, Math.max(3600, ordered.length * 680));
  const stepMs = Math.max(340, Math.min(820, Math.round(totalBudget / ordered.length)));
  await playTransitionSequence(lastSnapshot, ordered, {
    badgeText: "实况回放",
    stepMs,
    moveMs: Math.min(560, Math.max(300, stepMs - 80)),
    showTimestamp: true,
  });
});

// ── 数据拉取与主刷新循环 ──
async function refresh() {
  if (!active || document.hidden || replaying) return;
  if (running) {
    refreshAgain = true;
    return;
  }
  running = true;
  const currentProject = project;
  const currentRange = range;
  try {
    const snapshot = await request(`${share === null ? projectPath() : "/v1/public/project-board"}?range=${encodeURIComponent(range)}`);
    if (currentProject !== project || currentRange !== range) return;
    const isInitialLoad = !lastSnapshot || lastSnapshot.project?.id !== snapshot.project?.id;
    if (share === null) syncEditControls(Boolean(snapshot.can_edit));
    $("dashboard").hidden = false;
    $("project-name").textContent = snapshot.project.name;
    const projectRepo = $("project-repo");
    const nextRepo = snapshot.project.repo && snapshot.project.repo !== snapshot.project.name ? snapshot.project.repo : "";
    projectRepo.textContent = nextRepo;
    projectRepo.hidden = !nextRepo;
    $("connection").classList.add("live");
    $("connection").textContent = `${clock.format(new Date(snapshot.updated_at))} 已同步`;
    if (share !== null) {
      $("footer").textContent = `只读实时分享，有效期至 ${stamp.format(new Date(snapshot.expires_at))}（北京时间），每 5 秒同步一次`;
    }

    syncHeroCounters(snapshot);
    renderKpiGrid(snapshot.cumulative, snapshot.project.id || snapshot.project.name);
    if (JSON.stringify(snapshot.heatmap) !== JSON.stringify(lastSnapshot?.heatmap)) {
      renderHeatmap(snapshot.heatmap);
    }
    if (JSON.stringify(snapshot.models) !== JSON.stringify(lastSnapshot?.models) || lastSnapshot?.range !== range) {
      renderModels(snapshot.models);
    }

    const hiddenDone = Number(snapshot.hidden_done_count) || 0;
    $("pipeline-sub").textContent = hiddenDone > 0
      ? `依据真实会话证据自动同步状态，已隐藏 ${hiddenDone} 条当前时间窗口之外的历史已完成事项`
      : "依据真实会话证据自动同步事项状态";

    const events = snapshot.recent_events || [];
    const evCount = events.length;
    $("replay-flow").hidden = evCount === 0;
    if (evCount > 0) {
      $("replay-flow").textContent = `重放最近 ${evCount} 次推进`;
    }

    const newestKey = eventKey(events[0]);
    const prevSnapshot = lastSnapshot;
    lastSnapshot = { ...snapshot, range };
    $("tokens").classList.remove("loading");
    setNotice("");

    if (isInitialLoad && evCount > 0 && !reducedMotion.matches) {
      // 首次进入页面：自动回放最近 7 条真实推进，让看板一打开就动起来
      lastSeenEventKey = newestKey;
      const introEvents = [...events.slice(0, 7)].reverse();
      void playTransitionSequence(snapshot, introEvents, {
        badgeText: "刚才的实况回放",
        stepMs: 880,
        moveMs: 620,
      });
    } else if (!isInitialLoad && newestKey && newestKey !== lastSeenEventKey && !reducedMotion.matches) {
      // 轮询发现新推进：逐条播放新增的状态流转
      const newOnes = [];
      for (const ev of events) {
        if (eventKey(ev) === lastSeenEventKey) break;
        newOnes.push(ev);
      }
      lastSeenEventKey = newestKey;
      if (newOnes.length) {
        void playTransitionSequence(snapshot, newOnes.reverse().slice(-8), {
          badgeText: "实时推进",
          stepMs: 920,
          moveMs: 640,
        });
      } else {
        renderCards(snapshot.cards, Boolean(prevSnapshot));
        renderWireFromEvents(events);
      }
    } else {
      lastSeenEventKey = newestKey;
      if (JSON.stringify(snapshot.cards) !== JSON.stringify(prevSnapshot?.cards)) {
        renderCards(snapshot.cards, Boolean(prevSnapshot));
      }
      renderWireFromEvents(events);
    }
  } catch (error) {
    if (currentProject !== project || currentRange !== range) return;
    $("connection").classList.remove("live");
    $("connection").textContent = "连接中断";
    setNotice(error.message);
    if (error.status === 404) {
      if (share !== null) {
        active = false;
        $("dashboard").hidden = true;
      } else {
        showEmptyState("该看板已停止或已移除", error.message || "请在 Runmark 后台重新启用。");
      }
    }
  } finally {
    running = false;
    if (refreshAgain) {
      refreshAgain = false;
      void refresh();
    }
  }
}

function projectOptions(select) {
  select.replaceChildren(...projects.map(({ id, name, repo }) => new Option(repo || name, id)));
}

function syncEditControls(editable) {
  canEdit = editable && !readOnly;
  $("new-card").hidden = readOnly || !canEdit;
  $("unlock-btn").hidden = readOnly || canEdit;
  for (const id of ["share-board", "manage-boards-btn"]) {
    const node = $(id);
    if (node) node.hidden = readOnly || !canEdit;
  }
  for (const node of nodes.values()) {
    if (!readOnly) node.draggable = canEdit;
  }
}

function openUnlock(afterUnlock = null) {
  if (readOnly) return;
  pendingActionAfterUnlock = afterUnlock;
  loginForm.reset();
  loginForm.querySelector(".dialog-error").textContent = "";
  unlockDialog.showModal();
  loginForm.elements.password.focus();
}

function showEmptyState(title, lead) {
  project = undefined;
  active = false;
  $("dashboard").hidden = true;
  $("empty-title").textContent = title;
  $("empty-lead").textContent = lead;
  $("empty-back-link").hidden = share !== null;
  $("empty-state").hidden = false;
  $("connection").classList.remove("live");
  $("connection").textContent = "已停止";
}

async function reloadProjectList(preferredId = null) {
  projects = await request(api);
  projectOptions(editForm.elements.project_id);
  if (!projects.length) {
    showEmptyState("暂无运行中的项目看板", "请先在 Runmark 后台管理页生成或启用项目看板，再进入预览。");
    return;
  }
  if (preferredId && !projects.some(({ id }) => id === preferredId)) {
    showEmptyState("该看板已停止或未生成", "此项目看板当前未运行，请返回 Runmark 后台管理页重新启用。");
    return;
  }
  $("empty-state").hidden = true;
  active = true;
  const target = projects.find(({ id }) => id === preferredId)?.id
    ?? projects.find(({ id }) => id === project)?.id
    ?? projects[0].id;
  if (target === project) await refresh();
  else selectProject(target);
}

function selectProject(id) {
  if (id === project) return;
  replayVersion += 1;
  replaying = false;
  lastSeenEventKey = "";
  $("replay-badge").hidden = true;
  $("empty-state").hidden = true;
  active = true;
  project = id;
  history.replaceState(null, "", `#project=${encodeURIComponent(id)}`);
  const found = projects.find((item) => item.id === id);
  $("project-name").textContent = found?.name ?? "项目实况";
  const nextRepo = found?.repo && found.repo !== found.name ? found.repo : "";
  $("project-repo").textContent = nextRepo;
  $("project-repo").hidden = !nextRepo;
  lastSnapshot = null;
  selectedHeatIndex = -1;
  expandedLanes.clear();
  baseTokens = 0;
  displayTokens = 0;
  visitStartedAt = performance.now();
  renderCards([], false);
  $("tokens").textContent = "—";
  void refresh();
}

async function initialize() {
  if (share !== null) {
    $("home").removeAttribute("href");
    active = true;
    await refresh();
    return;
  }
  try {
    const selected = fragment.get("project");
    await reloadProjectList(selected);
  } catch (error) {
    setNotice(error.message);
  }
}

$("unlock-btn").addEventListener("click", () => openUnlock());

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const errEl = form.querySelector(".dialog-error");
  errEl.textContent = "";
  try {
    await request("/auth/login?scope=project-board", { method: "POST", body: JSON.stringify({ password: form.elements.password.value }) });
    form.reset();
    unlockDialog.close();
    syncEditControls(true);
    const nextAction = pendingActionAfterUnlock;
    pendingActionAfterUnlock = null;
    if (nextAction) nextAction();
    else await refresh();
  } catch (error) {
    errEl.textContent = error.message === "Invalid password" ? "访问密码不正确" : error.message;
  }
});

$("range").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-range]");
  if (!button || range === button.dataset.range) return;
  range = button.dataset.range;
  $("range").querySelectorAll("button").forEach((node) => node.setAttribute("aria-pressed", String(node === button)));
  $("tokens").classList.add("loading");
  void refresh();
});

editForm.elements.stage.replaceChildren(...STAGES.map(({ key, label }) => new Option(label, key)));
document.querySelectorAll("[data-close]").forEach((button) => {
  button.addEventListener("click", () => button.closest("dialog").close());
});

async function openEditor(card, stage = card?.stage) {
  if (readOnly) return;
  editing = card;
  editForm.reset();
  editForm.querySelector(".dialog-error").textContent = "";
  $("history").replaceChildren();
  editor.querySelector("details").open = false;
  $("editor-title").textContent = card?.title ?? "新建事项";
  $("new-title").hidden = Boolean(card);
  $("edit-fields").hidden = !card;
  editForm.elements.title.required = !card;
  editForm.elements.reason.required = Boolean(card);
  if (card) {
    editForm.elements.stage.value = stage;
    editForm.elements.project_id.value = project;
    editForm.elements.public_title.value = card.public_title || "";
    editForm.elements.locked.checked = card.locked;
  }
  editor.showModal();
  if (!card) return;
  try {
    const history = await request(`${cardPath(card.id)}/history`);
    if (editing !== card) return;
    $("history").replaceChildren(...(history.length ? history.map((entry) => {
      const old = entry.before_json ? JSON.parse(entry.before_json) : null;
      const next = JSON.parse(entry.after_json);
      const transition = old?.stage !== next.stage ? `${old ? `${STAGE_LABELS[old.stage]} 到 ` : ""}${STAGE_LABELS[next.stage]}，` : "";
      const item = element("li", `${stamp.format(new Date(entry.changed_at))} ${entry.actor.startsWith("manual") ? entry.actor.replace("manual", "人工") : "事项智能体"}：${transition}${entry.reason}`);
      if (entry.quote) item.append(element("blockquote", entry.quote));
      if (entry.session_id) {
        const link = element("a", "查看来源会话");
        link.href = `/#/sessions/${encodeURIComponent(entry.session_id)}`;
        item.append(link);
      }
      return item;
    }) : [element("li", "暂时没有状态变更记录")]));
  } catch (error) {
    if (editing === card) $("history").append(element("li", error.message));
  }
}

$("new-card").addEventListener("click", () => openEditor());

async function moveCard(card, stage) {
  if (readOnly) return;
  try {
    await request(cardPath(card.id), {
      method: "PATCH", body: JSON.stringify({ revision: card.revision, stage, reason: `拖动至「${STAGE_LABELS[stage]}」` }),
    });
    await refresh();
  } catch (error) {
    await refresh();
    setNotice(error.message);
  }
}

editForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (readOnly) return;
  const fields = editForm.elements;
  const data = editing ? {
    revision: editing.revision,
    stage: fields.stage.value,
    project_id: fields.project_id.value,
    public_title: fields.public_title.value || null,
    locked: fields.locked.checked,
    reason: fields.reason.value,
  } : { title: fields.title.value };
  const submit = editForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    await request(editing ? cardPath(editing.id) : `${projectPath()}/matters`, {
      method: editing ? "PATCH" : "POST", body: JSON.stringify(data),
    });
    editor.close();
    await refresh();
  } catch (error) {
    editForm.querySelector(".dialog-error").textContent = error.message;
    if (error.status === 409) await refresh();
  } finally {
    submit.disabled = false;
  }
});

setInterval(paintLiveDigits, reducedMotion.matches ? 1000 : 120);
setInterval(refresh, 5000);
document.addEventListener("visibilitychange", refresh);
// 同一页内切换 #project / #share 只改 hash 不会重载文档，需按访问模式重新初始化，避免把管理态带入分享态
addEventListener("hashchange", () => {
  const nextShare = new URLSearchParams(location.hash.slice(1)).get("share");
  if (nextShare !== share) location.reload();
});
void initialize();
