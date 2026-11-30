import { fileURLToPath } from "node:url";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { FileLogger, TrackerClient, defaultPluginLogPath, loadEnvFile, resolveEnvValue } from "@agent-tracker/shared";
import { configureHooks } from "./install";
import { hookEvents, mapHook, type HookEvent } from "./map";

async function runHook(event: HookEvent, appDataRoot?: string): Promise<void> {
  try {
    const fileEnv = loadEnvFile();
    const env = (name: string, ...aliases: string[]) => resolveEnvValue(fileEnv, name, ...aliases);
    const logger = new FileLogger({
      filePath: env("RUNMARK_LOG_FILE", "logFile", "log_file") ?? defaultPluginLogPath(),
      enabled: env("RUNMARK_DEBUG", "debug") === "true",
      component: "antigravity-hook",
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > 2 * 1024 * 1024) return;
      chunks.push(buffer);
    }
    const events = mapHook(event, JSON.parse(Buffer.concat(chunks).toString("utf8")), {
      includeMessages: env("RUNMARK_INCLUDE_MESSAGES", "includeMessages") !== "false",
      includeToolOutput: env("RUNMARK_INCLUDE_TOOL_OUTPUT", "includeToolOutput") === "true",
      appDataRoot,
    });
    if (!events.length) return;
    const client = new TrackerClient(
      (env("RUNMARK_ENDPOINT", "endpoint") ?? "http://localhost:3456").replace(/\/+$/, ""),
      env("RUNMARK_API_KEY", "apiKey", "api_key") ?? "dev-key-change-me",
      logger,
      undefined,
      { flushThreshold: events.length + 1, requestTimeoutMs: 1_500 },
    );
    for (const entry of events) client.push(entry);
    await client.flush();
  } catch {
    // 观测型 hook 不得阻断 Antigravity。
  } finally {
    process.stdout.write("{}\n");
  }
}

const [, , command, event, appDataRoot] = process.argv;
if (command === "--hook") {
  if (hookEvents.includes(event as HookEvent) && (!appDataRoot || isAbsolute(appDataRoot))) {
    await runHook(event as HookEvent, appDataRoot);
  }
  else process.stdout.write("{}\n");
} else {
  try {
    const { values } = parseArgs({
      options: {
        help: { type: "boolean", short: "h" },
        uninstall: { type: "boolean" },
        "gemini-dir": { type: "string" },
        "app-data-dir": { type: "string" },
      },
    });
    if (values.help) {
      console.log("runmark-antigravity-plugin [--uninstall] [--gemini-dir <path> --app-data-dir <path>]");
    } else {
      const geminiDir = values["gemini-dir"];
      const appDataDir = values["app-data-dir"];
      if (Boolean(geminiDir) !== Boolean(appDataDir) || (geminiDir && !isAbsolute(geminiDir))) {
        throw new Error("--gemini-dir (absolute) and --app-data-dir must be specified together");
      }
      const scope = geminiDir && appDataDir ? {
        geminiDir: resolve(geminiDir),
        appDataRoot: resolve(geminiDir, appDataDir),
      } : undefined;
      configureHooks(fileURLToPath(import.meta.url), values.uninstall === true, scope);
      console.log(values.uninstall ? "Runmark Antigravity hook removed." : "Runmark Antigravity hook installed. Restart Antigravity.");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
