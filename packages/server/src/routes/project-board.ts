import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { localWrite } from '../db/bridge-outbox';
import { getCookie } from "hono/cookie";
import { createSessionToken, extractApiKey, SESSION_COOKIE } from "../auth";
import { isWorkflowStage, ProjectBoard, UNASSIGNED_PROJECT } from "../services/project-board";
import type { ProjectBoardPublications } from "../services/project-board-publications";

const ranges = new Set(["today", "yesterday", "7d", "30d", "all"]);
const shareHours = new Set([1, 24, 168, 720]);
type Share = { id: string; project_id: string; created_at: string; expires_at: string };

function actor(c: Context) {
  const key = extractApiKey(c);
  const token = key ? createSessionToken(key) : getCookie(c, SESSION_COOKIE);
  return token ? `manual:${createHash("sha256").update(token).digest("hex").slice(0, 12)}` : "manual";
}

async function fields(c: Context): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")) return {};
  const data = await c.req.json().catch(() => null);
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

export function createProjectBoardRoute(db: Database, apiKey: string, publications: ProjectBoardPublications) {
  const app = new Hono();
  const board = new ProjectBoard(db);
  const signature = (id: string) => createHmac("sha256", apiKey).update(`runmark-project-board-v1:${id}`).digest("base64url");
  const sharePayload = (row: Share) => ({
    id: row.id, created_at: row.created_at, expires_at: row.expires_at,
    path: `/projects/#share=${row.id}.${signature(row.id)}`,
  });
  const shareById = db.query<Share, [string]>("SELECT * FROM project_board_shares WHERE id = ?");

  app.use("/v1/project-boards/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get("/v1/project-boards", (c) => {
    c.header("Cache-Control", "no-store");
    const generated = new Map(board.generatedBoards(true).map((item) => [item.project_id, item]));
    const all = board.projects();
    const list = [];
    for (const [id, entry] of generated) {
      const live = all.find((p) => p.id === id);
      list.push({ id, name: live?.name ?? entry.name, repo: live?.repo ?? entry.repo, created_at: entry.created_at });
    }
    return c.json(list);
  });

  app.get("/v1/project-boards/admin", (c) => {
    const statuses = publications.summaries();
    return c.json(board.boardAdminSummaries().map((item) => ({ ...item, publication_enabled: statuses.get(item.project_id) ?? null })));
  });

  app.get("/v1/project-boards/candidates", (c) => {
    const generated = new Map(board.generatedBoards(false).map((item) => [item.project_id, item]));
    return c.json(board.projects()
      .filter(({ id }) => id !== UNASSIGNED_PROJECT)
      .map(({ id, name, repo }) => ({
        id,
        name,
        repo,
        generated: generated.has(id),
        enabled: generated.get(id)?.enabled ?? false,
      })));
  });

  app.post("/v1/project-boards", async (c) => {
    const data = await fields(c);
    const id = typeof data.project_id === "string" ? data.project_id.trim() : "";
    const project = board.projects().find((item) => item.id === id && item.id !== UNASSIGNED_PROJECT);
    if (!project) return c.json({ error: "请选择有效的代码仓库项目" }, 400);
    const { board: entry, created } = board.generateBoard(project);
    board.syncLegacyMatters();
    return c.json({
      id: entry.project_id,
      name: entry.name,
      repo: entry.repo,
      enabled: entry.enabled,
      created_at: entry.created_at,
      updated_at: entry.updated_at,
      created,
    }, created ? 201 : 200);
  });

  app.patch("/v1/project-boards/:project", async (c) => {
    const data = await fields(c);
    if (typeof data.enabled !== "boolean") return c.json({ error: "请提供有效的状态开关" }, 400);
    const updated = board.setBoardEnabled(c.req.param("project"), data.enabled);
    if (!updated) return c.json({ error: "该项目未生成看板" }, 404);
    return c.json({
      id: updated.project_id,
      name: updated.name,
      repo: updated.repo,
      enabled: updated.enabled,
      created_at: updated.created_at,
      updated_at: updated.updated_at,
    });
  });

  app.delete("/v1/project-boards/:project", (c) => {
    const removed = board.deleteBoard(c.req.param("project"));
    if (removed) publications.schedule();
    return removed ? c.json({ deleted: true }) : c.json({ error: "该项目未生成看板" }, 404);
  });

  app.get("/v1/project-boards/:project", (c) => {
    const id = c.req.param("project");
    const entry = board.generatedBoard(id);
    if (!entry) return c.json({ error: "该项目尚未生成实况看板" }, 404);
    if (!entry.enabled) return c.json({ error: "该项目实况看板已停止，请在 Runmark 后台重新启用" }, 404);
    const project = board.projects().find((item) => item.id === id);
    const range = c.req.query("range") ?? "today";
    if (!project) return c.json({ error: "项目不存在" }, 404);
    if (!ranges.has(range)) return c.json({ error: "无效的统计区间" }, 400);
    return c.json({ ...board.snapshot(project, range, `public:${project.id}`), can_edit: false });
  });

  app.post("/v1/project-boards/:project/matters", async (c) => {
    const project = c.req.param("project");
    const data = await fields(c);
    const title = typeof data.title === "string" ? data.title.trim() : "";
    if (!board.generatedBoard(project)) return c.json({ error: "该项目尚未生成实况看板" }, 404);
    if (!title || title.length > 160) return c.json({ error: "事项标题须为 1–160 个字符" }, 400);
    board.syncLegacyMatters();
    const result = localWrite(db, () => board.create(project, title, actor(c), "新建事项"), row => row.created ? {kind:'matter',action:'create',id:row.id,project,title} : null);
    return c.json(result, result.created ? 201 : 200);
  });

  app.get("/v1/project-boards/:project/matters/:matter/history", (c) => {
    const state = board.state(c.req.param("matter"));
    if (state?.project_id !== c.req.param("project")) return c.json({ error: "事项不存在" }, 404);
    return c.json(board.history(state.matter_id));
  });

  app.patch("/v1/project-boards/:project/matters/:matter", async (c) => {
    const { project, matter } = c.req.param();
    const data = await fields(c);
    const state = board.state(matter);
    if (!state || state.project_id !== project) return c.json({ error: "事项不存在" }, 404);
    const revision = data.revision;
    const reason = typeof data.reason === "string" ? data.reason.trim() : "";
    const stage = data.stage;
    const locked = data.locked;
    const publicTitle = data.public_title;
    const target = data.project_id;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || !reason || reason.length > 500 ||
        (stage !== undefined && !isWorkflowStage(stage)) || (locked !== undefined && typeof locked !== "boolean") ||
        (publicTitle != null && (typeof publicTitle !== "string" || publicTitle.trim().length > 160)) ||
        (target !== undefined && !board.projects().some(({ id }) => id === target))) {
      return c.json({ error: "请提供有效的状态、版本和变更原因" }, 400);
    }
    const patch = {
      ...(isWorkflowStage(stage) ? { stage } : {}),
      ...(typeof locked === "boolean" ? { locked: Number(locked) } : {}),
      ...(typeof target === "string" ? { project_id: target } : {}),
      ...(target !== undefined && target !== project ? { public_title: null } :
        publicTitle === null || typeof publicTitle === "string" ? { public_title: publicTitle?.trim() || null } : {}),
    };
    const result = localWrite(db, () => board.change(matter, revision, patch, actor(c), reason), row => row?.changed ? {kind:'matter',action:'change',id:matter,base:state,patch,reason} : null);
    if (!result) return c.json({ error: "事项已变更，请刷新后重试" }, 409);
    return c.json(result);
  });

  app.get("/v1/project-boards/:project/shares", (c) => {
    const rows = db.query<Share, [string, string]>(`
      SELECT * FROM project_board_shares WHERE project_id = ? AND expires_at > ? ORDER BY created_at DESC
    `).all(c.req.param("project"), new Date().toISOString());
    return c.json(rows.map(sharePayload));
  });

  app.post("/v1/project-boards/:project/shares", async (c) => {
    const { hours } = await fields(c);
    const project = c.req.param("project");
    if (project === UNASSIGNED_PROJECT || !board.generatedBoard(project, true)) {
      return c.json({ error: "只能分享已启用的项目看板" }, 400);
    }
    if (typeof hours !== "number" || !shareHours.has(hours)) return c.json({ error: "无效的有效期" }, 400);
    const now = Date.now();
    const row = {
      id: randomBytes(24).toString("hex"), project_id: project,
      created_at: new Date(now).toISOString(), expires_at: new Date(now + hours * 3_600_000).toISOString(),
    };
    db.query("INSERT INTO project_board_shares (id, project_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(row.id, row.project_id, row.created_at, row.expires_at);
    return c.json(sharePayload(row), 201);
  });

  app.delete("/v1/project-boards/:project/shares/:share", (c) => {
    const result = db.query("DELETE FROM project_board_shares WHERE id = ? AND project_id = ?")
      .run(c.req.param("share"), c.req.param("project"));
    return result.changes ? c.json({ revoked: true }) : c.json({ error: "链接不存在" }, 404);
  });

  app.get("/v1/public/project-board", (c) => {
    c.header("Cache-Control", "no-store");
    const match = /^Bearer ([0-9a-f]{48})\.([A-Za-z0-9_-]{43})$/.exec(c.req.header("Authorization") ?? "");
    const row = match && timingSafeEqual(Buffer.from(signature(match[1])), Buffer.from(match[2])) ? shareById.get(match[1]) : null;
    const enabledBoard = row ? board.generatedBoard(row.project_id, true) : null;
    const project = row && enabledBoard && row.expires_at > new Date().toISOString() && row.project_id !== UNASSIGNED_PROJECT
      ? board.projects().find(({ id }) => id === row.project_id) : null;
    if (!project || !row) return c.json({ error: "链接已失效、已停止或已撤销" }, 404);
    const range = c.req.query("range") ?? "today";
    if (!ranges.has(range)) return c.json({ error: "无效的统计区间" }, 400);
    return c.json({ ...board.snapshot(project, range, row.id), expires_at: row.expires_at });
  });

  return app;
}
