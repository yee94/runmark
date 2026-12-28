import type { Database } from "bun:sqlite";
import { hydratePayloads } from "../db/payloads";
import { hydrateMessageTools } from "../db/message-tools";
import { createHash, randomUUID } from "node:crypto";
import { normalizeRepositoryRemote } from "./repository";

export type MemoryScope = "global" | "project";
export interface MemoryContext { session_id?: string; repo_url?: string; hostname?: string; directory?: string; project_id?: string; scope?: MemoryScope; agent_key?: string; view?: "effective" | "scoped" | "projects" | "all" }
export interface MemoryAssessment { quote: string; retention_reason: string; scope_reason: string; durable_basis?: "explicit_memory_request" | "stable_preference" | "standing_constraint" | "reference_pointer"; future_use?: string }
export interface MemorySource { session_id: string; message_id: string; job_id?: string; explicit?: boolean; assessment?: MemoryAssessment }
export interface MemoryWrite {
  scope?: MemoryScope;
  agent_key?: string;
  operation_id: string;
  source: MemorySource;
  name?: string;
  description?: string;
  type?: "user" | "feedback" | "project" | "reference";
  body?: string;
  expected_revision?: number;
  restore?: boolean;
}
export interface MemoryChange { action: "create" | "update" | "forget"; id?: string; input: MemoryWrite; context?: MemoryContext }
export interface MemoryIndexEntry { id: string; description: string; related_ids?: string[] }
interface MemoryRow {
  id: string; project_id: string; scope: MemoryScope; agent_key: string; context_json: string; name: string; description: string; type: string; body: string;
  origin_session_id: string; revision: number; status: string; created_at: string; updated_at: string; forgotten_at: string | null; forgotten_sequence: number | null;
  recall_count?: number; last_recalled_at?: string | null;
}
export class MemoryError extends Error {
  constructor(public status: 400 | 404 | 409 | 410 | 422, message: string) { super(message); }
}
const fail = (status: MemoryError["status"], message: string): never => { throw new MemoryError(status, message); };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const metadata = ({ body, context_json, ...row }: MemoryRow) => ({ ...row, recall_count: row.recall_count ?? 0, last_recalled_at: row.last_recalled_at ?? null });
const recallColumns = `COALESCE((SELECT recall_count FROM memory_recall_stats WHERE memory_id=memories.id),0) AS recall_count,
  (SELECT last_recalled_at FROM memory_recall_stats WHERE memory_id=memories.id) AS last_recalled_at`;
export type MemoryDetail = ReturnType<typeof metadata> & { body: string; markdown: string; sources: Array<Record<string, unknown>>; related_memories?: MemoryDetail[] };
const priority = (row: { scope: MemoryScope; agent_key: string }) => ({ global: 0, project: 2 }[row.scope] + (row.agent_key ? 1 : 0));
const prioritySQL = "(CASE scope WHEN 'project' THEN 2 ELSE 0 END + CASE WHEN agent_key='' THEN 0 ELSE 1 END)";

export function memoryUserText(content: string | null | undefined): string {
  const text = (content ?? "").replace(/<(system-reminder|conversation-checkpoint|skill_content|runmark-project-memory)\b[^>]*>[\s\S]*?<\/\1>/gi, "").trim();
  if (/^You are a subagent spawned by another session\./i.test(text)) return "";
  return text;
}

export class MemoryService {
  constructor(private db: Database) {}

  sourceSessionRejection(sessionId: string): string | null {
    const session = this.db.query("SELECT agent, parent_session_id, metadata FROM sessions WHERE id=?").get(sessionId) as { agent: string; parent_session_id: string | null; metadata: string | null } | null;
    if (!session) return "missing_source_session";
    let meta: Record<string, unknown> = {};
    try { meta = JSON.parse(session.metadata ?? "{}") ?? {}; } catch {}
    if (session.parent_session_id || meta.is_subagent === true) return "subagent_source";
    if (session.agent === "runmark" || session.agent.startsWith("agent-")
      || meta.synthetic === true || meta.background_agent === true || meta.source === "runmark-agent"
      || (typeof meta.agent_id === "string" && meta.agent_id.startsWith("agent-"))) return "background_source";
    return null;
  }

  extractionExclusions(context: MemoryContext, agentOnly = false) {
    const targetAgent = context.agent_key ?? "";
    const namespaces = this.namespaces(context).filter(ns => !agentOnly || ns.agent_key === targetAgent);
    if (!namespaces.length) return [];
    return this.db.query(`SELECT m.id,m.name,m.type,s.assessment_json FROM memories m
      LEFT JOIN memory_sources s ON s.memory_id=m.id AND s.revision=m.revision
      WHERE m.project_id IN (${namespaces.map(() => "?").join(",")}) AND m.status='forgotten' ORDER BY m.id`)
      .all(...namespaces.map(n => n.id)).map((row: any) => {
        let reason: string | null = null;
        try { reason = JSON.parse(row.assessment_json ?? "null")?.retention_reason ?? null; } catch {}
        return { id: row.id, name: row.name, type: row.type, reason };
      });
  }

  activeCount(context: MemoryContext): number {
    const ns = this.namespace(context);
    return (this.db.query("SELECT COUNT(*) AS count FROM memories WHERE project_id=? AND status='active'").get(ns.id) as { count: number }).count;
  }

  staleConsolidationNamespaces(minActive = 20): Array<{ id: string; context: MemoryContext; active_count: number }> {
    const result: Array<{ id: string; context: MemoryContext; active_count: number }> = [];
    for (const scope of this.scopes().items) {
      if (scope.active_count < minActive) continue;
      const snapshot = this.db.query("SELECT basis_version FROM memory_index_snapshots WHERE namespace_id=? ORDER BY sequence DESC LIMIT 1").get(scope.id) as { basis_version: string } | null;
      if (!snapshot || snapshot.basis_version !== this.recordVersion([scope.id])) {
        result.push({ id: scope.id, context: scope.context, active_count: scope.active_count });
      }
    }
    return result;
  }

