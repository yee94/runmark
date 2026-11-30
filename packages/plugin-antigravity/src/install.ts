import { readFileSync, realpathSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function atomicWrite(path: string, write: (temp: string) => void): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    write(temp);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** 只管理共享 hooks.json 中的 runmark 组。 */
export function configureHooks(
  bundle: string,
  uninstall: boolean,
  scope?: { geminiDir: string; appDataRoot: string },
): void {
  if (process.platform === "win32") throw new Error("Runmark Antigravity installer supports macOS and Linux");
  const geminiDir = scope?.geminiDir ?? join(homedir(), ".gemini");
  const runtime = scope
    ? join(geminiDir, "config", "runmark", "hook.mjs")
    : join(homedir(), ".config", "runmark", "antigravity", "hook.mjs");
  let configPath = join(geminiDir, "config", "hooks.json");
  let mode = 0o600;
  let groups: Record<string, unknown> = {};
  let exists = true;
  try {
    lstatSync(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    exists = false;
  }
  if (exists) {
    const realPath = realpathSync(configPath);
    const parsed = JSON.parse(readFileSync(realPath, "utf8").replace(/^\uFEFF/, ""));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid hooks.json object");
    groups = parsed;
    mode = statSync(realPath).mode & 0o777;
    configPath = realPath;
  }

  if (uninstall) {
    if (Object.hasOwn(groups, "runmark")) {
      delete groups.runmark;
      atomicWrite(configPath, (temp) => writeFileSync(temp, `${JSON.stringify(groups, null, 2)}\n`, { mode }));
    }
    rmSync(runtime, { force: true });
    return;
  }

  atomicWrite(runtime, (temp) => copyFileSync(bundle, temp));
  const handler = (event: string) => ({
    type: "command",
    command: `${quote(process.execPath)} ${quote(runtime)} --hook ${event}${scope ? ` ${quote(scope.appDataRoot)}` : ""}`,
    timeout: 4,
  });
  const previous = groups.runmark as { enabled?: boolean } | undefined;
  groups.runmark = {
    enabled: previous?.enabled !== false,
    SessionStart: [handler("SessionStart")],
    PreInvocation: [handler("PreInvocation")],
    PostToolUse: [{ matcher: "*", hooks: [handler("PostToolUse")] }],
    Stop: [handler("Stop")],
  };
  atomicWrite(configPath, (temp) => writeFileSync(temp, `${JSON.stringify(groups, null, 2)}\n`, { mode }));
}
