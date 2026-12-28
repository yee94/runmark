import type { Database } from "bun:sqlite";
import type { IngestEvent } from "@agent-tracker/shared";
import type { Row } from "./peer-merge";

type Policy = {
  key?: string[];
  local?: string[];
  atomic?: boolean;
  counter?: string;
  conflicts?: boolean;
  incremental?: boolean;
  received?: (db: Database, row: Row, previous: Row | null) => void;
};

// 声明一次即接入本机 SQL 写入、离线日志、首次扫描、转发和删除。历史顺序是已持久化的协议位置。
export const policies: Record<string, Policy> = {
  sessions: {},
  messages: {
    conflicts: true,
    received(db, row, previous) {
      if (!previous || previous.content !== row.content || previous.role !== row.role)
        db.query("INSERT OR IGNORE INTO synced_messages(message_id) VALUES(?)").run(row.id);
    },
  },
  turns: { atomic: true },
  tool_calls: { key: ["session_id", "call_id"], atomic: true },
  native_sessions: {},
  otlp_projections: {},
  ingest_events: { key: ["source", "event_key", "event_hash"], local: ["id"], atomic: true },
  matter_archives: { conflicts: true },
  matter_sessions: {},
  matter_workflow: { counter: "revision", conflicts: true },
  matter_workflow_events: { key: ["matter_id", "revision"], local: ["id"], atomic: true, conflicts: true },
  memories: {
    local: ["forgotten_sequence"], counter: "revision", conflicts: true,
    received(db, row, previous) {
      if (row.forgotten_at && row.forgotten_at !== previous?.forgotten_at)
        db.query(`UPDATE memories SET forgotten_sequence=COALESCE((SELECT MAX(sequence) FROM memory_message_arrivals),0) WHERE id=?`).run(row.id);
    },
  },
  memory_sources: { atomic: true, conflicts: true },
  memory_operations: { atomic: true },
  memory_recall_stats: { counter: "recall_count" },
  session_summaries: { local: ["job_id"] },
  project_boards: {},
  bridge_conflicts: {},
  // 新增表从变更日志补齐历史，避免把已追平的第 18 段游标重新解释为表内行号。
  memory_index_snapshots: {
    key: ["namespace_id", "basis_version", "job_id", "created_at"], local: ["sequence"], atomic: true, incremental: true,
  },
};

export const historyTables = Object.keys(policies).filter(t => !policies[t].incremental);

// 仅更新本机元信息不能使已同步的整段历史重新触发自动任务。
export function localAgentEvents(db: Database, events: IngestEvent[]) {
  const remote = db.query("SELECT 1 FROM synced_messages WHERE message_id=?");
  const remoteOnly = db.query(`SELECT 1 FROM messages WHERE session_id=?1
    AND NOT EXISTS (SELECT 1 FROM local_agent_messages WHERE session_id=?1) LIMIT 1`);
  return events.filter(e => {
    if (e.type === "message") return !remote.get(e.message_id);
    if (e.type === "session.updated") return !remoteOnly.get(e.session_id);
    return true;
  });
}
