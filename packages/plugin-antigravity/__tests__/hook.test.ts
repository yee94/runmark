import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../../server/src/db/schema";
import { createIngestRoute } from "../../server/src/routes/ingest";

const pkg = join(import.meta.dir, "..");
const node = Bun.which("node") ?? process.execPath;
const id = "01234567-89ab-4def-a123-456789abcdef";
const sessionId = `antigravity:${id}`;
const now = "2026-11-25T00:00:00.123456Z";
const fixture = (step_index: number, props: object) => ({ step_index, created_at: now, status: "DONE", ...props });
let temp: string;
let bundle: string;

beforeAll(async () => {
  temp = mkdtempSync(join(tmpdir(), "runmark-antigravity-"));
  const built = await Bun.build({
    entrypoints: [join(pkg, "src/index.ts")],
    target: "node",
    naming: "hook.mjs",
    outdir: temp,
  });
  expect(built.success).toBe(true);
  bundle = join(temp, "hook.mjs");
});

afterAll(() => rmSync(temp, { recursive: true, force: true }));

const runnerEnv = (home: string) => ({ HOME: home, PATH: process.env.PATH });
const run = (cmd: string[], env: Record<string, string | undefined>, input?: unknown) => {
  const proc = Bun.spawn(cmd, {
    env, stdout: "pipe", stderr: "pipe",
    stdin: input === undefined ? "ignore" : new Blob([typeof input === "string" ? input : JSON.stringify(input)]),
  });
  return Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
};

function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

test("安装与卸载只管理 runmark 组，保留其它 Hook、禁用状态和 symlink", async () => {
  const home = join(temp, "install 'test'");
  const config = join(home, ".gemini/config/hooks.json");
  const target = join(home, "symlink target.json");
  const custom = { Stop: [{ command: "custom" }] };
  write(target, JSON.stringify({ custom, runmark: { enabled: false } }));
  mkdirSync(dirname(config), { recursive: true });
  symlinkSync(target, config);

  for (let i = 0; i < 2; i++) {
    expect((await run([node, bundle], runnerEnv(home)))[0]).toBe(0);
    const groups = JSON.parse(readFileSync(target, "utf8"));
    expect(groups.custom).toEqual(custom);
    expect(groups.runmark.enabled).toBe(false);
    const [status, out] = await run(["/bin/sh", "-c", groups.runmark.Stop[0].command], runnerEnv(home), "{malformed");
    expect([status, out]).toEqual([0, "{}\n"]);
  }
  expect((await run([node, bundle, "--uninstall"], runnerEnv(home)))[0]).toBe(0);
  expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ custom });
  write(target, "{invalid");
  expect((await run([node, bundle], runnerEnv(home)))[0]).toBe(1);
  expect(readFileSync(config, "utf8")).toBe("{invalid");
});

function startRunmark() {
  const db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  const app = createIngestRoute(db);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => req.headers.get("X-API-Key") === "test-key" ? app.fetch(req) : Response.json({}, { status: 401 }),
  });
  return { db, server, endpoint: String(server.url) };
}

