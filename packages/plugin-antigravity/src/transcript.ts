import { closeSync, fstatSync, openSync, readSync, realpathSync, constants } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function uint(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function userText(value: unknown): string | undefined {
  const content = text(value);
  if (!content) return;
  if (content.startsWith("<USER_REQUEST>")) {
    return text(content.match(/^<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/)?.[1]);
  }
  return content;
}

export function readTranscript(path: unknown, id: string, appDataRoot?: string): Map<number, Record<string, unknown>> {
  const result = new Map<number, Record<string, unknown>>();
  if (typeof path !== "string" || !isAbsolute(path) || !/^transcript(?:_full)?\.jsonl$/.test(basename(path))) return result;
  const normalized = resolve(path);
  const roots = appDataRoot ? [appDataRoot] : ["antigravity-cli", "antigravity", "antigravity-ide"]
    .map((name) => join(homedir(), ".gemini", name));
  const root = roots.find((entry) => join(entry, "brain", id, ".system_generated", "logs") === dirname(normalized));
  if (!root) return result;
  const location = dirname(normalized);

  try {
    // 只读取同一会话的日志，避免跟随会话目录或日志文件的外部链接。
    if (realpathSync(location) !== join(realpathSync(root), relative(root, location))) return result;
    const fd = openSync(normalized, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return result;
      const buffer = Buffer.alloc(Math.min(stat.size, 2 * 1024 * 1024));
      const start = stat.size - buffer.length;
      const bytes = readSync(fd, buffer, 0, buffer.length, start);
      const lines = buffer.toString("utf8", 0, bytes).split("\n");
      if (start) lines.shift();
      for (const line of lines.slice(-129)) {
        try {
          const row = object(JSON.parse(line));
          const step = uint(row?.step_index);
          if (row && step !== undefined) result.set(step, row);
        } catch {
          // 日志可能正在追加，忽略无法解析的行。
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // 首次调用时日志可能尚未创建。
  }
  return result;
}
