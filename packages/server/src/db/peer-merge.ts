import { digest } from "./payloads";
import { policies } from "./peer-policy";

export type Value = string | number | null;
export type Row = Record<string, Value>;
type Dot = [number, string];
type Vector = Record<string, number>;
export type Version = { seen: Vector; fields: Record<string, Dot>; counts?: Vector; deleted?: boolean; forgotten?: Vector };
export type Entry = { table: string; key: Value[]; row: Row | null; version: Version };
export const emptyVersion = (): Version => ({ seen: {}, fields: {} });
const zero: Dot = [0, ""];
const field = (v: Version, k: string) => v.fields[k] ?? v.fields["*"] ?? zero;
const observed = (v: Version, [n, who]: Dot) => n === 0 || (v.seen[who] ?? 0) >= n;
function union(a: Vector, b: Vector) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}
function compare(a: Dot, b: Dot) {
  return a[0] - b[0] || (a[1] > b[1] ? 1 : a[1] < b[1] ? -1 : 0);
}
function latest(v: Version) {
  return Object.values(v.fields).reduce((a, b) => (compare(a, b) > 0 ? a : b), zero);
}

// 每条记录单独维护因果历史。经过任意多跳也保留原作者，转发不会再产生一次本地编辑。
export function editVersion(
  v: Version,
  node: string,
  table: string,
  fields: string,
  previous: number,
  current: number
) {
  const n = Math.max(0, ...Object.values(v.seen)) + 1;
  v.seen[node] = n;
  if (table === 'memories' && fields.split(',').includes('status')) delete v.forgotten;
  if (fields === "-" || fields === "*") {
    v.fields = { "*": [n, node] };
    v.deleted = fields === "-";
  } else for (const k of fields.split(",").filter(Boolean)) v.fields[k] = [n, node];
  if (policies[table].counter) {
    if (fields === "*") v.counts = table === "memory_recall_stats" ? { [node]: current } : { base: current };
    else if (fields !== "-" && current !== previous) {
      v.counts ??= { base: previous };
      v.counts[node] = (v.counts[node] ?? 0) + Math.max(0, current - previous);
    }
  }
}

function tie(a: Value, b: Value) {
  if (a === b) return false;
  if (a === null || b === null) return a === null;
  return b > a;
}

export function joinRows(a: Entry, b: Entry, conflict: (loser: Row) => void): Entry {
  const x = a.version,
    y = b.version;
  const seen = union(x.seen, y.seen);
  const take = (e: Entry): Entry => ({ ...e, version: { ...e.version, seen } });
  if (!a.row || !b.row) {
    if (!a.row && !x.deleted) return take(b);
    if (!b.row && !y.deleted) return take(a);
    if (!a.row && !b.row) return take(compare(latest(x), latest(y)) >= 0 ? a : b);
    const dead = a.row ? b : a,
      live = a.row ? a : b;
    return take(observed(live.version, latest(dead.version)) ? live : dead);
  }
  const { table, key } = a;
  const version: Version = { seen, fields: {} };
  if (table === "memories") {
    // 即使遗忘覆盖了并发正文，仍须消耗这些修订号，避免后续恢复撞上已同步的来源主键。
    const takeMemory = (winner: Entry): Entry => {
      const counts = union(x.counts ?? { base: Number(a.row!.revision) }, y.counts ?? { base: Number(b.row!.revision) });
      const revision = Object.values(counts).reduce((n, v) => n + v, 0);
      return { ...winner, version: { ...winner.version, seen, counts }, row: { ...winner.row!, revision } };
    };
    // 并发遗忘需要全部被恢复方看见。旧副本即使连续多次编辑，也不能跨越显式恢复边界。
    const removals = (v: Version) => {
      const [n, node] = field(v, 'status');
      return union(v.forgotten ?? {}, { [node]: n });
    };
    const forgottenA = a.row.status === 'forgotten', forgottenB = b.row.status === 'forgotten';
    if (forgottenA && forgottenB) version.forgotten = union(removals(x), removals(y));
    else if (forgottenA || forgottenB) {
      const dead = forgottenA ? a : b, live = forgottenA ? b : a;
      const restored = live.row!.forgotten_at != null && Object.entries(removals(dead.version)).every(([node, n]) =>
        observed(live.version, [n, node]) && field(live.version, 'status')[0] > n);
      return takeMemory(restored ? live : dead);
    } else if (a.row.forgotten_at || b.row.forgotten_at) {
      if (!a.row.forgotten_at || !b.row.forgotten_at) return takeMemory(a.row.forgotten_at ? a : b);
      const order = compare(field(x, 'status'), field(y, 'status'));
      if (order) return takeMemory(order > 0 ? a : b);
    }
  }
  const row: Row = {},
    loser: Row = {};
  const { counter: count, atomic, conflicts } = policies[table];
  let useB = false;
  if (atomic) {
    const left = latest(x),
      right = latest(y);
    const rank = table === "turns" ? Number(b.row.total_tokens) - Number(a.row.total_tokens) : 0;
    useB = (rank || compare(right, left) || (JSON.stringify(b.row) > JSON.stringify(a.row) ? 1 : -1)) > 0;
  }
  for (const k of Object.keys(a.row)) {
    const av = a.row[k],
      bv = b.row[k],
      ad = field(x, k),
      bd = field(y, k);
    const order = compare(bd, ad);
    let incoming = atomic ? useB : order > 0 || (!order && tie(av, bv));
    if (k === "started_at" && table === "sessions" && av && bv) incoming = bv < av;
    if (k === "last_recalled_at" && count) incoming = tie(av, bv);
    row[k] = incoming ? bv : av;
    const dot = incoming ? bd : ad;
    if (dot[0]) version.fields[k] = dot;
    if (
      av !== bv &&
      conflicts &&
      !["updated_at", "changed_at", "created_at", "revision", "forgotten_sequence"].includes(k) &&
      ((!observed(x, bd) && !observed(y, ad)) || (!ad[0] && !bd[0]))
    )
      loser[k] = incoming ? av : bv;
  }
  if (count) {
    version.counts = union(x.counts ?? { base: Number(a.row[count]) }, y.counts ?? { base: Number(b.row[count]) });
    row[count] = Object.values(version.counts).reduce((n, v) => n + v, 0);
  }
  if (Object.keys(loser).length && row.status !== "forgotten") conflict(loser);
  return { table, key, row, version };
}

export function sameVersion(a: Version, b: Version) {
  const equal = (x: Vector, y: Vector) =>
    Object.keys(x).length === Object.keys(y).length && Object.keys(x).every((k) => x[k] === y[k]);
  return (
    !!a.deleted === !!b.deleted &&
    equal(a.seen, b.seen) &&
    equal(a.forgotten ?? {}, b.forgotten ?? {}) &&
    equal(a.counts ?? {}, b.counts ?? {}) &&
    [...Object.keys(a.fields), ...Object.keys(b.fields)]
      .filter((k) => k !== "*")
      .every((k) => !compare(field(a, k), field(b, k))) &&
    !compare(latest(a), latest(b))
  );
}

export function conflictId(table: string, key: Value[], values: Row) {
  return digest(JSON.stringify([table, key, Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]));
}
