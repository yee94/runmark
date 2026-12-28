import type { Database } from "bun:sqlite";
import type { IngestEvent } from "@agent-tracker/shared";
import { origin } from "../db/bridge-log";
import { MemoryService, MemoryError } from "./memory";
import { ProjectBoard, isWorkflowStage } from "./project-board";
import { ingestService } from "./ingest";
import { digest } from "../db/payloads";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// 只提交相对共同版本发生变化的字段。同字段不同值时保留当前值，另存传入版本。
function mergeFields(base: any, current: any, input: any, fields: string[]) {
  const patch: Record<string, any> = {},
    alternative: Record<string, any> = {};
  for (const key of fields) {
    if (!Object.hasOwn(input, key) || input[key] === base[key] || input[key] === current[key]) continue;
    if (current[key] === base[key]) patch[key] = input[key];
    else alternative[key] = input[key];
  }
  return { patch, alternative };
}

export function mergePush(db: Database, peer: string, request: any, onIngested?: (events: IngestEvent[]) => void) {
  if (request.stream !== origin(db).stream || !uuid.test(request.id) || typeof request.command !== "string")
    throw Error("Invalid push");
  const key = digest(peer + ":" + request.id),
    hash = digest(request.command);
  const op = JSON.parse(request.command);
  let notify: IngestEvent[] = [];
  const head = db
    .transaction(() => {
      const seen = db
        .query<{ hash: string; head: number }, [string]>("SELECT * FROM bridge_receipts WHERE id=?")
        .get(key);
      if (seen) {
        if (seen.hash !== hash) throw Error("Operation changed");
        return seen.head;
      }
      function conflict(id: string, values: object) {
        if (!Object.keys(values).length) return;
        db.query("INSERT OR IGNORE INTO bridge_conflicts VALUES(?,?,?,?,?,?)").run(
          digest(key + id + JSON.stringify(values)),
          op.kind,
          id,
          JSON.stringify(Object.keys(values)),
          JSON.stringify(values),
          new Date().toISOString()
        );
      }
      if (op.kind === "ingest" && Array.isArray(op.events) && ["native", "otlp"].includes(op.source)) {
        for (const event of op.events) {
          if (event.type !== "message" || typeof event.message_id !== "string") continue;
          const old = db
            .query<{ content: string }, [string]>("SELECT content FROM messages WHERE id=?")
            .get(event.message_id);
          const text = typeof event.content === "string" ? event.content : JSON.stringify(event.content ?? {});
          if (old && old.content !== text) conflict(event.message_id, { content: text });
        }
        const result = ingestService.ingestBatch(db, op.events, op.source);
        if (result.errors.length) throw new Error("对话合并失败，已保留本机变更");
        if (!op.skipAgents) notify = result.appliedEvents;
      } else if (op.kind === "recall" && Array.isArray(op.ids)) {
        const at =
          typeof op.at === "string" && Number.isFinite(Date.parse(op.at)) && Date.parse(op.at) <= Date.now()
            ? op.at
            : new Date().toISOString();
        for (const id of new Set<string>(op.ids))
          db.query(
            `INSERT INTO memory_recall_stats(memory_id,recall_count,last_recalled_at)
        SELECT id,1,? FROM memories WHERE id=? AND status='active'
        ON CONFLICT(memory_id) DO UPDATE SET recall_count=recall_count+1,last_recalled_at=max(last_recalled_at,excluded.last_recalled_at)`
          ).run(at, id);
      } else if (op.kind === "memory") {
        const service = new MemoryService(db);
        const current = db
          .query("SELECT name,description,type,body,status,revision FROM memories WHERE id=?")
          .get(op.id) as any;
        try {
          if (op.action === "create") {
            if (!uuid.test(op.id) || current) throw new MemoryError(409, "Duplicate memory");
            service.create(op.ctx, op.body, op.id);
          } else if (op.action === "forget" && current) {
            if (current.status !== "forgotten")
              service.forget(op.ctx, op.id, { ...op.body, expected_revision: current.revision });
          } else if (op.action === "update" && current && op.base) {
            if (current.status === "forgotten" && !op.body.restore) throw new MemoryError(410, "Forgotten");
            const fields = ["name", "description", "type", "body"];
            const { patch, alternative } = mergeFields(op.base, current, op.body, fields);
            if (Object.keys(patch).length || op.body.restore) {
              const body = { ...op.body, expected_revision: current.revision };
              for (const field of fields) delete body[field];
              service.update(op.ctx, op.id, { ...body, ...patch });
            }
            conflict(op.id, alternative);
          } else throw new MemoryError(404, "Unknown memory");
        } catch (e) {
          if (!(e instanceof MemoryError)) throw e;
          conflict(op.id, e.status === 410 ? { status: "forgotten" } : { input: op.body });
        }
      } else if (op.kind === "matter") {
        const board = new ProjectBoard(db);
        const current = board.state(op.id);
        if (
          op.action === "create" &&
          op.id.startsWith("matter-") &&
          uuid.test(op.id.slice(7)) &&
          !current &&
          typeof op.title === "string" &&
          op.title.length <= 160 &&
          board.generatedBoard(op.project)
        ) {
          const result = board.create(
            op.project,
            op.title,
            "manual:bridge",
            "新建事项",
            "doing",
            undefined,
            undefined,
            op.id.slice(7)
          );
          if (!result.created) conflict(op.id, { title: op.title, existing: result.id });
        } else if (op.action === "change" && current && op.base) {
          const { patch, alternative } = mergeFields(op.base, current, op.patch, [
            "stage",
            "project_id",
            "locked",
            "public_title",
          ]);
          if (
            ("stage" in patch && !isWorkflowStage(patch.stage)) ||
            ("locked" in patch && ![0, 1].includes(patch.locked)) ||
            ("project_id" in patch && !board.projects().some((p) => p.id === patch.project_id)) ||
            (patch.public_title != null &&
              (typeof patch.public_title !== "string" || patch.public_title.length > 160)) ||
            typeof op.reason !== "string" ||
            !op.reason.trim() ||
            op.reason.length > 500
          )
            throw Error("Invalid matter");
          if (Object.keys(patch).length) board.change(op.id, current.revision, patch, "manual:bridge", op.reason);
          conflict(op.id, alternative);
        } else conflict(op.id, { input: op });
      } else throw Error("Unsupported operation");
      const head = origin(db).head;
      db.query("INSERT INTO bridge_receipts VALUES(?,?,?)").run(key, hash, head);
      return head;
    })
    .immediate();
  if (notify.length) onIngested?.(notify);
  return { head };
}
