import { Hono } from "hono";
import type { Context } from "hono";
import type { FileLogger } from "@agent-tracker/shared";
import type { ServerConfig } from "../config";
import { getServerVersion } from "../config";
import { checkForUpdates, getUpdateStatus } from "../services/update";

const manual = { manualOnly: true, message: '请先备份数据和配置，再手动升级 Runmark Server。' };

export function createUpdateRoute(
  cfg: ServerConfig,
  log: FileLogger,
) {
  const app = new Hono();

  const currentVersion = getServerVersion();

  // GET /v1/system-update/check — 抓远端 manifest 检查更新
  app.get("/v1/system-update/check", async (c: Context) => {
    const result = await checkForUpdates(
      cfg.updateEnabled,
      currentVersion,
      cfg.updateManifestUrl,
      cfg.updateStatePath,
      log,
    );
    return c.json({ ...result, ...manual });
  });

  // GET /v1/system-update/status — 只读本地持久状态
  app.get("/v1/system-update/status", (c: Context) => {
    const result = getUpdateStatus(
      cfg.updateEnabled,
      currentVersion,
      cfg.updateStatePath,
    );
    return c.json({ ...result, ...manual });
  });

  // 旧版页面仍可能提交安装请求。保留接口并明确返回升级方式。
  app.post("/v1/system-update", async (c: Context) => {
    let body: { version?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Request body must be valid JSON" }, 400);
    }

    if (!body || typeof body.version !== "string" || !body.version.trim()) {
      return c.json({ error: "Request body must include field 'version' as a non-empty string" }, 400);
    }

    return c.json({ ...manual, error: manual.message }, 409);
  });

  return app;
}
