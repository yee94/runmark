import type { Database } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";

// 仅在服务连接上建立临时表。变更标记和原写入在同一事务中回滚，包含补报、重计价和 OTLP 撤回。
const versions = new WeakMap<Database, number>();
const BATCH_SIZE = 64;
type Bounds = { from: string | null; to: string | null };
const dataVersion = (db: Database) => db.query<{ data_version: number }, []>("PRAGMA main.data_version").get()!.data_version;

function initialize(db: Database) {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS usage_dirty (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS usage_batch (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS usage_sessions (
      session_id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, session_rowid INTEGER,
      tool_calls INTEGER, additions INTEGER, deletions INTEGER, parent_session_id TEXT, repo_url TEXT,
      first_msg TEXT, last_msg TEXT, first_turn TEXT, last_turn TEXT, clients TEXT,
      last_at TEXT AS (MAX(started_at, COALESCE(ended_at, ''), COALESCE(last_msg, ''), COALESCE(last_turn, '')))
    );
    CREATE INDEX IF NOT EXISTS temp.usage_recent ON usage_sessions(last_at DESC, started_at, session_rowid);
    CREATE INDEX IF NOT EXISTS temp.usage_roots ON usage_sessions(session_id) WHERE parent_session_id IS NULL;
    CREATE INDEX IF NOT EXISTS temp.usage_repo ON usage_sessions(repo_url, parent_session_id, session_id);
    CREATE INDEX IF NOT EXISTS temp.usage_children ON usage_sessions(parent_session_id, session_id);
    CREATE TEMP TABLE IF NOT EXISTS usage_hours (
      session_id TEXT, created_at TEXT, provider TEXT, model TEXT, turn_count INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
      reasoning_tokens INTEGER, total_tokens INTEGER, cost_usd REAL, duration_ms INTEGER, last_created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS temp.usage_session_time ON usage_hours(session_id, created_at);
    CREATE INDEX IF NOT EXISTS temp.usage_time ON usage_hours(created_at);
  `);
  for (const table of ["turns", "sessions", "messages", "tool_calls"]) {
    const key = table === "sessions" ? "id" : "session_id";
    const mark = (row: string) => `INSERT INTO usage_dirty VALUES (${row}.${key}) ON CONFLICT DO NOTHING;`;
    db.exec(`
      CREATE TEMP TRIGGER IF NOT EXISTS usage_${table}_insert AFTER INSERT ON main.${table} BEGIN ${mark("NEW")} END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_${table}_delete AFTER DELETE ON main.${table} BEGIN ${mark("OLD")} END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_${table}_update AFTER UPDATE ON main.${table} BEGIN ${mark("OLD")} ${mark("NEW")} END;
    `);
  }
}

function refreshBatch(db: Database) {
  db.transaction(() => db.exec(`
    INSERT INTO usage_batch SELECT id FROM usage_dirty LIMIT ${BATCH_SIZE};
    DELETE FROM usage_sessions WHERE session_id IN usage_batch;
    DELETE FROM usage_hours WHERE session_id IN usage_batch;
    INSERT INTO usage_hours
      SELECT session_id, MIN(created_at), provider, model, COUNT(*), SUM(input_tokens), SUM(output_tokens),
        SUM(cache_read_tokens), SUM(cache_write_tokens), SUM(reasoning_tokens), SUM(total_tokens), SUM(cost_usd), SUM(duration_ms), MAX(created_at)
      FROM turns WHERE session_id IN usage_batch
      GROUP BY session_id, substr(created_at, 1, 13), strftime('%Y-%m-%d %H', created_at, '+8 hours'), provider, model;
    INSERT INTO usage_sessions
      SELECT s.id, s.started_at, s.ended_at, s.rowid, COUNT(tc.rowid), COALESCE(SUM(tc.additions), 0),
        COALESCE(SUM(tc.deletions), 0), s.parent_session_id, s.repo_url,
        (SELECT MIN(created_at) FROM messages WHERE session_id=s.id),
        (SELECT MAX(created_at) FROM messages WHERE session_id=s.id),
        (SELECT MIN(created_at) FROM turns WHERE session_id=s.id),
        (SELECT MAX(created_at) FROM turns WHERE session_id=s.id),
        (SELECT json_group_array(client_id) FROM (
          SELECT client_id FROM messages WHERE session_id=s.id AND role='user'
          UNION SELECT client_id FROM turns WHERE session_id=s.id))
      FROM sessions s LEFT JOIN tool_calls tc ON tc.session_id=s.id WHERE s.id IN usage_batch GROUP BY s.id;
    DELETE FROM usage_dirty WHERE id IN usage_batch;
    DELETE FROM usage_batch;
  `))();
}

async function drainChanges(db: Database, version: number) {
  versions.delete(db);
  while (db.query("SELECT 1 FROM usage_dirty LIMIT 1").get()) {
    refreshBatch(db);
    await setImmediate();
  }
  versions.set(db, version);
}

/** 分批预热，其间读请求仍查明细。其他连接提交后不能依赖本连接的临时触发器。 */
export async function warmUsageCache(db: Database) {
  versions.delete(db);
  initialize(db);
  const version = dataVersion(db);
  db.exec(`DELETE FROM usage_sessions; DELETE FROM usage_hours;
    INSERT OR IGNORE INTO usage_dirty SELECT id FROM sessions;
    INSERT OR IGNORE INTO usage_dirty SELECT DISTINCT session_id FROM turns;`);
  await drainChanges(db, version);
}

export function usageReady(db: Database): boolean {
  const version = versions.get(db);
  if (version === undefined) return false;
  if (version !== dataVersion(db)) {
    void warmUsageCache(db).catch(() => versions.delete(db));
    return false;
  }
  if (db.query(`SELECT 1 FROM usage_dirty LIMIT 1 OFFSET ${BATCH_SIZE}`).get()) {
    void drainChanges(db, version).catch(() => versions.delete(db));
    return false;
  }
  if (db.query("SELECT 1 FROM usage_dirty LIMIT 1").get()) refreshBatch(db);
  return true;
}

const raw = "(SELECT *, 1 AS turn_count FROM turns AS raw_turns)";
const fields = `session_id, created_at, provider, model, 1 AS turn_count, input_tokens, output_tokens,
  cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, cost_usd, duration_ms, created_at AS last_created_at`;

export function rootUsage(db: Database, bounds: Bounds) {
  const source = usageSource(db, bounds);
  const sessions = source === raw ? "sessions s ON s.id" : "temp.usage_sessions s ON s.session_id";
  return `${source} t JOIN ${sessions} = t.session_id WHERE s.parent_session_id IS NULL`;
}

/** 完整小时读汇总。首尾不足一小时的部分仍按原始时间戳过滤，保留自定义区间和滚动窗口的精度。 */
export function usageSource(db: Database, bounds?: Bounds): string {
  if (!usageReady(db)) return raw;
  if (!bounds?.from || !bounds.to) return "temp.usage_hours";
  if (bounds.from.slice(0, 13) === bounds.to.slice(0, 13)) return raw;
  const start = "strftime('%Y-%m-%dT%H', $from, '+1 hour')";
  const end = "substr($to, 1, 13)";
  return `(SELECT * FROM temp.usage_hours WHERE created_at >= ${start} AND created_at < ${end}
    UNION ALL SELECT ${fields} FROM turns INDEXED BY idx_turns_created_at WHERE created_at >= $from AND created_at < ${start}
    UNION ALL SELECT ${fields} FROM turns INDEXED BY idx_turns_created_at WHERE created_at >= ${end} AND created_at <= $to)`;
}
