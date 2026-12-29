import { Hono } from "hono";
import type { ServerConfig } from "../config";

export function createHelpRoute(cfg: ServerConfig) {
  const app = new Hono();

  app.get("/v1/help/context", (c) => {
    c.header("Cache-Control", "no-store");
    const requestUrl = new URL(c.req.url);
    return c.json({
      endpoint: requestUrl.origin,
      apiKey: cfg.apiKey,
      apiKeyVisible: true,
      publicDashboard: cfg.publicDashboard,
    });
  });

  return app;
}
