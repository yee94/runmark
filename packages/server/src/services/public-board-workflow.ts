import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { PUBLIC_BOARD_CARD_LIMIT, PUBLIC_BOARD_EVENT_LIMIT, sanitizePublicBoardTitle, type PublicBoardStage, type PublicBoardWorkflow } from "@agent-tracker/shared";
import { isWorkflowStage, ProjectBoard } from "./project-board";

function dateOnly(timestamp: string): string {
  return new Date(Date.parse(timestamp) + 8 * 3_600_000).toISOString().slice(0, 10);
}

function minuteOnly(timestamp: string): string {
  return `${new Date(timestamp).toISOString().slice(0, 16)}:00.000Z`;
}

function stage(value: unknown): PublicBoardStage | null {
  return value === "todo" ? "doing" : isWorkflowStage(value) ? value : null;
}

export function publicBoardWorkflow(db: Database, boardId: string, secret: string, matchedRepository: (repo: string) => boolean): PublicBoardWorkflow {
  const board = new ProjectBoard(db);
  const project = board.generatedBoard(boardId, true);
  if (!project?.repo || !matchedRepository(project.repo)) return { cards: [], events: [] };
  const pseudonym = (kind: string, id: string | number) => createHmac("sha256", secret)
    .update(`public-board:${boardId}:${kind}:${id}`).digest("hex").slice(0, 24);
  const aliases = new Map<string, string>();
  const cards = board.cards(boardId).slice(0, PUBLIC_BOARD_CARD_LIMIT).flatMap((card) => {
    const current = stage(card.stage);
    if (!current || !Number.isFinite(Date.parse(card.changed_at))) return [];
    const id = pseudonym("card", card.matter_id);
    aliases.set(card.matter_id, id);
    const title = sanitizePublicBoardTitle((card.public_title?.trim() || card.title).replaceAll(secret, "[已隐藏]"));
    return [{ id, stage: current, date: dateOnly(card.changed_at), time: minuteOnly(card.changed_at), ...(title ? { title } : {}) }];
  });
  const rows = db.query<{ id: number; matter_id: string; before_stage: string | null; after_stage: string | null; changed_at: string }, [string, string, number]>(`
    SELECT id, matter_id, json_extract(before_json, '$.stage') AS before_stage,
      json_extract(after_json, '$.stage') AS after_stage, changed_at
    FROM matter_workflow_events WHERE matter_id IN (SELECT value FROM json_each(?))
      AND json_extract(after_json, '$.project_id') = ?
      AND json_extract(before_json, '$.stage') IS NOT json_extract(after_json, '$.stage')
    ORDER BY changed_at DESC, id DESC LIMIT ?
  `).all(JSON.stringify([...aliases.keys()]), boardId, PUBLIC_BOARD_EVENT_LIMIT);
  const events = rows.flatMap(({ id, matter_id, before_stage, after_stage, changed_at }) => {
    const from = stage(before_stage);
    const to = stage(after_stage);
    if (!to || from === to || !Number.isFinite(Date.parse(changed_at))) return [];
    return [{ id: aliases.get(matter_id)!, key: pseudonym("event", id), from, to, date: dateOnly(changed_at), time: minuteOnly(changed_at) }];
  });
  return { cards, events };
}