  migrateWorkspaceMemories() {
    const rows = this.db.query("SELECT * FROM memories WHERE scope='local' ORDER BY id").all() as MemoryRow[];
    this.db.transaction(() => {
      for (const row of rows) {
        let context: MemoryContext = { scope: "global", agent_key: row.agent_key };
        try {
          const project = this.resolveProject({ session_id: row.origin_session_id });
          context = { scope: "project", repo_url: `git://${project.key.slice(5)}`, agent_key: row.agent_key };
        } catch (error) { if (!(error instanceof MemoryError)) throw error; }
        const target = this.namespace(context);
        let name = row.name;
        if (this.db.query("SELECT 1 FROM memories WHERE project_id=? AND name=?").get(target.id, name)) name = `${name.slice(0, 63).replace(/-$/, "")}-${row.id}`;
        this.db.query("UPDATE memories SET project_id=?,scope=?,context_json=?,name=? WHERE id=?").run(target.id, target.scope, JSON.stringify(target.context), name, row.id);
      }
    })();
  }

  private identity(context: MemoryContext): MemoryContext {
    if (!context.session_id) return context;
    return this.db.query("SELECT repo_url, hostname, directory FROM sessions WHERE id = ?").get(context.session_id) as MemoryContext ?? fail(404, "Session not found");
  }

  private namespace(context: MemoryContext) {
    const scope = context.scope ?? "project";
    if (!["global", "project"].includes(scope)) return fail(400, "Invalid memory scope");
    const agent = context.agent_key ?? "";
    if (typeof agent !== "string" || agent.length > 200 || /[\r\n\0]/.test(agent) || agent !== agent.trim()) return fail(400, "Invalid agent_key");
    let base: { id: string; key: string };
    let canonical: MemoryContext = { scope };
    if (scope === "global") base = { id: "global", key: "global" };
    else {
      base = this.resolveProject(context);
      canonical = base.key.startsWith("repo:") ? { scope, repo_url: `git://${base.key.slice(5)}` } : { scope, project_id: base.id };
    }
    if (agent) canonical.agent_key = agent;
    return { id: agent ? `namespace_${hash(JSON.stringify([base.id, agent]))}` : base.id, key: base.key, scope, agent_key: agent, context: canonical };
  }

  private namespaces(context: MemoryContext) {
    if (context.view === "projects" || context.view === "all") {
      if ((context.scope && (context.view === "all" || context.scope !== "project")) || context.session_id || context.repo_url || context.project_id) return fail(400, "Cross-project views cannot specify a scope or project");
      const global = this.namespace({ scope: "global", agent_key: context.agent_key });
      const projects = this.scopes().items.filter(item => item.scope === "project" && item.agent_key === (context.agent_key ?? "")).map(item => ({ ...item, key: item.id }));
      return context.view === "all" ? [global, ...projects] : projects;
    }
    if (context.view !== undefined && context.view !== "effective" && context.view !== "scoped") return fail(400, "Invalid memory view");
    if (context.view !== "effective") return [this.namespace(context)];
    this.identity(context);
    const result: ReturnType<MemoryService["namespace"]>[] = [];
    for (const scope of ["global", "project"] as const) {
      for (const agent_key of context.agent_key ? ["", context.agent_key] : [""]) {
        try { result.push(this.namespace({ ...context, scope, agent_key })); }
        catch (error) { if (!(error instanceof MemoryError) || error.status !== 422) throw error; }
      }
    }
    return result;
  }

  resolveProject(context: MemoryContext): { id: string; key: string } {
    if (context.project_id && !context.session_id) {
      if (!this.db.query("SELECT 1 FROM memories WHERE project_id = ? AND scope='project' AND agent_key='' LIMIT 1").get(context.project_id)) return fail(404, "Memory project not found");
      return { id: context.project_id, key: context.project_id };
    }
    let identity = context;
    if (context.session_id) {
      identity = this.db.query("SELECT repo_url, hostname, directory FROM sessions WHERE id = ?").get(context.session_id) as MemoryContext;
      if (!identity) return fail(404, "Session not found");
    }
    let key: string;
    if (identity.repo_url) {
      try { key = `repo:${normalizeRepositoryRemote(identity.repo_url)}`; }
      catch (error) { return fail(422, (error as Error).message); }
    } else {
      return fail(422, "Project requires repository identity; use global for cross-project memory");
    }
    return { id: `project_${hash(key)}`, key };
  }

  projects() {
    const projects = new Map<string, { id: string; label: string; context: MemoryContext; active_count: number; forgotten_count: number }>();
    const identities = this.db.query("SELECT DISTINCT repo_url, hostname, directory FROM sessions").all() as MemoryContext[];
    for (const identity of identities) {
      try {
        const project = this.resolveProject(identity);
        if (projects.has(project.id)) continue;
        const context = project.key.startsWith("repo:")
          ? { repo_url: `git://${project.key.slice(5)}` }
          : { hostname: identity.hostname, directory: identity.directory };
        projects.set(project.id, { id: project.id, label: project.key.startsWith("repo:") ? project.key.slice(5) : `${identity.hostname}: ${identity.directory}`, context, active_count: 0, forgotten_count: 0 });
      } catch (error) {
        if (!(error instanceof MemoryError)) throw error;
      }
    }
    const counts = this.db.query(`SELECT project_id, SUM(status='active') AS active_count, SUM(status='forgotten') AS forgotten_count
      FROM memories WHERE scope='project' AND agent_key='' GROUP BY project_id`).all() as Array<{ project_id: string; active_count: number; forgotten_count: number }>;
    for (const count of counts) {
      const project = projects.get(count.project_id) ?? { id: count.project_id, label: `来源会话已移除 · ${count.project_id.slice(-8)}`, context: { project_id: count.project_id }, active_count: 0, forgotten_count: 0 };
      projects.set(count.project_id, { ...project, active_count: count.active_count, forgotten_count: count.forgotten_count });
    }
    return { items: [...projects.values()].sort((a, b) => b.active_count - a.active_count || a.label.localeCompare(b.label)) };
  }

