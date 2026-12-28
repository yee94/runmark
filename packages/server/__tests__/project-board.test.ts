import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { resetDatabase } from "../src/db";
import { getAgentRuntime, MATTER_WORKFLOW_AGENT_ID } from "../src/services/agents";
import { ProjectBoard, UNASSIGNED_PROJECT } from "../src/services/project-board";

describe("project boards", () => {
  let server: ReturnType<typeof createApp>;
  let board: ProjectBoard;
  let project: string;
  let other: string;
  const api = "/v1/project-boards";
  const token = "test-project-key";
  const now = new Date().toISOString();

  function admin(path: string, method = "GET", payload?: object) {
    return server.app.request(path, {
      method,
      headers: { "X-API-Key": token, "Content-Type": "application/json" },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
  }

  beforeEach(() => {
    resetDatabase(":memory:");
    server = createApp({
      ...loadConfig(), dbPath: ":memory:", apiKey: token, publicDashboard: false,
      cursorSyncEnabled: false, agentAutoRunEnabled: false, llmApiKey: "test",
    });
    const session = server.db.query("INSERT INTO sessions (id, agent, repo_url, parent_session_id, started_at) VALUES (?, 'opencode', ?, ?, ?)");
    session.run("main", "https://git.example/team/app.git", null, now);
    session.run("alias", "git@git.example:team/app", null, now);
    session.run("child", "https://git.example/another/app.git", "main", now);
    session.run("other", "https://git.example/another/app.git", null, now);
    session.run("local", null, null, now);
    const turn = server.db.query("INSERT INTO turns (id, session_id, model, provider, total_tokens, cost_usd, created_at) VALUES (?, ?, 'model', 'provider', ?, ?, ?)");
    for (const [id, tokens, time] of [["main", 10, now], ["alias", 20, now], ["child", 30, now], ["other", 100, now], ["local", 200, now],
      ["main", 3, "2026-01-02T03:00:00.000Z"]] as const) {
      turn.run(`${id}-${time}`, id, tokens, tokens / 100, time);
    }
    board = new ProjectBoard(server.db);
    project = board.sessionProject("main");
    other = board.sessionProject("other");
  });

  it("only exposes explicitly generated boards, groups transport aliases and child usage, and filters stale completed matters", async () => {
    expect(await (await server.app.request(api)).json()).toEqual([]);
    expect((await server.app.request(`${api}/${project}`)).status).toBe(404);
    expect((await server.app.request(`${api}/candidates`)).status).toBe(401);
    expect((await server.app.request(api, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project_id: project }) })).status).toBe(401);
    expect((await admin(api, "POST", { project_id: project })).status).toBe(201);
    expect((await admin(api, "POST", { project_id: other })).status).toBe(201);
    expect((await server.app.request(api)).status).toBe(200);
    expect((await server.app.request(`${api}/${project}/matters`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "无权限新建" }) })).status).toBe(401);
    expect(project).not.toBe(other);
    expect(board.sessionProject("alias")).toBe(project);
    expect(board.sessionProject("child")).toBe(project);
    const oldTime = "2026-01-05T03:00:00.000Z";
    const legacy = server.db.query("INSERT INTO matter_archives (id, no, type, status, title, markdown, updated_at) VALUES (?, ?, 'Feature', ?, ?, '', ?)");
    legacy.run("active-now", "M-1", "active", "active item", now);
    legacy.run("old-done", "M-2", "done", "expired done item", oldTime);
    legacy.run("stale-active", "M-3", "active", "stale old item", oldTime);
    legacy.run("mixed", "M-4", "active", "mixed item", now);
    const link = server.db.query("INSERT INTO matter_sessions VALUES (?, ?)");
    link.run("active-now", "main");
    link.run("old-done", "main");
    link.run("stale-active", "main");
    link.run("mixed", "main");
    link.run("mixed", "other");
    board.syncLegacyMatters();
    const data = await (await admin(`${api}/${project}`)).json();
    // 只有当前进行中的事项可见；过期的历史项归为已完成且在今日时间窗口下被隐藏
    expect(data.cards.map((card: any) => [card.title, card.stage])).toEqual([["active item", "doing"]]);
    expect(data.hidden_done_count).toBe(2);
    expect(data.cumulative.done_matters).toBe(2);
    expect(data.stats.tokens).toBe(60);
    expect(data.stats.usd).toBeCloseTo(0.6);
    expect(data.stats.trend.reduce((total: number, bucket: any) => total + bucket.tokens, 0)).toBe(60);
    expect(data.cumulative.tokens).toBe(63);
    expect(data.heatmap).toHaveLength(42);
    expect(data.live.active_sessions).toBeGreaterThanOrEqual(1);
    expect(data.models[0].model).toBe("model");
    const allData = await (await admin(`${api}/${project}?range=all`)).json();
    expect(allData.stats.tokens).toBe(63);
    expect(allData.cards.map((card: any) => [card.title, card.stage])).toEqual([
      ["active item", "doing"],
      ["expired done item", "done"],
      ["stale old item", "done"],
    ]);
    expect((await (await admin(`${api}/${other}`)).json()).stats.tokens).toBe(100);
    expect((await admin(`${api}/${other}`, "PATCH", { enabled: false })).status).toBe(200);
    expect((await server.app.request(`${api}/${other}`)).status).toBe(404);
    expect((await (await server.app.request(api)).json()).map((item: any) => item.id)).toEqual([project]);
    const adminList = await (await admin(`${api}/admin`)).json();
    expect(adminList.find((item: any) => item.project_id === other)?.enabled).toBe(false);
    expect((await admin(`${api}/${other}`, "PATCH", { enabled: true })).status).toBe(200);
    expect((await server.app.request(`${api}/${other}`)).status).toBe(200);
    expect((await admin(`${api}/${other}`, "DELETE")).status).toBe(200);
    expect((await server.app.request(`${api}/${other}`)).status).toBe(404);
  });

  it("ranks the top eight models after merging project usage across providers", async () => {
    expect((await admin(api, "POST", { project_id: project })).status).toBe(201);
    const insert = server.db.query("INSERT INTO turns (id, session_id, model, provider, total_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (let index = 0; index < 8; index++) {
      insert.run(`rank-${index}`, "main", `model-${index}`, "gateway", 100, 0, now);
    }
    insert.run("codex-source", "child", "codex/gpt-6.2-sol", "codex", 70, 0.25, now);
    insert.run("gateway-source", "alias", "gpt-6-2-sol", "gateway", 60, 0.5, now);
    insert.run("other-source", "other", "gpt-6.2-sol", "gateway", 400, 1, now);
    const { models } = await (await server.app.request(`${api}/${project}?range=all`)).json();
    expect(models).toHaveLength(8);
    expect(models[0]).toMatchObject({ model: "gpt-6.2-sol", tokens: 130, usd: 0.75, turns: 2 });
    expect(models.filter(({ model }: { model: string }) => model.includes("sol"))).toHaveLength(1);
  });

  it("keeps changes auditable and shares only named fields; stale writes, expiry and revocation are enforced", async () => {
    expect((await admin(api, "POST", { project_id: project })).status).toBe(201);
    const root = `${api}/${project}`;
    const { id } = await (await admin(`${root}/matters`, "POST", { title: "私密事项" })).json();
    const path = `${root}/matters/${id}`;
    const update = { revision: 0, stage: "blocked", reason: "私密阻塞原因" };
    expect((await admin(path, "PATCH", update)).status).toBe(200);
    expect((await admin(path, "PATCH", update)).status).toBe(409);
    expect((await admin(`${api}/${other}/matters/${id}/history`)).status).toBe(404);
    const history = await (await admin(`${path}/history`)).json();
    expect(history[0].reason).toBe("私密阻塞原因");
    expect((await admin(`${api}/${UNASSIGNED_PROJECT}/shares`, "POST", { hours: 24 })).status).toBe(400);
    const share = await (await admin(`${root}/shares`, "POST", { hours: 24 })).json();
    const credential = new URL(share.path, "https://example.test").hash.split("=")[1];
    const shared = (secret = credential) => server.app.request("/v1/public/project-board", { headers: { Authorization: `Bearer ${secret}` } });
    const anonymous = await shared();
    expect(anonymous.headers.get("Cache-Control")).toBe("no-store");
    const payload = await anonymous.json();
    expect(payload.stats.tokens).toBe(60);
    expect(payload.cards[0]).toMatchObject({ title: "私密事项", stage: "blocked" });
    expect(JSON.stringify(payload)).not.toMatch(/私密阻塞原因|git\.example|matter-/);
    const direct = await (await server.app.request(root)).json();
    expect(direct.can_edit).toBe(false);
    expect(Object.keys(direct.cards[0]).sort()).toEqual(["changed_at", "id", "stage", "title"]);
    expect(JSON.stringify(direct)).not.toMatch(/私密阻塞原因|matter-/);
    const authenticated = await (await admin(root)).json();
    expect(authenticated.can_edit).toBe(false);
    expect(authenticated.cards).toEqual(direct.cards);
    expect(authenticated.recent_events).toEqual(direct.recent_events);
    expect((await shared(`${credential.slice(0, -1)}!`)).status).toBe(404);
    expect((await admin(path, "PATCH", { revision: 1, stage: "review", public_title: "公开事项", reason: "更新" })).status).toBe(200);
    expect((await (await shared()).json()).cards[0]).toMatchObject({ id: payload.cards[0].id, title: "公开事项", stage: "review" });
    server.db.query("UPDATE project_board_shares SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(share.id);
    expect((await shared()).status).toBe(404);
    expect((await admin(`${root}/shares/${share.id}`, "DELETE")).status).toBe(200);
    expect((await shared()).status).toBe(404);
  });

  it("still requires project management login for write operations when the general dashboard is public", async () => {
    expect((await admin(api, "POST", { project_id: project })).status).toBe(201);
    const { app } = createApp({ ...server.config, publicDashboard: true });
    const anonBoard = await app.request(`${api}/${project}`);
    expect(anonBoard.status).toBe(200);
    expect((await anonBoard.json()).can_edit).toBe(false);
    for (const path of [`${api}/admin`, `${api}/candidates`]) {
      expect((await app.request(path)).status).toBe(401);
    }
    for (const [method, path, body] of [
      ["POST", api, { project_id: other }],
      ["PATCH", `${api}/${project}`, { enabled: false }],
      ["DELETE", `${api}/${project}`, undefined],
    ] as const) {
      expect((await app.request(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).status).toBe(401);
    }
    expect((await app.request(`${api}/${project}/shares`)).status).toBe(401);
    const login = await app.request("/auth/login?scope=project-board", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: token }),
    });
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
    const authedBoard = await app.request(`${api}/${project}`, { headers: { Cookie: cookie } });
    expect(authedBoard.status).toBe(200);
    expect((await authedBoard.json()).can_edit).toBe(false);
    expect((await app.request(`${api}/${project}/shares`, { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await app.request(`${api}/admin`, { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it("creates and advances from real evidence, gates acceptance, resumes from checkpoints, and honors a manual lock", async () => {
    expect((await admin(api, "POST", { project_id: project })).status).toBe(201);
    const insert = server.db.query("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, 'main', ?, ?, ?)");
    const runtime = getAgentRuntime(server.db, server.config);
    let proposals: object[] = [];
    const mock = spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      const enoughForReasoning = request.max_tokens > 3000;
      return Response.json({
        choices: [{
          finish_reason: enoughForReasoning ? "stop" : "length",
          message: { content: enoughForReasoning ? JSON.stringify({ changes: proposals }) : "", reasoning: "推理消耗了输出额度" },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    });
    const run = () => runtime.runAgent(MATTER_WORKFLOW_AGENT_ID, { session_ids: ["main"] });
    const propose = (matter_id: string | null, stage: string, message_id: string, quote: string) => {
      proposals = [{ matter_id, title: "修复结账", stage, message_id, quote, reason: "依据新对话更新" }];
    };
    const date = (offset: number) => new Date(Date.parse(now) + offset).toISOString();
    try {
      insert.run("request", "user", "请修复结账失败", date(1));
      propose(null, "doing", "request", "请修复结账失败");
      expect((await run()).status).toBe("success");
      const [card] = board.cards(project);
      expect(card.stage).toBe("doing");
      await run();
      expect(mock).toHaveBeenCalledTimes(1);
      // 助手声称失败/未通过的上下文不能自动推进为完成
      insert.run("failed-delivery", "assistant", "测试失败，未通过，先继续修", date(2));
      propose(card.matter_id, "done", "failed-delivery", "继续修");
      await run();
      expect(board.state(card.matter_id)?.stage).toBe("doing");
      // 助手提交修复进入待验收
      insert.run("review", "assistant", "已提交修复，请验收", date(3));
      propose(card.matter_id, "review", "review", "已提交修复，请验收");
      await run();
      expect(board.state(card.matter_id)?.stage).toBe("review");
      // 助手明确部署上线并通过测试时，允许直接推进为已完成
      insert.run("deployed", "assistant", "结账修复已部署上线，全部测试通过", date(4));
      propose(card.matter_id, "done", "deployed", "已部署上线，全部测试通过");
      await run();
      expect(board.state(card.matter_id)?.stage).toBe("done");
      expect(board.history(card.matter_id)[0]).toMatchObject({ message_id: "deployed", quote: "已部署上线，全部测试通过" });
      board.change(card.matter_id, 2, { locked: 1 }, "manual:test", "暂停自动更新");
      insert.run("reopen", "user", "结账失败又出现，请重开", date(5));
      propose(card.matter_id, "doing", "reopen", "结账失败又出现，请重开");
      await run();
      expect(board.state(card.matter_id)?.stage).toBe("done");
      expect(board.cards(other)).toHaveLength(0);
    } finally {
      mock.mockRestore();
    }
  });

  it("keeps reads free of writes and advances expired windows in the background without unread sessions", async () => {
    expect((await admin(api, "POST", { project_id: project })).status).toBe(201);
    expect((await admin(api, "POST", { project_id: other })).status).toBe(201);
    expect((await admin(`${api}/${other}`, "PATCH", { enabled: false })).status).toBe(200);
    const { path } = await (await admin(`${api}/${project}/shares`, "POST", { hours: 24 })).json();
    const bearer = new URLSearchParams(path.split("#")[1]).get("share");
    const { id: reviewId } = board.create(project, "超时待验收项", "manual:test", "创建", "review");
    const { id: doingId } = board.create(project, "超时进行中项", "manual:test", "创建", "doing");
    const { id: lockedId } = board.create(project, "锁定待验收项", "manual:test", "创建", "review");
    const { id: stoppedId } = board.create(other, "已停止看板的待验收项", "manual:test", "创建", "review");
    board.change(lockedId, 0, { locked: 1 }, "manual:test", "锁定");

    const nowMs = Date.now();
    const fortyMinAgo = new Date(nowMs - 40 * 60_000).toISOString();
    const twoHoursAgo = new Date(nowMs - 120 * 60_000).toISOString();
    server.db.query("UPDATE matter_workflow SET changed_at = ? WHERE matter_id = ?").run(fortyMinAgo, reviewId);
    server.db.query("UPDATE matter_workflow SET changed_at = ? WHERE matter_id = ?").run(twoHoursAgo, doingId);
    server.db.query("UPDATE matter_workflow SET changed_at = ? WHERE matter_id = ?").run(fortyMinAgo, lockedId);
    server.db.query("UPDATE matter_workflow SET changed_at = ? WHERE matter_id = ?").run(fortyMinAgo, stoppedId);
    server.db.query("INSERT INTO matter_archives (id, no, type, title, markdown, updated_at) VALUES ('legacy', 'M-1', 'Feature', '历史事项', '', ?)").run(now);

    expect((await server.app.request(`${api}/${project}`)).status).toBe(200);
    expect((await server.app.request("/v1/public/project-board", { headers: { Authorization: `Bearer ${bearer}` } })).status).toBe(200);
    expect((await admin(`${api}/admin`)).status).toBe(200);
    expect(board.state("legacy")).toBeNull();
    expect(board.state(reviewId)?.stage).toBe("review");
    expect(board.state(doingId)?.stage).toBe("doing");
    expect(board.history(reviewId)).toHaveLength(1);
    expect(board.pendingSessions()).toEqual([]);

    const background = createApp({ ...server.config, agentAutoRunEnabled: true });
    background.resumeMatterWorkflow();
    background.resumeMatterWorkflow();
    expect(board.state(reviewId)?.stage).toBe("done");
    expect(board.state(doingId)?.stage).toBe("review");
    expect(board.state(lockedId)?.stage).toBe("review");
    expect(board.state(stoppedId)?.stage).toBe("review");
    expect(board.history(reviewId)).toHaveLength(2);
    expect(board.history(reviewId)[0].actor).toBe("agent-matter-workflow:window");
  });
});
