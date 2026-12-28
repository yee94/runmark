import { createApp } from "./app";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resetDatabase } from "./db";
import { loadConfig } from "./config";
import { getLogger } from "./logger";
import { fxCachePathForDb, startFxRefresh } from "./services/fx";
import { warmUsageCache } from "./services/usage-cache";

const config = loadConfig();
const replicaPath = config.bridge?.role === "replica" ? join(config.bridge.directory, "replica", "main.db") : undefined;
if (replicaPath && config.bridge) {
  config.bridge.startup = !existsSync(replicaPath);
  config.dbPath = config.bridge.startup ? ":memory:" : replicaPath;
  config.agentAutoRunEnabled = false;
  config.cursorSyncEnabled = false;
  config.updateEnabled = false;
  config.publicDashboard = false;
  config.payloadSharding = undefined;
  config.publicStats = undefined;
}
let current = createApp(config, () => {
  const next = { ...config, dbPath: replicaPath!, bridge: { ...config.bridge!, startup: false } };
  resetDatabase(next.dbPath);
  current = createApp(next);
  current.bridge?.start();
  void warmUsageCache(current.db).catch((err) => getLogger().error("同步副本预热失败", { error: String(err) }));
});
const { db, resumeMatterWorkflow } = current;
current.bridge?.start();
startFxRefresh(fxCachePathForDb(config.dbPath));
if (config.agentAutoRunEnabled) {
  resumeMatterWorkflow();
  setInterval(resumeMatterWorkflow, 5 * 60_000).unref();
}
const logger = getLogger();

logger.info("server starting", {
  port: config.port,
  dbPath: config.dbPath,
  publicDir: config.publicDir,
  publicDashboard: config.publicDashboard,
  logFile: config.logFile,
  apiKeyConfigured: config.apiKey !== "dev-key-change-me",
});

const server = Bun.serve({
  hostname: config.listenHost,
  fetch: (request) => current.app.fetch(request),
  idleTimeout: 255,
  port: config.port,
});
server.ref();
void warmUsageCache(db).catch((err) => logger.error("统计预热失败，继续查询明细", { error: String(err) }));

logger.info("server listening", { url: server.url.toString() });
console.log(`Runmark listening on ${server.url}`);