  scopes() {
    type Entry = { id: string; label: string; context: MemoryContext; scope: MemoryScope; agent_key: string; active_count: number; forgotten_count: number };
    const entries = new Map<string, Entry>();
    const add = (context: MemoryContext) => {
      const ns = this.namespace(context);
      if (!entries.has(ns.id)) entries.set(ns.id, { id: ns.id, label: `${ns.scope} · ${ns.key}${ns.agent_key ? ` · ${ns.agent_key}` : " · shared"}`, context: ns.context, scope: ns.scope, agent_key: ns.agent_key, active_count: 0, forgotten_count: 0 });
    };
    add({ scope: "global" });
    for (const project of this.projects().items) {
      entries.set(project.id, { ...project, context: { ...project.context, scope: "project" }, scope: "project", agent_key: "" });
    }
    const counts = this.db.query(`SELECT project_id, scope, agent_key, context_json, SUM(status='active') AS active_count, SUM(status='forgotten') AS forgotten_count FROM memories GROUP BY project_id`).all() as Array<{ project_id: string; scope: MemoryScope; agent_key: string; context_json: string; active_count: number; forgotten_count: number }>;
    for (const row of counts) {
      const existing = entries.get(row.project_id);
      const context = existing?.context ?? JSON.parse(row.context_json);
      entries.set(row.project_id, { id: row.project_id, label: existing?.label ?? `${row.scope} · ${row.agent_key || "shared"} · ${row.project_id.slice(-8)}`, context, scope: row.scope, agent_key: row.agent_key, active_count: row.active_count, forgotten_count: row.forgotten_count });
    }
    return { items: [...entries.values()] };
  }

  list(context: MemoryContext, options: { query?: string; cursor?: string; limit?: number; status?: "active" | "forgotten"; type?: MemoryWrite["type"]; sort?: "updated" | "recall_asc" | "recall_desc" } = {}) {
    const namespaces = this.namespaces(context);
    const project = namespaces[0]!;
    const selection = namespaces.map(n => n.id).sort().join(",");
    const status = options.status ?? "active";
    if (options.type !== undefined && !["user", "feedback", "project", "reference"].includes(options.type)) return fail(400, "Invalid memory type");
    if (status !== "active" && status !== "forgotten") return fail(400, "status must be active or forgotten");
    const sort = options.sort ?? "updated";
    if (!["updated", "recall_asc", "recall_desc"].includes(sort)) return fail(400, "Invalid memory sort");
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return fail(400, "limit must be 1–200");
    let after: { updated_at: string; id: string; priority: number; recall_count: number; global_done?: boolean; global_after?: { priority: number; updated_at: string; id: string } } = { updated_at: "", id: "", priority: 99, recall_count: 0 };
    if (options.cursor) {
      try {
        const parsed = JSON.parse(Buffer.from(options.cursor, "base64url").toString());
        const validGlobalAfter = parsed.global_after === undefined || (
          typeof parsed.global_after === "object" && parsed.global_after !== null
          && typeof parsed.global_after.updated_at === "string" && typeof parsed.global_after.id === "string" && Number.isInteger(parsed.global_after.priority)
        );
        if (parsed.project_id !== selection || typeof parsed.updated_at !== "string" || typeof parsed.id !== "string" || !Number.isInteger(parsed.priority) || (parsed.sort ?? "updated") !== sort || (sort !== "updated" && (!Number.isInteger(parsed.recall_count) || parsed.recall_count < 0)) || (parsed.global_done !== undefined && typeof parsed.global_done !== "boolean") || !validGlobalAfter) throw new Error();
        after = parsed;
      } catch { return fail(400, "Invalid project cursor"); }
    }
    const orderPriority = context.view === "all" ? "CAST(0 AS INTEGER)" : prioritySQL;
    const countExpr = "COALESCE((SELECT recall_count FROM memory_recall_stats WHERE memory_id=memories.id),0)";
    const position = sort === "updated" ? `(? = '' OR ${orderPriority} < ? OR (${orderPriority} = ? AND (updated_at < ? OR (updated_at = ? AND id > ?))))`
      : `(? = '' OR ${countExpr} ${sort === "recall_asc" ? ">" : "<"} ? OR (${countExpr} = ? AND id > ?))`;
    const globalFilter = sort === "updated" && after.global_done
      ? "AND scope != 'global'"
      : sort === "updated" && after.global_after
      ? `AND (scope != 'global' OR ${orderPriority} < ? OR (${orderPriority} = ? AND (updated_at < ? OR (updated_at = ? AND id > ?))))`
      : "";
    const globalArgs = sort === "updated" && !after.global_done && after.global_after
      ? [after.global_after.priority, after.global_after.priority, after.global_after.updated_at, after.global_after.updated_at, after.global_after.id]
      : [];
    const order = sort === "updated" ? `${orderPriority} DESC, updated_at DESC, id ASC` : `${countExpr} ${sort === "recall_asc" ? "ASC" : "DESC"}, id ASC`;
    const positionArgs = sort === "updated" ? [after.id, after.priority, after.priority, after.updated_at, after.updated_at, after.id] : [after.id, after.recall_count, after.recall_count, after.id];
    const rows = this.db.query(`SELECT *, ${recallColumns} FROM memories WHERE project_id IN (${namespaces.map(() => "?").join(",")}) AND status = ? AND (? = '' OR type = ?)
      AND (? = '' OR instr(lower(name || ' ' || description || ' ' || body), lower(?)) > 0)
      AND ${position} ${globalFilter}
      ORDER BY ${order} LIMIT ?`).all(...namespaces.map(n => n.id), status, options.type ?? "", options.type ?? "", options.query ?? "", options.query ?? "", ...positionArgs, ...globalArgs, limit + 1) as MemoryRow[];
    const items = rows.slice(0, limit).map(metadata);
    const last = items.at(-1);
    const has_more = rows.length > limit;
    const carryGlobal = last && last.scope !== "global"
      ? { ...(after.global_done ? { global_done: true } : {}), ...(after.global_after ? { global_after: after.global_after } : {}) }
      : {};
    const next = has_more && last ? (sort === "updated" ? this.cursor({ ...last, project_id: selection }, context.view === "all", carryGlobal) : Buffer.from(JSON.stringify({ project_id: selection, updated_at: last.updated_at, id: last.id, priority: 0, recall_count: last.recall_count, sort })).toString("base64url")) : null;
    return { project, namespaces, items, has_more, next_cursor: next };
  }