test("Hook → HTTP ingest → SQLite：消息、工具、Token、停止状态与重放去重", async () => {
  const home = join(temp, "hooks-home");
  const { db, server, endpoint } = startRunmark();
  const path = join(home, ".gemini/antigravity-cli/brain", id, ".system_generated/logs/transcript_full.jsonl");
  const rows = [
    fixture(0, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n你好\n</USER_REQUEST>\n<ADDITIONAL_METADATA>私有</ADDITIONAL_METADATA>" }),
    fixture(1, { source: "MODEL", type: "PLANNER_RESPONSE", model: "gemini-3.1-pro", input_tokens: 100, cache_read_tokens: 70, output_tokens: 10, thinking: "不上传" }),
    fixture(2, { source: "MODEL", type: "GENERIC", content: "tool result" }),
    fixture(3, { source: "MODEL", type: "PLANNER_RESPONSE", model: "gemini-3.1-pro", content: "你好！" }),
    fixture(5, { source: "USER_EXPLICIT", type: "USER_INPUT", content: "你好" }),
  ];
  write(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n{\"incomplete\":");
  write(join(home, ".config/runmark/env"), `endpoint=${endpoint}\napiKey=test-key\n`);
  const common = { conversationId: id, modelName: "gemini-3.1-pro", transcriptPath: path, workspacePaths: ["/work"] };
  const hook = async (event: string, extra: object, env = {}) => {
    const [status, stdout, stderr] = await run([node, bundle, "--hook", event], { ...runnerEnv(home), ...env }, { ...common, ...extra });
    expect([status, stdout, stderr]).toEqual([0, "{}\n", ""]);
  };
  try {
    await hook("PreInvocation", { invocationNum: 0, initialNumSteps: 1, lastUserInput: "你好" });
    await hook("PreInvocation", { invocationNum: 0, initialNumSteps: 4, lastUserInput: "旧提示词" });
    await hook("PostToolUse", { stepIdx: 2, toolCall: { id: "call-1", name: "read_file", args: { path: "data" } } }, { RUNMARK_INCLUDE_TOOL_OUTPUT: "true" });
    await hook("PostToolUse", { stepIdx: 4, toolCall: { name: "run_command", args: { command: "private" } }, error: "hidden" });
    await hook("Stop", { fullyIdle: false });
    expect(db.query("SELECT ended_at FROM sessions WHERE id = ?").get(sessionId)).toEqual({ ended_at: null });
    for (let i = 0; i < 2; i++) await hook("Stop", { fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
    expect(db.query("SELECT role, content FROM messages WHERE session_id = ? ORDER BY role").all(sessionId))
      .toEqual([{ role: "assistant", content: "你好！" }, { role: "user", content: "你好" }, { role: "user", content: "你好" }]);
    expect(db.query("SELECT input_tokens, cache_read_tokens, output_tokens, total_tokens FROM turns WHERE session_id = ?").all(sessionId))
      .toEqual([{ input_tokens: 100, cache_read_tokens: 70, output_tokens: 10, total_tokens: 180 }]);
    expect(db.query("SELECT call_id, error, output_text FROM tool_calls WHERE session_id = ? ORDER BY call_id").all(sessionId))
      .toEqual([{ call_id: "step:2", error: null, output_text: "tool result" }, { call_id: "step:4", error: "tool failed", output_text: null }]);
    expect(db.query("SELECT agent, request_count, total_tokens, ended_at FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ agent: "antigravity", request_count: 1, total_tokens: 180, ended_at: expect.any(String) });
  } finally {
    server.stop(true);
    db.close();
  }
});

test("不泄露关闭的正文；Runmark 不可达时放行", async () => {
  const home = join(temp, "privacy-home");
  const { db, server, endpoint } = startRunmark();
  const path = join(home, ".gemini/antigravity-ide/brain", id, ".system_generated/logs/transcript.jsonl");
  write(path, JSON.stringify(fixture(0, { source: "MODEL", type: "PLANNER_RESPONSE", content: "private", model: "gemini-test", input_tokens: 1, output_tokens: 2 })));
  const env = { ...runnerEnv(home), RUNMARK_ENDPOINT: endpoint, RUNMARK_API_KEY: "test-key", RUNMARK_INCLUDE_MESSAGES: "false" };
  const hook = () => run([node, bundle, "--hook", "Stop"], env, { conversationId: id, transcriptPath: path, lastUserInput: "private", fullyIdle: true });
  try {
    expect(await hook()).toEqual([0, "{}\n", ""]);
    expect(db.query("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 0 });
    expect(db.query("SELECT total_tokens FROM turns").get()).toEqual({ total_tokens: 3 });
  } finally {
    server.stop(true);
    db.close();
  }
  expect(await hook()).toEqual([0, "{}\n", ""]);
});

test("ACP 自定义 Gemini 目录独立安装，并读取对应 app-data-dir 的 transcript", async () => {
  const home = join(temp, "acp-home");
  const gemini = join(home, ".t3", "isolated scope");
  const flags = ["--gemini-dir", gemini, "--app-data-dir", "antigravity-acp"];
  const config = join(gemini, "config/hooks.json");
  const globalConfig = join(home, ".gemini/config/hooks.json");
  const unrelated = { custom: { Stop: [{ command: "custom" }] } };
  write(globalConfig, JSON.stringify(unrelated));
  const { db, server, endpoint } = startRunmark();
  const env = { ...runnerEnv(home), RUNMARK_ENDPOINT: endpoint, RUNMARK_API_KEY: "test-key" };
  try {
    expect((await run([node, bundle, ...flags], env))[0]).toBe(0);
    const hook = JSON.parse(readFileSync(config, "utf8")).runmark.Stop[0].command;
    expect(JSON.parse(readFileSync(globalConfig, "utf8"))).toEqual(unrelated);
    const path = join(gemini, "antigravity-acp/brain", id, ".system_generated/logs/transcript_full.jsonl");
    const outside = join(home, "unrelated/brain", id, ".system_generated/logs/transcript_full.jsonl");
    const reply = (content: string) => JSON.stringify(fixture(1, { source: "MODEL", type: "PLANNER_RESPONSE", model: "gemini-3.1-pro", content, input_tokens: 10, output_tokens: 2 }));
    write(outside, reply("must not read"));
    expect(await run(["/bin/sh", "-c", hook], env, { conversationId: id, transcriptPath: outside, fullyIdle: true })).toEqual([0, "{}\n", ""]);
    expect(db.query("SELECT content FROM messages").all()).toEqual([]);
    write(path, reply("ACP reply"));
    expect(await run(["/bin/sh", "-c", hook], env, { conversationId: id, transcriptPath: path, fullyIdle: true })).toEqual([0, "{}\n", ""]);
    expect(db.query("SELECT content FROM messages").all()).toEqual([{ content: "ACP reply" }]);
    expect(db.query("SELECT total_tokens FROM turns").all()).toEqual([{ total_tokens: 12 }]);
    expect((await run([node, bundle, "--uninstall", ...flags], env))[0]).toBe(0);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({});
    expect(JSON.parse(readFileSync(globalConfig, "utf8"))).toEqual(unrelated);
  } finally {
    server.stop(true);
    db.close();
  }
});

test.skipIf(process.env.RUNMARK_TEST_AGY !== "1")("真实 agy CLI 以模拟 Gemini 和临时 HOME 触发 Runmark Hook", async () => {
  const agy = Bun.which("agy");
  if (!agy) throw new Error("RUNMARK_TEST_AGY=1 requires agy in PATH");
  const home = join(temp, "agy-home");
  const work = join(home, "work");
  const sample = join(work, "sample.txt");
  write(sample, "Runmark synthetic file\n");
  const { db, server, endpoint } = startRunmark();
  const model = "gemini-3.1-pro";
  const modelCalls: string[] = [];
  let generations = 0;
  const gemini = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      modelCalls.push(path);
      if (path.endsWith("/models")) return Response.json({ models: [{ name: `models/${model}`, supportedGenerationMethods: ["generateContent"] }] });
      if (path.endsWith(":countTokens")) return Response.json({ totalTokens: 123 });
      const first = generations++ === 0;
      let part: object = { text: "Runmark synthetic reply" };
      if (first) {
        const body = await req.json() as {
          tools?: { functionDeclarations?: { name: string; parameters?: { properties?: Record<string, unknown> } }[] }[];
        };
        const read = body.tools?.flatMap((tool) => tool.functionDeclarations ?? []).find((fn) => fn.name === "read_file");
        const pathKey = Object.keys(read?.parameters?.properties ?? {}).find((key) => /^(absolute)?path$/i.test(key)) ?? "Path";
        part = { functionCall: { name: "read_file", args: { [pathKey]: sample } } };
      }
      const chunk = {
        candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 123, cachedContentTokenCount: 20, candidatesTokenCount: 7, totalTokenCount: 130 },
      };
      return path.endsWith(":streamGenerateContent")
        ? new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json(chunk);
    },
  });
  const env = { ...runnerEnv(home), RUNMARK_ENDPOINT: endpoint, RUNMARK_API_KEY: "test-key", GEMINI_API_KEY: "fake",
    RUNMARK_INCLUDE_TOOL_OUTPUT: "true", GOOGLE_GEMINI_BASE_URL: String(gemini.url).replace(/\/$/, "") };
  try {
    expect((await run([node, bundle], env))[0]).toBe(0);
    write(join(home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ modelProvider: "gemini", trustedWorkspaces: [work] }));
    const proc = Bun.spawn([agy, "-p", "Runmark synthetic prompt", "--model", model, "--output-format", "json", "--print-timeout", "12s"], {
      env, cwd: work, stdout: "pipe", stderr: "pipe", timeout: 20_000,
    });
    const [status, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
    if (status !== 0) throw new Error(JSON.stringify({ status, stdout, stderr, modelCalls }));
    expect(JSON.parse(stdout).response).toContain("Runmark synthetic reply");
    expect(db.query("SELECT agent, request_count, total_tokens, ended_at FROM sessions").get())
      .toEqual({ agent: "antigravity", request_count: 2, total_tokens: 260, ended_at: expect.any(String) });
    expect(db.query("SELECT input_tokens, cache_read_tokens, output_tokens FROM turns").all())
      .toEqual(Array.from({ length: 2 }, () => ({ input_tokens: 103, cache_read_tokens: 20, output_tokens: 7 })));
    expect(db.query("SELECT tool_name, error, output_text FROM tool_calls").all())
      .toEqual([{ tool_name: "read_file", error: null, output_text: expect.stringContaining("Runmark synthetic file") }]);
    expect(db.query("SELECT role, content FROM messages ORDER BY role").all())
      .toEqual([{ role: "assistant", content: "Runmark synthetic reply" }, { role: "user", content: "Runmark synthetic prompt" }]);
  } finally {
    gemini.stop(true);
    server.stop(true);
    db.close();
  }
}, 25_000);

test.skipIf(process.env.RUNMARK_TEST_AGY !== "1")("真实 agy ACP 从隔离配置目录加载 Hook 并上报", async () => {
  const agy = Bun.which("agy");
  if (!agy) throw new Error("RUNMARK_TEST_AGY=1 requires agy in PATH");
  const home = join(temp, "real-acp-home");
  const geminiDir = join(home, "provider-profile");
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  write(join(geminiDir, "antigravity-acp/settings.json"), JSON.stringify({ modelProvider: "gemini", trustedWorkspaces: [work] }));
  const gemini = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ models: [] });
      const chunk = {
        candidates: [{ content: { role: "model", parts: [{ text: "Runmark ACP synthetic reply" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 },
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const { db, server, endpoint } = startRunmark();
  const flags = ["--gemini-dir", geminiDir, "--app-data-dir", "antigravity-acp"];
  const env = { ...runnerEnv(home), RUNMARK_ENDPOINT: endpoint, RUNMARK_API_KEY: "test-key", GEMINI_API_KEY: "fake",
    GOOGLE_GEMINI_BASE_URL: String(gemini.url).replace(/\/$/, "") };
  try {
    expect((await run([node, bundle, ...flags], env))[0]).toBe(0);
    const proc = Bun.spawn([agy, "acp", ...flags, "--disable-telemetry"], {
      cwd: work, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 12_000,
    });
    const send = (id: number, method: string, params: object) => {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      proc.stdin.flush();
    };
    try {
      send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
      let pending = "";
      for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
        pending += chunk;
        let split: number;
        while ((split = pending.indexOf("\n")) >= 0) {
          const msg = JSON.parse(pending.slice(0, split));
          pending = pending.slice(split + 1);
          if (msg.id && msg.error) throw new Error(JSON.stringify(msg.error));
          if (msg.id === 1) send(2, "session/new", { cwd: work, mcpServers: [] });
          if (msg.id === 2) send(3, "session/prompt", {
            sessionId: msg.result.sessionId,
            prompt: [{ type: "text", text: "Runmark ACP synthetic prompt" }],
          });
          if (msg.id === 3) proc.stdin.end();
        }
      }
      expect(await proc.exited).toBe(0);
    } finally {
      proc.kill();
    }
    expect(db.query("SELECT agent, request_count, total_tokens FROM sessions").all())
      .toEqual([{ agent: "antigravity", request_count: 1, total_tokens: 15 }]);
    expect(db.query("SELECT role, content FROM messages ORDER BY role").all())
      .toEqual([{ role: "assistant", content: "Runmark ACP synthetic reply" }, { role: "user", content: "Runmark ACP synthetic prompt" }]);
  } finally {
    gemini.stop(true);
    server.stop(true);
    db.close();
  }
}, 16_000);
