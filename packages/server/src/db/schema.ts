/**
 * SQLite schema definitions (mirrors shared types for persistent storage).
 */

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'project' CHECK(scope IN ('global','project','local')),
  agent_key TEXT NOT NULL DEFAULT '',
  context_json TEXT NOT NULL DEFAULT '{}',
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('user','feedback','project','reference')),
  body TEXT NOT NULL,
  origin_session_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','forgotten')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  forgotten_at TEXT,
  forgotten_sequence INTEGER,
  UNIQUE(project_id, name)
);
CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id, status, updated_at DESC, id);
CREATE TABLE IF NOT EXISTS memory_recall_stats (
  memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_sources (
  memory_id TEXT NOT NULL REFERENCES memories(id),
  revision INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  job_id TEXT,
  explicit INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL,
  assessment_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(memory_id, revision)
);
CREATE TABLE IF NOT EXISTS memory_operations (
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  memory_id TEXT NOT NULL REFERENCES memories(id),
  PRIMARY KEY(project_id, operation_id)
);
CREATE TABLE IF NOT EXISTS memory_extraction_progress (
  session_id TEXT PRIMARY KEY,
  cursor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS memory_index_snapshots (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace_id TEXT NOT NULL,
  basis_version TEXT NOT NULL,
  entries_json TEXT NOT NULL,
  job_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_index_namespace ON memory_index_snapshots(namespace_id, sequence DESC);
CREATE TABLE IF NOT EXISTS ingest_events (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  event_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  trace_id TEXT,
  span_id TEXT,
  linked_session TEXT,
  native_turn_id TEXT,
  event_json TEXT NOT NULL,
  UNIQUE(source, event_key, event_json)
);
CREATE INDEX IF NOT EXISTS idx_ingest_events_session ON ingest_events(source, session_id);
CREATE INDEX IF NOT EXISTS idx_ingest_events_link ON ingest_events(linked_session);
CREATE INDEX IF NOT EXISTS idx_ingest_events_trace ON ingest_events(trace_id, span_id);
CREATE TABLE IF NOT EXISTS native_sessions (
  session_id TEXT PRIMARY KEY,
  confirmed INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 0,
  metadata_baseline TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS otlp_projections (
  event_key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  title TEXT,
  provider TEXT,
  model TEXT,
  project_name TEXT,
  repo_url TEXT,
  branch TEXT,
  user_email TEXT,
  hostname TEXT,
  worktree TEXT,
  directory TEXT,
  parent_session_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  AISummary TEXT,
  request_count INTEGER NOT NULL DEFAULT 0,
  total_input_tokens INTEGER NOT NULL DEFAULT 0,
  total_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  total_cost_usd REAL NOT NULL DEFAULT 0,
  metadata TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user_email ON sessions(user_email);
CREATE INDEX IF NOT EXISTS idx_sessions_repo_url ON sessions(repo_url);
CREATE INDEX IF NOT EXISTS idx_sessions_parent_started_at ON sessions(parent_session_id, started_at);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  client_id TEXT,
  agent_key TEXT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT,
  model TEXT,
  provider TEXT,
  parent_message_id TEXT,
  tool_calls TEXT,
  tool_call_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_messages_session_created_at ON messages(session_id, created_at);

-- 本机自动任务的排除项，不随会话转发。保留完整消息和到达序列供手动处理。
CREATE TABLE IF NOT EXISTS synced_messages (message_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE VIEW IF NOT EXISTS local_agent_messages AS SELECT m.* FROM messages m
  WHERE NOT EXISTS (SELECT 1 FROM synced_messages WHERE message_id=m.id);
CREATE TRIGGER IF NOT EXISTS synced_messages_delete AFTER DELETE ON messages BEGIN
  DELETE FROM synced_messages WHERE message_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS synced_messages_insert AFTER INSERT ON messages BEGIN
  DELETE FROM synced_messages WHERE message_id=NEW.id;
END;

CREATE TABLE IF NOT EXISTS memory_message_arrivals (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_arrivals_session ON memory_message_arrivals(session_id, sequence);
INSERT OR IGNORE INTO memory_message_arrivals(sequence, message_id, session_id)
  SELECT rowid, id, session_id FROM messages
  WHERE NOT EXISTS (SELECT 1 FROM memory_message_arrivals) ORDER BY rowid;
CREATE TRIGGER IF NOT EXISTS memory_message_arrival_insert AFTER INSERT ON messages
BEGIN
  INSERT OR IGNORE INTO memory_message_arrivals(message_id, session_id) VALUES (NEW.id, NEW.session_id);
END;

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  client_id TEXT,
  session_id TEXT NOT NULL,
  message_id TEXT,
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  finish_reason TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY);

CREATE INDEX IF NOT EXISTS idx_turns_session_id ON turns(session_id);
CREATE INDEX IF NOT EXISTS idx_turns_created_at ON turns(created_at);
CREATE INDEX IF NOT EXISTS idx_turns_session_created_at ON turns(session_id, created_at);

CREATE TABLE IF NOT EXISTS public_stats_sync (
  date TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  version INTEGER NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public_stats_pending (
  date TEXT PRIMARY KEY,
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  tool_name TEXT NOT NULL,
  call_id TEXT NOT NULL,
  args TEXT,
  output_title TEXT,
  output_metadata TEXT,
  output_text TEXT,
  file_path TEXT,
  language TEXT,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (turn_id) REFERENCES turns(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tool_calls_session_id ON tool_calls(session_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_turn_id ON tool_calls(turn_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session_call_id ON tool_calls(session_id, call_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session_created_at ON tool_calls(session_id, created_at);

CREATE TABLE IF NOT EXISTS pricing (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_price REAL NOT NULL DEFAULT 0,
  output_price REAL NOT NULL DEFAULT 0,
  cache_read_price REAL,
  cache_write_price REAL,
  reasoning_price REAL,
  context_tiers TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, model)
);

CREATE TABLE IF NOT EXISTS cursor_cookies (
  id INTEGER PRIMARY KEY,
  source TEXT,
  jar_encrypted TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS cursor_usage_events (
  event_id TEXT PRIMARY KEY,
  timestamp INTEGER,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  reasoning_tokens INTEGER DEFAULT 0,
  cost_usd_cents INTEGER,
  is_chargeable INTEGER,
  is_headless INTEGER,
  raw_json TEXT,
  synced_at TEXT,
  enriched_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_cursor_events_timestamp ON cursor_usage_events(timestamp);
CREATE INDEX IF NOT EXISTS idx_cursor_events_enriched ON cursor_usage_events(enriched_at);

CREATE TABLE IF NOT EXISTS cursor_sync_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT,
  finished_at TEXT,
  status TEXT,
  events_count INTEGER,
  error TEXT,
  range_start TEXT,
  range_end TEXT
);

/** Hook 上报会话的对账队列；归属以 session_id 为准，Usage API 仅补充 cost */
CREATE TABLE IF NOT EXISTS cursor_enrich_queue (
  session_id TEXT PRIMARY KEY,
  enqueued_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  last_sync_at TEXT,
  error TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cursor_enrich_queue_status ON cursor_enrich_queue(status, enqueued_at);

CREATE TABLE IF NOT EXISTS agent_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT,
  status TEXT NOT NULL DEFAULT 'available',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  label TEXT NOT NULL,
  model TEXT NOT NULL,
  purpose TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (provider_id) REFERENCES agent_providers(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  model_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'ReAct',
  description TEXT,
  tools TEXT,
  triggers TEXT,
  system_prompt TEXT,
  task_brief TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (model_id) REFERENCES agent_models(id)
);

CREATE TABLE IF NOT EXISTS agent_prompts (
  agent_id TEXT PRIMARY KEY,
  system_prompt TEXT NOT NULL,
  task_brief TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_jobs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  trigger TEXT,
  run_reason TEXT,
  target_session_id TEXT,
  matter_id TEXT,
  candidate_matter_ids TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  summary TEXT,
  error TEXT,
  input_json TEXT,
  prompt TEXT,
  output_json TEXT,
  FOREIGN KEY (agent_id) REFERENCES agents(id),
  FOREIGN KEY (target_session_id) REFERENCES sessions(id) ON DELETE SET NULL,
  FOREIGN KEY (matter_id) REFERENCES matter_archives(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_jobs_started_at ON agent_jobs(started_at);
CREATE INDEX IF NOT EXISTS idx_agent_jobs_agent_id ON agent_jobs(agent_id, started_at);

CREATE TABLE IF NOT EXISTS agent_tool_calls (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  state TEXT NOT NULL,
  detail TEXT,
  args TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES agent_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_job_id ON agent_tool_calls(job_id);

CREATE TABLE IF NOT EXISTS session_summaries (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  job_id TEXT,
  title TEXT,
  markdown TEXT NOT NULL,
  prompt_version TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (job_id) REFERENCES agent_jobs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_session_summaries_session_id ON session_summaries(session_id, created_at);

CREATE TABLE IF NOT EXISTS matter_archives (
  id TEXT PRIMARY KEY,
  no TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  title TEXT NOT NULL,
  topic TEXT,
  summary TEXT,
  result TEXT,
  markdown TEXT NOT NULL,
  effort_level TEXT,
  word_target INTEGER NOT NULL DEFAULT 600,
  source_session_count INTEGER NOT NULL DEFAULT 0,
  dependency_refs TEXT,
  timeline_points TEXT,
  archived_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_archives_updated_at ON matter_archives(updated_at);
CREATE INDEX IF NOT EXISTS idx_matter_archives_status ON matter_archives(status, updated_at);

-- 业务性跳过留痕：内容产物（日报/趋势等）被过滤后不再重复进入归档缺口
CREATE TABLE IF NOT EXISTS matter_skipped_sessions (
  session_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

-- 摘要补账跳过留痕：内容性无法生成摘要的会话标记后不再卡住后续补账
CREATE TABLE IF NOT EXISTS summary_skipped_sessions (
  session_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS matter_sessions (
  matter_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (matter_id, session_id),
  FOREIGN KEY (matter_id) REFERENCES matter_archives(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS matter_workflow (
  matter_id TEXT PRIMARY KEY REFERENCES matter_archives(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'todo' CHECK(stage IN ('todo', 'doing', 'review', 'blocked', 'done')),
  revision INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,
  public_title TEXT,
  changed_at TEXT NOT NULL,
  evidence_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_matter_workflow_project ON matter_workflow(project_id, changed_at);

CREATE TABLE IF NOT EXISTS matter_workflow_events (
  id INTEGER PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matter_archives(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  session_id TEXT,
  message_id TEXT,
  quote TEXT,
  changed_at TEXT NOT NULL,
  UNIQUE(matter_id, revision)
);

CREATE TABLE IF NOT EXISTS matter_workflow_scans (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  last_sequence INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_boards (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS project_board_publications (
  project_id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  token_encrypted TEXT NOT NULL,
  scope TEXT NOT NULL,
  history_days INTEGER NOT NULL,
  interval_minutes REAL NOT NULL,
  live_board INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS project_board_publication_targets (
  hostname TEXT PRIMARY KEY,
  project_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_board_shares (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_board_shares_project ON project_board_shares(project_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_matter_sessions_session_id ON matter_sessions(session_id);

CREATE TABLE IF NOT EXISTS session_shares (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  trace_types TEXT NOT NULL DEFAULT '',
  node_key TEXT,
  child_session_id TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_session_shares_session_id ON session_shares(session_id);
CREATE INDEX IF NOT EXISTS idx_session_shares_expires_at ON session_shares(expires_at);
`;