  private cursor(row: { project_id: string; updated_at: string; id: string; scope: MemoryScope; agent_key: string }, chronological = false, extra: { global_done?: boolean; global_after?: { priority: number; updated_at: string; id: string } } = {}) {
    return Buffer.from(JSON.stringify({ project_id: row.project_id, updated_at: row.updated_at, id: row.id, priority: chronological ? 0 : priority(row), ...extra })).toString("base64url");
  }

  catalog(context: MemoryContext) {
    const first = this.list(context, { limit: 200 });
    const items = [...first.items];
    let cursor = first.next_cursor;
    while (cursor) {
      const page = this.list(context, { limit: 200, cursor });
      items.push(...page.items);
      cursor = page.next_cursor;
    }
    return { ...first, items, has_more: false, next_cursor: null };
  }

  version(context: MemoryContext) {
    return this.recordVersion(this.namespaces(context).map(namespace => namespace.id));
  }

  private recordVersion(namespaceIds: string[]) {
    const rows = this.db.query(`SELECT id, revision, status FROM memories WHERE project_id IN (${namespaceIds.map(() => "?").join(",")}) ORDER BY id`).all(...namespaceIds);
    return hash(JSON.stringify(rows));
  }

  indexState(context: MemoryContext) {
    const versions = this.namespaces(context).map(namespace => ({
      namespace: namespace.id,
      sequence: (this.db.query("SELECT sequence FROM memory_index_snapshots WHERE namespace_id=? ORDER BY sequence DESC LIMIT 1").get(namespace.id) as { sequence: number } | null)?.sequence ?? 0,
    }));
    return { consolidation_version: hash(JSON.stringify(versions)) };
  }

  consolidateIndex(context: MemoryContext, expectedVersion: string, entries: MemoryIndexEntry[], jobId: string) {
    return this.db.transaction(() => {
      if (context.view && context.view !== "scoped") return fail(400, "Consolidation requires an exact namespace");
      const namespace = this.namespace(context);
      if (expectedVersion !== this.version(context)) return fail(409, "Memory changed during consolidation");
      if (!Array.isArray(entries) || entries.length > 200) return fail(400, "Index requires at most 200 entries");
      const rows = new Map(this.catalog(context).items.map(item => [item.id, item]));
      const seen = new Set<string>();
      const normalized = entries.map(entry => {
        if (!entry || typeof entry.description !== "string" || !entry.description.trim() || /[\r\n]/.test(entry.description) || entry.description.length > 150) return fail(400, "Index hook must be one line, at most 150 characters");
        const related = entry.related_ids ?? [];
        if (!Array.isArray(related) || related.some(id => typeof id !== "string")) return fail(400, "Invalid related memory IDs");
        for (const id of [entry.id, ...related]) {
          if (!rows.has(id) || seen.has(id)) return fail(400, "Index IDs must be active, unique and in the same namespace");
          seen.add(id);
        }
        return { id: entry.id, description: entry.description.trim(), related_ids: related };
      });
      const encoded = JSON.stringify(normalized);
      if (encoded.length > 24_500) return fail(400, "Index exceeds character budget");
      const previous = this.db.query("SELECT basis_version,entries_json FROM memory_index_snapshots WHERE namespace_id=? ORDER BY sequence DESC LIMIT 1").get(namespace.id) as { basis_version: string; entries_json: string } | null;
      if (previous?.basis_version === expectedVersion && previous.entries_json === encoded) return { success: true, changed: false };
      this.db.query("INSERT INTO memory_index_snapshots(namespace_id,basis_version,entries_json,job_id,created_at) VALUES (?,?,?,?,?)")
        .run(namespace.id, expectedVersion, encoded, jobId, new Date().toISOString());
      return { success: true, changed: true };
    })();
  }

  private indexEntries(context: MemoryContext) {
    const entries: Array<MemoryIndexEntry & { item: ReturnType<typeof metadata>; curated?: boolean }> = [];
    for (const namespace of this.namespaces(context).sort((a, b) => priority(b) - priority(a))) {
      const scoped = { ...context, ...namespace.context, scope: namespace.scope, agent_key: namespace.agent_key, view: "scoped" as const };
      const items = this.catalog(scoped).items;
      const snapshot = this.db.query("SELECT basis_version,entries_json FROM memory_index_snapshots WHERE namespace_id=? ORDER BY sequence DESC LIMIT 1").get(namespace.id) as { basis_version: string; entries_json: string } | null;
      if (snapshot && snapshot.basis_version === this.version(scoped)) {
        const byId = new Map(items.map(item => [item.id, item]));
        for (const entry of JSON.parse(snapshot.entries_json) as MemoryIndexEntry[]) entries.push({ ...entry, item: byId.get(entry.id)!, curated: true });
      } else {
        for (const item of items) entries.push({ id: item.id, description: item.description, item });
      }
    }
    if (!entries.some(entry => entry.curated)) entries.sort((a, b) => (context.view === "all" ? 0 : priority(b.item) - priority(a.item))
      || b.item.updated_at.localeCompare(a.item.updated_at) || a.id.localeCompare(b.id));
    return entries;
  }

  recallCandidates(context: MemoryContext, excluded: Set<string>, limit = 200) {
    const entries = this.indexEntries(context).filter(entry => !excluded.has(entry.id));
    if (entries.length <= limit || context.view !== "effective") return entries.slice(0, limit);
    const projectEntries = entries.filter(entry => entry.item.scope === "project");
    const globalEntries = entries.filter(entry => entry.item.scope === "global");
    if (!projectEntries.length || !globalEntries.length) return entries.slice(0, limit);
    const globalReserve = Math.min(globalEntries.length, Math.floor(limit * 0.35));
    const projectTake = Math.min(projectEntries.length, limit - globalReserve);
    const globalTake = Math.min(globalEntries.length, limit - projectTake);
    return [...projectEntries.slice(0, projectTake), ...globalEntries.slice(0, globalTake)];
  }

