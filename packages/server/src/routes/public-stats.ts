import { Hono, type Context } from "hono";
import { PUBLIC_STATS_MAX_HISTORY_DAYS } from "@agent-tracker/shared";
import { PublicationError, type ProjectBoardPublications } from "../services/project-board-publications";

export function createPublicStatsRoute(publications: ProjectBoardPublications) {
  const app = new Hono();

  app.use("/v1/public-stats/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/v1/public-stats/status", (c) => {
    return c.json(publications.legacyView().status());
  });

  app.get("/v1/public-stats/preview", async (c) => {
    const service = publications.legacyView();
    const raw = c.req.query("days");
    const days = raw === undefined ? service.defaultPreviewDays : Number(raw);
    if ((raw !== undefined && !/^\d+$/.test(raw)) || !Number.isInteger(days) || days < 1 || days > PUBLIC_STATS_MAX_HISTORY_DAYS) {
      return c.json({ error: `days 必须是 1 到 ${PUBLIC_STATS_MAX_HISTORY_DAYS} 的整数` }, 400);
    }
    return c.json(await service.preview(days, raw === undefined));
  });

  app.use("/v1/public-stats/boards/:project", async (c, next) => {
    if (c.req.method !== "GET" && !/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")) {
      return c.json({ error: "请求须使用 JSON 格式" }, 415);
    }
    await next();
  });
  const result = (c: Context, action: () => ReturnType<ProjectBoardPublications["status"]>) => {
    try { return c.json(action()); }
    catch (error) {
      if (error instanceof PublicationError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  };
  app.get("/v1/public-stats/boards/:project", (c) => result(c, () => publications.status(c.req.param("project"))));
  app.put("/v1/public-stats/boards/:project", async (c) => {
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data !== "object" || Array.isArray(data)) return c.json({ error: "请填写发布配置" }, 400);
    return result(c, () => publications.configure(c.req.param("project"), data));
  });
  app.patch("/v1/public-stats/boards/:project", async (c) => {
    const data = await c.req.json().catch(() => null);
    if (typeof data?.enabled !== "boolean") return c.json({ error: "请提供有效的发布开关" }, 400);
    return result(c, () => publications.setEnabled(c.req.param("project"), data.enabled));
  });

  return app;
}