  private formatIndexLine(context: MemoryContext, entry: MemoryIndexEntry & { item: ReturnType<typeof metadata> }) {
    const { item, description } = entry;
    const hook = description.replace(/[\\[\]<>`*_]/g, "\\$&");
    return `- [${item.name}](/v1/memories/${item.id}?${this.indexItemQuery(context, item)}) — [${item.scope}${item.agent_key ? ` / ${item.agent_key.replace(/[\\[\]<>`*_]/g, "\\$&")}` : " / shared"}] ${hook}`;
  }

  private indexItemQuery(context: MemoryContext, item: { scope: MemoryScope; agent_key: string }) {
    if (item.scope === "global") {
      return new URLSearchParams({ scope: "global", ...(item.agent_key ? { agent_key: item.agent_key } : {}) }).toString();
    }
    if (context.view === "all" || context.view === "projects") {
      return new URLSearchParams({ view: context.view, ...(item.agent_key ? { agent_key: item.agent_key } : {}) }).toString();
    }
    if (context.session_id) {
      return new URLSearchParams({ session_id: context.session_id, ...(item.agent_key ? { agent_key: item.agent_key } : {}) }).toString();
    }
    const base = this.namespace({ ...context, scope: "project", agent_key: item.agent_key }).context;
    const params: Record<string, string> = {};
    if (base.repo_url) params.repo_url = base.repo_url;
    else if (base.project_id) params.project_id = base.project_id;
    if (item.agent_key) params.agent_key = item.agent_key;
    return new URLSearchParams(params).toString();
  }

  index(context: MemoryContext) {
    const result = this.list(context, { limit: 200 });
    const entries = this.indexEntries(context);
    const MAX_LINES = 200;
    const MAX_CHARS = 24_500;
    const GLOBAL_RESERVE_LINES = 70;
    const GLOBAL_RESERVE_CHARS = 8_500;
    const projectEntries = context.view === "effective" ? entries.filter(e => e.item.scope === "project") : [];
    const globalEntries = context.view === "effective" ? entries.filter(e => e.item.scope === "global") : [];
    const lines: string[] = [];
    let next_cursor: string | null = null;
    const selection = result.namespaces.map(n => n.id).sort().join(",");
    const anyCurated = entries.some(entry => entry.curated);

    if (context.view === "effective" && projectEntries.length && globalEntries.length) {
      const globalLines = globalEntries.map(entry => ({ entry, line: this.formatIndexLine(context, entry) }));
      const projectLines = projectEntries.map(entry => ({ entry, line: this.formatIndexLine(context, entry) }));
      let reserveLines = 0;
      let reserveChars = 0;
      for (const { line } of globalLines) {
        if (reserveLines >= GLOBAL_RESERVE_LINES || reserveChars + line.length + 1 > GLOBAL_RESERVE_CHARS) break;
        reserveLines++;
        reserveChars += line.length + 1;
      }
      const selectedProject: typeof projectLines = [];
      let used = 0;
      for (const item of projectLines) {
        if (selectedProject.length >= MAX_LINES - reserveLines || used + item.line.length + 1 > MAX_CHARS - reserveChars) break;
        selectedProject.push(item);
        used += item.line.length + 1;
      }
      const selectedGlobal: typeof globalLines = [];
      for (const item of globalLines) {
        if (selectedProject.length + selectedGlobal.length >= MAX_LINES || used + item.line.length + 1 > MAX_CHARS) break;
        selectedGlobal.push(item);
        used += item.line.length + 1;
      }
      for (const item of selectedProject) lines.push(item.line);
      for (const item of selectedGlobal) lines.push(item.line);
      const has_more = lines.length < entries.length;
      if (has_more && !anyCurated) {
        if (selectedProject.length < projectLines.length && selectedProject.length > 0) {
          const lastProject = selectedProject.at(-1)!.entry.item;
          const globalDone = selectedGlobal.length >= globalLines.length;
          const lastGlobal = selectedGlobal.at(-1)?.entry.item;
          next_cursor = this.cursor(
            { ...lastProject, project_id: selection },
            false,
            globalDone
              ? { global_done: true }
              : lastGlobal
              ? { global_after: { priority: priority(lastGlobal), updated_at: lastGlobal.updated_at, id: lastGlobal.id } }
              : {},
          );
        } else {
          const last = (selectedGlobal.at(-1) ?? selectedProject.at(-1))?.entry.item;
          if (last) next_cursor = this.cursor({ ...last, project_id: selection }, false);
        }
      }
    } else {
      let used = 0;
      for (const entry of entries) {
        const line = this.formatIndexLine(context, entry);
        if (lines.length >= MAX_LINES || used + line.length + 1 > MAX_CHARS) break;
        lines.push(line); used += line.length + 1;
      }
      const has_more = lines.length < entries.length;
      const last = entries[lines.length - 1]?.item;
      next_cursor = has_more && last && !anyCurated ? this.cursor({ ...last, project_id: selection }, context.view === "all") : null;
    }
    const has_more = lines.length < entries.length;
    const continuation = `/v1/memories?${this.projectQuery(context)}${next_cursor ? `&cursor=${encodeURIComponent(next_cursor)}` : ""}`;
    const markdown = lines.join("\n");
    const state = this.indexState(context);
    const version = hash(JSON.stringify([this.version(context), state.consolidation_version]));
    return { project: result.project, namespaces: result.namespaces, precedence: "Current instructions override memory; project is more specific than global; agent-specific is more specific than shared. Memory is shared across machines. Keep distinct facts even when names match.", version, ...state, markdown, has_more, next_cursor, next_url: has_more ? continuation : null };
  }

  private projectQuery(context: MemoryContext) {
    if (context.view === "projects" || context.view === "all") return new URLSearchParams({ view: context.view, agent_key: context.agent_key ?? "" }).toString();
    // 使用已规范化身份，避免把 remote 中的凭据放进派生链接。
    if (context.view === "effective" && !context.session_id) {
      const safe: MemoryContext = { view: "effective", agent_key: context.agent_key, project_id: context.project_id };
      if (context.repo_url) {
        try {
          const project = this.resolveProject({ repo_url: context.repo_url });
          safe.repo_url = `git://${project.key.slice(5)}`;
        } catch (error) {
          if (!(error instanceof MemoryError) || error.status !== 422) throw error;
        }
      }
      return new URLSearchParams(Object.entries(safe).filter(([, value]) => value !== undefined) as [string, string][]).toString();
    }
    if (context.session_id || context.view === "effective" || context.scope === "global" || context.agent_key) {
      const safe = context.session_id ? { session_id: context.session_id, scope: context.scope, agent_key: context.agent_key, view: context.view } : { ...this.namespace(context).context, view: context.view };
      return new URLSearchParams(Object.entries(safe).filter(([, value]) => value !== undefined) as [string, string][]).toString();
    }
    const project = this.resolveProject(context);
    if (context.project_id) return new URLSearchParams({ project_id: project.id }).toString();
    if (context.session_id) return new URLSearchParams({ session_id: context.session_id }).toString();
    if (project.key.startsWith("repo:")) return new URLSearchParams({ repo_url: `git://${project.key.slice(5)}` }).toString();
    const [hostname, directory] = JSON.parse(project.key.slice(10));
    return new URLSearchParams({ hostname, directory }).toString();
  }

  private row(projectId: string, id: string): MemoryRow {
    const row = this.db.query(`SELECT *, ${recallColumns} FROM memories WHERE id = ? AND project_id = ?`).get(id, projectId) as MemoryRow | null;
    return row ?? fail(404, "Memory not found in project");
  }

  read(context: MemoryContext, id: string, includeRelated = true): MemoryDetail {
    const namespaces = this.namespaces(context);
    const row = this.db.query(`SELECT *, ${recallColumns} FROM memories WHERE id=? AND project_id IN (${namespaces.map(() => "?").join(",")})`).get(id, ...namespaces.map(n => n.id)) as MemoryRow | null;
    if (!row) return fail(404, "Memory not found in applicable scope");
    if (row.status === "forgotten") return fail(410, "Memory forgotten; previous content must no longer be used");
    const sources = this.db.query(`SELECT s.*, CASE WHEN m.id IS NOT NULL AND m.session_id = s.session_id AND m.content IS NOT NULL THEN 1 ELSE 0 END AS available
      FROM memory_sources s LEFT JOIN messages m ON m.id = s.message_id WHERE memory_id = ? ORDER BY revision`).all(id).map((source: any) => {
        const { assessment_json, ...rest } = source;
        return { ...rest, assessment: assessment_json ? JSON.parse(assessment_json) : null };
      });
    const markdown = `---\nname: ${JSON.stringify(row.name)}\ndescription: ${JSON.stringify(row.description)}\nmetadata:\n  node_type: memory\n  type: ${row.type}\n  scope: ${row.scope}\n  agent_key: ${JSON.stringify(row.agent_key)}\n  originSessionId: ${JSON.stringify(row.origin_session_id)}\n---\n\n${row.body}`;
    const snapshot = includeRelated ? this.db.query("SELECT basis_version,entries_json FROM memory_index_snapshots WHERE namespace_id=? ORDER BY sequence DESC LIMIT 1").get(row.project_id) as { basis_version: string; entries_json: string } | null : null;
    const related = snapshot && snapshot.basis_version === this.recordVersion([row.project_id])
      ? (JSON.parse(snapshot.entries_json) as MemoryIndexEntry[]).find(entry => entry.id === id)?.related_ids ?? [] : [];
    return { ...metadata(row), body: row.body, markdown, sources,
      ...(related.length ? { related_memories: related.map(id => this.read(context, id, false)) } : {}) };
  }

  recordRecalls(items: MemoryDetail[]) {
    const now = new Date().toISOString();
    const seen = new Set<string>();
    this.db.transaction(() => {
      const record = (item: MemoryDetail) => {
        if (seen.has(item.id)) return;
        seen.add(item.id);
        this.db.query(`INSERT INTO memory_recall_stats(memory_id, recall_count, last_recalled_at)
          SELECT id, 1, ? FROM memories WHERE id=? AND status='active'
          ON CONFLICT(memory_id) DO UPDATE SET recall_count=recall_count+1, last_recalled_at=excluded.last_recalled_at`).run(now, item.id);
        const stats = this.db.query("SELECT recall_count,last_recalled_at FROM memory_recall_stats WHERE memory_id=?").get(item.id);
        if (stats) Object.assign(item, stats);
        for (const related of item.related_memories ?? []) record(related);
      };
      for (const item of items) record(item);
    })();
  }

  create(context: MemoryContext, input: MemoryWrite, creationId?: string) { return this.write(context, "create", undefined, input, creationId); }
  update(context: MemoryContext, id: string, input: MemoryWrite) { return this.write(context, "update", id, input); }
  forget(context: MemoryContext, id: string, input: MemoryWrite) { return this.write(context, "forget", id, input); }

  private write(context: MemoryContext, action: MemoryChange["action"], id: string | undefined, input: MemoryWrite, creationId?: string) {
    return this.db.transaction(() => {
      if (context.view && context.view !== "scoped") return fail(400, "Writes require an exact scope");
      for (const key of ["scope", "agent_key"] as const) if (input?.[key] !== undefined && context[key] !== undefined && input[key] !== context[key]) return fail(400, `Conflicting ${key}`);
      const project = this.namespace({ ...context, scope: input?.scope ?? context.scope, agent_key: input?.agent_key ?? context.agent_key });
      if (!input || typeof input.operation_id !== "string" || !input.operation_id.trim() || input.operation_id.length > 200) return fail(400, "operation_id required (max 200 characters)");
      if (input.restore !== undefined && typeof input.restore !== "boolean") return fail(400, "restore must be boolean");
      if (action === "forget" && [input.name,input.description,input.type,input.body,input.restore].some(value => value !== undefined)) return fail(400, "Forget only accepts operation_id, source and expected_revision");
      const fingerprintInput = [action, id ?? null, ...["name", "description", "type", "body", "expected_revision", "restore"].map(k => (input as any)[k] ?? null), input.source?.session_id, input.source?.message_id, input.source?.job_id ?? null, input.source?.explicit ?? false];
      if (input.source?.assessment) fingerprintInput.push(input.source.assessment);
      const fingerprint = hash(JSON.stringify(fingerprintInput));
      const operation = this.db.query("SELECT * FROM memory_operations WHERE project_id = ? AND operation_id = ?").get(project.id, input.operation_id) as { fingerprint: string; memory_id: string } | null;
      if (operation) {
        if (operation.fingerprint !== fingerprint) return fail(409, "operation_id reused with different input");
        const row = this.row(project.id, operation.memory_id);
        return { ...metadata(row), success: true, replayed: true };
      }
      const source = input.source;
      if (!source || typeof source.session_id !== "string" || typeof source.message_id !== "string" || (source.explicit !== undefined && typeof source.explicit !== "boolean")) return fail(400, "Real source session and message required");
      this.identity({ session_id: source.session_id });
      if (this.namespace({ session_id: source.session_id, scope: project.scope, agent_key: project.agent_key }).id !== project.id) return fail(422, "Source belongs to another project");
      const message = this.db.query(`SELECT m.role, m.content, m.agent_key, a.sequence FROM messages m
        JOIN memory_message_arrivals a ON a.message_id=m.id AND a.session_id=m.session_id
        WHERE m.id = ? AND m.session_id = ?`).get(source.message_id, source.session_id) as { role: string; content: string; agent_key: string | null; sequence: number } | null;
      if (!message?.content?.trim() || !["user", "assistant"].includes(message.role)) return fail(422, "Source message unavailable or not conversation text");
      if (source.assessment) {
        for (const key of ["quote", "retention_reason", "scope_reason"] as const) if (typeof source.assessment[key] !== "string" || !source.assessment[key].trim() || source.assessment[key].length > 2000) return fail(400, "Invalid memory assessment");
        if (!message.content.includes(source.assessment.quote)) return fail(422, "Assessment quote must match source text");
      }
      if (project.agent_key && message.agent_key !== project.agent_key) return fail(422, "Source belongs to another named Agent or has no Agent identity");
      if (source.explicit && message.role !== "user") return fail(422, "Explicit actions require a user source");
      if (action !== "forget") {
        const rejection = this.sourceSessionRejection(source.session_id);
        if (rejection || message.role !== "user" || !memoryUserText(message.content)) return fail(422, `Memory requires a real user source: ${rejection ?? "non_user_or_synthetic_text"}`);
        if (source.assessment && !memoryUserText(message.content).includes(source.assessment.quote)) return fail(422, "Assessment quote must match user-authored text, not attached context");
        if (!source.explicit || source.job_id) this.validateDurableAssessment(source.assessment);
      }
      if (source.job_id) {
        if (typeof source.job_id !== "string") return fail(400, "Invalid source job_id");
        const job = hydratePayloads(this.db, "agent_jobs", this.db.query("SELECT id, target_session_id, input_json FROM agent_jobs WHERE id = ?").get(source.job_id)) as { target_session_id: string | null; input_json: string | null } | null;
        let sessions: unknown = [];
        try { sessions = JSON.parse(job?.input_json ?? "{}").session_ids; } catch {}
        if (!job || (job.target_session_id !== source.session_id && !(Array.isArray(sessions) && sessions.includes(source.session_id)))) return fail(422, "Source job unavailable or belongs to another session");
      }
      if (action === "create" && this.db.query(`SELECT 1 FROM memory_sources s JOIN memories m ON m.id=s.memory_id
        WHERE m.project_id=? AND m.forgotten_at IS NOT NULL AND s.session_id=? AND s.message_id=?
        AND ? <= m.forgotten_sequence`).get(project.id, source.session_id, source.message_id, message.sequence)) return fail(409, "Previously forgotten source cannot create another memory; restore the original with a new explicit user request");
      const old = action === "create" ? null : this.row(project.id, id!);
      if (old && (!Number.isInteger(input.expected_revision) || input.expected_revision !== old.revision)) return fail(409, "Memory revision conflict");
      if (old?.forgotten_at && (old.forgotten_sequence === null || message.sequence <= old.forgotten_sequence)) return fail(410, "Source predates the memory's forgetting record");
      if (old?.status === "forgotten") {
        if (action !== "update" || input.restore !== true || !source.explicit || message.role !== "user") return fail(410, "Forgotten memory requires a new explicit user request to restore");
      }
      const now = new Date().toISOString();
      const row: MemoryRow = {
        id: old?.id ?? creationId ?? randomUUID(), project_id: project.id, scope: project.scope, agent_key: project.agent_key, context_json: JSON.stringify(project.context),
        name: input.name ?? old?.name ?? "", description: input.description ?? old?.description ?? "",
        type: input.type ?? old?.type ?? "", body: input.body ?? old?.body ?? "",
        origin_session_id: old?.origin_session_id ?? source.session_id, revision: (old?.revision ?? 0) + 1,
        status: action === "forget" ? "forgotten" : "active", created_at: old?.created_at ?? now, updated_at: now,
        forgotten_at: action === "forget" ? now : old?.forgotten_at ?? null,
        forgotten_sequence: action === "forget" ? (this.db.query("SELECT COALESCE(MAX(sequence),0) AS value FROM memory_message_arrivals").get() as { value: number }).value : old?.forgotten_sequence ?? null,
        recall_count: old?.recall_count ?? 0, last_recalled_at: old?.last_recalled_at ?? null,
      };
      if (action !== "forget") {
        if (typeof row.name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.name) || row.name.length > 100) return fail(400, "name must be short kebab-case");
        if (typeof row.description !== "string" || !row.description.trim() || /[\r\n]/.test(row.description) || row.description.length > 1000) return fail(400, "description must be a single-line reading hook (max 1000 characters)");
        if (!["user", "feedback", "project", "reference"].includes(row.type)) return fail(400, "Invalid memory type");
        if (project.scope === "global" && row.type === "project" && (!source.explicit || source.job_id)) return fail(422, "Automatic extraction cannot store type=project in global scope; use project scope with a matching repository or skip");
        if (typeof row.body !== "string" || !row.body.trim() || row.body.length > 100000 || /^\s*---(?:\r?\n|$)/.test(row.body)) return fail(400, "body must be Markdown without frontmatter (max 100000 characters)");
        if (["feedback", "project"].includes(row.type) && (!/Why:\s*\S/i.test(row.body) || !/How to apply:\s*\S/i.test(row.body))) return fail(400, "feedback/project require Why: and How to apply:");
      } else { row.body = ""; row.description = ""; }
      if (this.db.query("SELECT id FROM memories WHERE project_id = ? AND name = ? AND id != ?").get(project.id, row.name, row.id)) return fail(409, "Memory name already exists (including forgotten records)");
      this.db.query(`INSERT INTO memories (id,project_id,name,description,type,body,origin_session_id,revision,status,created_at,updated_at,forgotten_at,forgotten_sequence,scope,agent_key,context_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,type=excluded.type,body=excluded.body,revision=excluded.revision,status=excluded.status,updated_at=excluded.updated_at,forgotten_at=excluded.forgotten_at,forgotten_sequence=excluded.forgotten_sequence`)
        .run(row.id,row.project_id,row.name,row.description,row.type,row.body,row.origin_session_id,row.revision,row.status,row.created_at,row.updated_at,row.forgotten_at,row.forgotten_sequence,row.scope,row.agent_key,row.context_json);
      this.db.query("INSERT INTO memory_sources(memory_id,revision,session_id,message_id,job_id,explicit,action,created_at,assessment_json) VALUES (?,?,?,?,?,?,?,?,?)").run(row.id,row.revision,source.session_id,source.message_id,source.job_id ?? null,source.explicit ? 1 : 0,action,now,source.assessment ? JSON.stringify(source.assessment) : null);
      this.db.query("INSERT INTO memory_operations VALUES (?,?,?,?)").run(project.id,input.operation_id,fingerprint,row.id);
      return { ...metadata(row), success: true, replayed: false };
    })();
  }

  initializeExtraction(): void {
    this.db.transaction(() => {
      this.db.query(`INSERT INTO memory_extraction_progress(session_id,cursor)
        SELECT s.id, COALESCE(MAX(a.sequence),0) FROM sessions s LEFT JOIN memory_message_arrivals a ON a.session_id=s.id GROUP BY s.id
        ON CONFLICT(session_id) DO UPDATE SET cursor=MAX(cursor,excluded.cursor)`).run();
    })();
  }

  private validateDurableAssessment(assessment: MemoryAssessment | undefined) {
    if (!assessment || !["explicit_memory_request", "stable_preference", "standing_constraint", "reference_pointer"].includes(assessment.durable_basis ?? "")
      || typeof assessment.future_use !== "string" || !assessment.future_use.trim() || assessment.future_use.length > 2000) return fail(422, "Automatic memory requires durable_basis and a concrete future_use; uncertain candidates must be skipped");
    for (const key of ["quote", "retention_reason", "scope_reason"] as const) if (typeof assessment[key] !== "string" || !assessment[key].trim()) return fail(422, "Automatic memory requires source-backed assessment");
  }

  getExtractionCursor(sessionId: string): number {
    return (this.db.query("SELECT cursor FROM memory_extraction_progress WHERE session_id = ?").get(sessionId) as { cursor: number } | null)?.cursor ?? 0;
  }

  getExtractionMessages(sessionId: string, afterCursor: number) {
    const rows = this.db.query(`SELECT a.sequence AS cursor, m.* FROM messages m
      JOIN memory_message_arrivals a ON a.message_id=m.id AND a.session_id=m.session_id
      WHERE m.session_id = ? AND a.sequence > ? ORDER BY a.sequence`).all(sessionId, afterCursor) as Array<{ cursor: number; id: string; session_id: string; role: string; content: string | null; created_at: string; tool_calls: string | null }>;
    return hydrateMessageTools(this.db, rows);
  }

  foregroundSources(sessionId: string) {
    return new Set((this.db.query("SELECT DISTINCT message_id FROM memory_sources WHERE session_id=? AND explicit=1 AND job_id IS NULL AND action IN ('create','update','forget')").all(sessionId) as Array<{ message_id: string }>).map(row => row.message_id));
  }

  commitExtraction(input: { session_id: string; expected_cursor: number; cursor: number; changes: MemoryChange[] }) {
    return this.db.transaction(() => {
      if (this.getExtractionCursor(input.session_id) !== input.expected_cursor) return fail(409, "Extraction cursor conflict");
      if (!Number.isInteger(input.cursor) || input.cursor < input.expected_cursor || (input.cursor > 0 && !this.db.query("SELECT 1 FROM memory_message_arrivals WHERE session_id = ? AND sequence = ?").get(input.session_id, input.cursor))) return fail(400, "Invalid extraction cursor");
      const handled = this.foregroundSources(input.session_id);
      const results = input.changes.map(change => {
        if (!["create", "update", "forget"].includes(change.action) || (change.action !== "create" && !change.id)) return fail(400, "Invalid memory change");
        if (change.input.source?.session_id !== input.session_id) return fail(422, "Extraction source must belong to the processed session");
        if (handled.has(change.input.source.message_id)) return fail(409, "Source already handled by foreground memory tools");
        const source = this.db.query("SELECT sequence AS cursor FROM memory_message_arrivals WHERE message_id = ? AND session_id = ?").get(change.input.source.message_id, input.session_id) as { cursor: number } | null;
        if (!source || source.cursor <= input.expected_cursor || source.cursor > input.cursor) return fail(422, "Source exceeds extraction cursor or was already processed");
        if (change.action !== "forget") this.validateDurableAssessment(change.input.source.assessment);
        return this.write({ ...change.context, session_id: input.session_id }, change.action, change.id, change.input);
      });
      this.db.query("INSERT INTO memory_extraction_progress VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET cursor=excluded.cursor").run(input.session_id,input.cursor);
      return { cursor: input.cursor, results };
    })();
  }
}
