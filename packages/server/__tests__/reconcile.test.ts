import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "../src/db/schema";
import {
  backfillProgress,
  buildReconcileReport,
  failureBuckets,
  integrityIssues,
  matterCoverage,
  pricingGaps,
  isRouteAlias,
  summaryCoverage,
} from "../src/services/reconcile";

function makeDb(): Database {
  const db = new Database(":memory:");
  // 对账只读聚合，避免为每个 fixture 补齐 agents/providers 外键链
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(SCHEMA_SQL);
  return db;
}

function seedSession(db: Database, id: string, opts: { tokens?: number; parent?: string | null } = {}) {
  db.query(
    "INSERT INTO sessions (id, agent, parent_session_id, started_at, request_count, total_input_tokens, total_output_tokens, total_tokens, total_cost_usd) VALUES ($id, 'opencode', $parent, '2026-06-01T00:00:00.000Z', 1, 10, 10, $tokens, 0.1)",
  ).run({ $id: id, $parent: opts.parent ?? null, $tokens: opts.tokens ?? 100 });
}

function seedSummary(db: Database, sessionId: string) {
  db.query("INSERT INTO session_summaries (id, session_id, markdown, created_at) VALUES ($id, $sid, 'md', '2026-06-02T00:00:00.000Z')")
    .run({ $id: "sum-" + sessionId, $sid: sessionId });
}

function seedMatter(db: Database, sessionId: string, matterId = "m-1") {
  const exists = db.query("SELECT 1 AS ok FROM matter_archives WHERE id = $id").get({ $id: matterId });
  if (!exists) {
    db.query("INSERT INTO matter_archives (id, no, type, status, title, markdown, updated_at) VALUES ($id, 'M1', 'feature', 'done', 't', 'md', '2026-06-02T00:00:00.000Z')")
      .run({ $id: matterId });
  }
  db.query("INSERT OR IGNORE INTO matter_sessions (matter_id, session_id) VALUES ($mid, $sid)").run({ $mid: matterId, $sid: sessionId });
}

function seedJob(db: Database, opts: { kind: "summary" | "matter"; status: string; error?: string | null; finishedAgoMs?: number; sessionId?: string }) {
  const finishedAt = new Date(Date.now() - (opts.finishedAgoMs ?? 60_000)).toISOString();
  const sessionId = opts.sessionId ?? `open-${opts.kind}-${crypto.randomUUID().slice(0, 8)}`;
  const exists = db.query("SELECT 1 ok FROM sessions WHERE id = $id").get({ $id: sessionId });
  if (!exists) seedSession(db, sessionId);
  db.query(`
    INSERT INTO agent_jobs (id, agent_id, status, trigger, run_reason, target_session_id, started_at, finished_at, error)
    VALUES ($id, $agent, $status, 'backfill', $reason, $sid, $started, $finished, $error)
  `).run({
    $id: `job-${crypto.randomUUID()}`,
    $agent: opts.kind === "summary" ? "agent-session-summary" : "agent-matter-archive",
    $status: opts.status,
    $reason: `backfill_${opts.kind}`,
    $sid: sessionId,
    $started: finishedAt,
    $finished: finishedAt,
    $error: opts.error ?? null,
  });
}

describe("reconcile: coverage", () => {
  it("摘要覆盖率只统计有内容的顶层会话，subagent 不进分母", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSession(db, "s-2");
    seedSession(db, "s-sub", { parent: "s-1" }); // subagent 不计
    seedSummary(db, "s-1");

    const cov = summaryCoverage(db);
    expect(cov.total_sessions).toBe(2);
    expect(cov.covered).toBe(1);
    expect(cov.missing).toBe(1);
    expect(cov.percent).toBe(50);
  });

  it("无 token 且无请求的空壳会话不进分母", () => {
    const db = makeDb();
    seedSession(db, "s-1", { tokens: 0 });
    db.query("UPDATE sessions SET request_count = 0 WHERE id = 's-1'").run();
    seedSession(db, "s-2");

    expect(summaryCoverage(db).total_sessions).toBe(1);
  });

  it("事项覆盖率把业务性跳过从分母剔除，避免永远到不了 100%", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSession(db, "s-2");
    seedSession(db, "s-3");
    seedMatter(db, "s-1");
    db.query("INSERT INTO matter_skipped_sessions (session_id, reason, created_at) VALUES ('s-2', 'routine_content', '2026-06-02T00:00:00.000Z')").run();

    const cov = matterCoverage(db);
    expect(cov.total_sessions).toBe(2); // s-3 与 s-2 的排除后仅剩未跳过的
    expect(cov.covered).toBe(1);
    expect(cov.skipped).toBe(1);
    expect(cov.missing).toBe(1);
    expect(cov.percent).toBe(50);
  });

  it("已归档的会话同时留有 skip 记录时，仍留在分母里（否则覆盖率会超过 100%）", () => {
    const db = makeDb();
    // 现网实测：516 个会话既有真实事项，又有早期 skip 残留；旧口径得出 111.5%
    seedSession(db, "s-1");
    seedMatter(db, "s-1");
    db.query("INSERT INTO matter_skipped_sessions (session_id, reason, created_at) VALUES ('s-1', 'llm_skip', '2026-06-02T00:00:00.000Z')").run();

    const cov = matterCoverage(db);
    expect(cov.covered).toBe(1);
    expect(cov.total_sessions).toBe(1);
    expect(cov.missing).toBe(0);
    expect(cov.percent).toBe(100);
  });

  it("覆盖率在任何数据组合下都不会超过 100%", () => {
    const db = makeDb();
    for (let i = 0; i < 5; i += 1) seedSession(db, `s-${i}`);
    seedMatter(db, "s-0");
    seedMatter(db, "s-1", "m-2");
    // s-0/s-1 已归档又带 skip；s-2 仅 skip；s-3/s-4 未处理
    for (const id of ["s-0", "s-1", "s-2"]) {
      db.query("INSERT INTO matter_skipped_sessions (session_id, reason, created_at) VALUES ($s, 'x', '2026-06-02T00:00:00.000Z')").run({ $s: id });
    }

    const cov = matterCoverage(db);
    expect(cov.percent).toBeLessThanOrEqual(100);
    expect(cov.covered).toBe(2);
    // 分母 = 5 - 仅跳过的 1 个 = 4
    expect(cov.total_sessions).toBe(4);
    expect(cov.missing).toBe(2);
  });

  it("全部覆盖时 percent 为 100", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSummary(db, "s-1");
    seedMatter(db, "s-1");
    expect(summaryCoverage(db).percent).toBe(100);
    expect(matterCoverage(db).percent).toBe(100);
  });
});

describe("reconcile: failures", () => {
  it("按原因聚合失败并区分可重试与内容性问题", () => {
    const db = makeDb();
    seedJob(db, { kind: "summary", status: "failed", error: "The operation timed out." });
    seedJob(db, { kind: "summary", status: "failed", error: "The operation timed out." });
    seedJob(db, { kind: "matter", status: "failed", error: "no user message in session" });

    const buckets = failureBuckets(db);
    const timeout = buckets.find((b) => b.reason.includes("timed out"));
    expect(timeout).toMatchObject({ kind: "summary", count: 2, action: "retry" });

    const noUser = buckets.find((b) => b.reason.includes("no user message"));
    expect(noUser).toMatchObject({ kind: "matter", count: 1, action: "skip" });
  });

  it("只统计 backfill 触发的失败，实时链路失败不混入", () => {
    const db = makeDb();
    seedJob(db, { kind: "summary", status: "failed", error: "boom" });
    db.query(`
      INSERT INTO agent_jobs (id, agent_id, status, trigger, run_reason, target_session_id, started_at, finished_at, error)
      VALUES ('job-live', 'agent-session-summary', 'failed', 'chat_event', 'debounced_chat_event', 's-live', $t, $t, 'live fail')
    `).run({ $t: new Date().toISOString() });

    const buckets = failureBuckets(db);
    expect(buckets.every((b) => b.reason !== "live fail")).toBe(true);
  });

  it("已有摘要的历史失败不再计入", () => {
    const db = makeDb();
    seedSession(db, "s-done");
    seedSummary(db, "s-done");
    seedJob(db, { kind: "summary", status: "failed", error: "The operation timed out.", sessionId: "s-done" });

    expect(failureBuckets(db)).toHaveLength(0);
  });

  it("会话已删除的失败不可重试", () => {
    const db = makeDb();
    seedJob(db, { kind: "summary", status: "failed", error: "The operation timed out." });
    db.query("UPDATE agent_jobs SET target_session_id = 'cursor-orphan-gone'").run();

    expect(failureBuckets(db)).toHaveLength(0);
  });

  it("产物仍缺的失败才进队列", () => {
    const db = makeDb();
    seedSession(db, "s-open");
    seedJob(db, { kind: "summary", status: "failed", error: "The operation timed out." });
    db.query("UPDATE agent_jobs SET target_session_id = 's-open'").run();

    const buckets = failureBuckets(db);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ kind: "summary", count: 1, action: "retry" });
  });

  it("按 agent_id 而非 run_reason 判定失败属于摘要还是事项", () => {
    const db = makeDb();
    // run_reason 与实际 agent 不一致时，按错误特征 / agent_id 归类
    seedSession(db, "s-mixed");
    db.query(`
      INSERT INTO agent_jobs (id, agent_id, status, trigger, run_reason, target_session_id, started_at, finished_at, error)
      VALUES ('job-mixed', 'agent-matter-archive', 'failed', 'backfill', 'backfill_summary', 's-mixed', $t, $t,
              'Matter Archive Agent did not call matter.plan.submit with a valid fully covered plan')
    `).run({ $t: new Date().toISOString() });

    const buckets = failureBuckets(db);
    expect(buckets[0].kind).toBe("matter");
  });

});

describe("reconcile: pricing", () => {
  it("有 token 但无可匹配定价的模型进入盲区", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-1', 's-1', 'totally-unknown-model-xyz', 'unknown-provider', 1000, 500, 1500, '2026-06-01T00:00:00.000Z')
    `).run();

    const result = pricingGaps(db);
    expect(result.gaps.length).toBeGreaterThan(0);
    expect(result.gaps[0].model).toBe("totally-unknown-model-xyz");
    expect(result.uncovered_tokens).toBe(1500);
    expect(result.estimated_missing_usd).toBeGreaterThan(0);
  });

  it("区分真实缺价与路由别名残留（两者修复方式不同）", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    // 真实模型但缺价
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-real', 's-1', 'custom-unpriced-model', 'custom-provider', 1000, 500, 1500, '2026-06-01T00:00:00.000Z')
    `).run();
    // 旧路由别名残留
    for (const [id, model] of [["t-a1", "group/smart"], ["t-a2", "group/balanced"], ["t-a3", "group/default"], ["t-a4", "default"]]) {
      db.query(`
        INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
        VALUES ($id, 's-1', $model, 'router', 100, 100, 200, '2026-06-01T00:00:00.000Z')
      `).run({ $id: id, $model: model });
    }

    const result = pricingGaps(db);
    expect(result.unknown_model_tokens).toBe(1500);
    expect(result.route_alias_tokens).toBe(800);
    expect(result.gaps.filter((g) => g.kind === "unknown-model")).toHaveLength(1);
    expect(result.gaps.filter((g) => g.kind === "route-alias")).toHaveLength(4);
  });

  it("isRouteAlias 覆盖 auto-*/group/*/default/unknown，但不误伤真实模型", () => {
    for (const alias of ["auto", "auto-smart", "auto-fast", "group/router", "default", "unknown"]) {
      expect(isRouteAlias(alias)).toBe(true);
    }
    for (const real of ["claude-opus-5-5", "mimo-v2.6-pro-rl", "grok-4.7", "deepseek-v4.1-flash", "gpt-5"]) {
      expect(isRouteAlias(real)).toBe(false);
    }
  });

  it("客户端已上报 cost 的模型不算漏计（即使定价表里没有）", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, cost_usd, created_at)
      VALUES ('t-charged', 's-1', 'custom-unpriced-model', 'custom-provider', 1000, 500, 1500, 0.0175, '2026-06-01T00:00:00.000Z')
    `).run();

    const result = pricingGaps(db);
    expect(result.gaps).toHaveLength(0);
    expect(result.uncovered_tokens).toBe(0);
  });

  it("同一模型部分 turn 有 cost、部分为 0 时，只把未计费 turn 计入盲区", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, cost_usd, created_at)
      VALUES ('t-a', 's-1', 'custom-unpriced-model', 'custom-provider', 1000, 500, 1500, 0.0175, '2026-06-01T00:00:00.000Z')
    `).run();
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, cost_usd, created_at)
      VALUES ('t-b', 's-1', 'custom-unpriced-model', 'custom-provider', 500, 200, 700, 0, '2026-06-01T00:00:01.000Z')
    `).run();

    const result = pricingGaps(db);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0].total_tokens).toBe(700);
    expect(result.gaps[0].turn_count).toBe(1);
    expect(result.uncovered_tokens).toBe(700);
  });

  it("已知模型（走 DEFAULT_PRICING 兜底）不算盲区", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-1', 's-1', 'claude-sonnet-5', 'anthropic', 1000, 500, 1500, '2026-06-01T00:00:00.000Z')
    `).run();

    expect(pricingGaps(db).gaps).toHaveLength(0);
  });

  it("显式 0 价的免费模型（auto / hy4 / gemma4）不算盲区", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    // 免费模型靠定价表里的显式 0 价行识别（线上由定价配置维护）
    const free: Array<[string, string]> = [
      ["codebuddy", "auto"],
      ["hunyuan", "hy4-preview"],
      ["magpie-free", "hy4"],
      ["opencode", "hy4-preview"],
      ["local", "gemma4"],
    ];
    const aliases: Array<[string, string]> = [["magpie-free", "hy4"], ["opencode", "hy4-preview"], ["ollama", "gemma4"]];
    for (const [provider, model] of free) {
      db.query(`INSERT INTO pricing (provider, model, input_price, output_price, updated_at)
        VALUES ($provider, $model, 0, 0, '2026-06-01T00:00:00.000Z')`)
        .run({ $provider: provider, $model: model });
    }
    for (const [idx, [provider, model]] of [...free, ...aliases].entries()) {
      db.query(`
        INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
        VALUES ($id, 's-1', $model, $provider, 800, 200, 1000, '2026-06-01T00:00:00.000Z')
      `).run({ $id: `t-free-${idx}`, $model: model, $provider: provider });
    }

    const result = pricingGaps(db);
    expect(result.gaps).toHaveLength(0);
    expect(result.uncovered_tokens).toBe(0);
    expect(result.uncovered_turns).toBe(0);
    expect(result.estimated_missing_usd).toBe(0);
  });

  it("免费模型与真缺价模型共存时只报后者", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    db.query(`INSERT INTO pricing (provider, model, input_price, output_price, updated_at)
      VALUES ('codebuddy', 'hy4-preview', 0, 0, '2026-06-01T00:00:00.000Z')`).run();
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-free', 's-1', 'hy4-preview', 'codebuddy', 800, 200, 1000, '2026-06-01T00:00:00.000Z')
    `).run();
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-gap', 's-1', 'totally-unknown-model-xyz', 'unknown-provider', 800, 200, 1000, '2026-06-01T00:00:01.000Z')
    `).run();

    const result = pricingGaps(db);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0].model).toBe("totally-unknown-model-xyz");
    expect(result.uncovered_tokens).toBe(1000);
  });
});

describe("reconcile: integrity", () => {
  it("识别 0 token turn、空会话与缺模型名", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSession(db, "s-empty");
    db.query("UPDATE sessions SET request_count = 0, total_tokens = 0 WHERE id = 's-empty'").run();
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-zero', 's-1', 'claude-sonnet-5', 'anthropic', 0, 0, 0, '2026-06-01T00:00:00.000Z')
    `).run();
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-nomodel', 's-1', '', 'anthropic', 10, 5, 15, '2026-06-01T00:00:00.000Z')
    `).run();

    const issues = integrityIssues(db);
    expect(issues.find((i) => i.code === "zero_token_turns")?.count).toBe(1);
    expect(issues.find((i) => i.code === "missing_model")?.count).toBe(1);
  });
});

describe("reconcile: 解释性字段", () => {
  it("业务性跳过给出可读原因拆分", () => {
    const db = makeDb();
    for (const id of ["s-1", "s-2", "s-3"]) {
      seedSession(db, id);
      db.query("UPDATE sessions SET started_at = '2026-06-01T00:00:00.000Z' WHERE id = $id").run({ $id: id });
    }
    db.query("INSERT INTO matter_skipped_sessions (session_id, reason, created_at) VALUES ('s-1','llm_skip','2026-06-02T00:00:00.000Z')").run();
    db.query("INSERT INTO matter_skipped_sessions (session_id, reason, created_at) VALUES ('s-2','llm_skip','2026-06-02T00:00:00.000Z')").run();
    db.query("INSERT INTO matter_skipped_sessions (session_id, reason, created_at) VALUES ('s-3','routine_content','2026-06-02T00:00:00.000Z')").run();

    const cov = matterCoverage(db);
    expect(cov.skipped).toBe(3);
    const llm = cov.skipped_reasons.find((r) => r.reason === "llm_skip");
    expect(llm?.count).toBe(2);
    expect(llm?.label).toContain("无需单独归档");
    expect(cov.skipped_reasons.find((r) => r.reason === "routine_content")?.label).toContain("例行");
  });

  it("完整性项标明是否影响金额，并给出处理建议", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    db.query("UPDATE sessions SET started_at = '2026-06-01T00:00:00.000Z'").run();
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-zero','s-1','claude-sonnet-5','anthropic',0,0,0,'2026-06-01T00:00:00.000Z')
    `).run();

    const issues = integrityIssues(db);
    const zero = issues.find((i) => i.code === "zero_token_turns");
    expect(zero?.affects_billing).toBe(false);
    expect(zero?.action).toContain("无需处理");
    expect(zero?.detail).toContain("占全部 turn");

    // 不影响金额的项不应把 status 拉成 attention
    seedSummary(db, "s-1");
    seedMatter(db, "s-1");
    expect(buildReconcileReport(db).status).not.toBe("attention");
  });
});

describe("reconcile: report", () => {
  it("进度卡的 pending 与覆盖率 missing 一致（活跃会话不算缺口）", () => {
    const db = makeDb();
    seedSession(db, "s-old");
    db.query("UPDATE sessions SET started_at = '2026-06-01T00:00:00.000Z' WHERE id = 's-old'").run();
    // 活跃会话：刚有 turn，应被排除
    seedSession(db, "s-live");
    const now = new Date().toISOString();
    db.query("UPDATE sessions SET started_at = $t WHERE id = 's-live'").run({ $t: now });
    db.query(
      "INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at) VALUES ('t-live','s-live','claude-sonnet-5','anthropic',10,10,20,$t)",
    ).run({ $t: now });

    const report = buildReconcileReport(db);
    const cov = report.coverage.find((c) => c.kind === "summary");
    expect(cov?.missing).toBe(1); // 只有 s-old
    // pending 应该是真缺口（missing），不含正在归档
    expect(report.progress.summary.pending).toBe(cov?.missing);
  });

  it("全平 → status=ok 并给出结论", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSummary(db, "s-1");
    seedMatter(db, "s-1");

    const report = buildReconcileReport(db);
    expect(report.status).toBe("ok");
    expect(report.hints.some((h) => h.includes("账已平"))).toBe(true);
  });

  it("有缺口且有补账在跑 → status=pending", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSession(db, "s-2");
    db.query(`
      INSERT INTO agent_jobs (id, agent_id, status, trigger, run_reason, started_at)
      VALUES ('job-running', 'agent-session-summary', 'running', 'backfill', 'backfill_summary', $t)
    `).run({ $t: new Date().toISOString() });

    const report = buildReconcileReport(db);
    expect(report.status).toBe("pending");
    expect(report.progress.summary.running).toBe(1);
  });

  it("有缺口但无进展 → status=attention 并提示缺口", () => {
    const db = makeDb();
    // 用「静置足够久」的会话：活跃窗口内的会话会被补账缺口排除
    seedSession(db, "s-1");
    seedSession(db, "s-2");
    db.query("UPDATE sessions SET started_at = '2026-06-01T00:00:00.000Z'").run();

    const report = buildReconcileReport(db);
    expect(report.status).toBe("attention");
    expect(report.hints.some((h) => h.includes("待补缺口"))).toBe(true);
  });

  it("活跃窗口内的会话不算缺口（等实时链路处理）", () => {
    const db = makeDb();
    seedSession(db, "s-fresh");
    const now = new Date().toISOString();
    db.query("UPDATE sessions SET started_at = $t WHERE id = 's-fresh'").run({ $t: now });
    db.query(
      "INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at) VALUES ('t-fresh','s-fresh','claude-sonnet-5','anthropic',10,10,20,$t)",
    ).run({ $t: now });

    const report = buildReconcileReport(db);
    expect(report.coverage.find((c) => c.kind === "summary")?.missing).toBe(0);
  });

  it("存在定价盲区时即使无缺口也判 attention", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSummary(db, "s-1");
    seedMatter(db, "s-1");
    db.query(`
      INSERT INTO turns (id, session_id, model, provider, input_tokens, output_tokens, total_tokens, created_at)
      VALUES ('t-x', 's-1', 'mystery-model', 'mystery', 100, 100, 200, '2026-06-01T00:00:00.000Z')
    `).run();

    const report = buildReconcileReport(db);
    expect(report.status).toBe("attention");
    expect(report.pricing.gaps.length).toBeGreaterThan(0);
  });

  it("progress 分开统计摘要与事项", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSession(db, "s-2");
    seedJob(db, { kind: "summary", status: "success", sessionId: "s-1" });
    seedJob(db, { kind: "matter", status: "failed", error: "timeout", sessionId: "s-2" });

    const progress = backfillProgress(db, [summaryCoverage(db), matterCoverage(db)]);
    expect(progress.summary.succeeded).toBe(1);
    expect(progress.matter.failed).toBe(1);
    expect(progress.summary.pending).toBe(2);
  });

  it("批量 running job 按 input_json.session_ids 统计 in_progress 会话数", () => {
    const db = makeDb();
    for (const id of ["s-1", "s-2", "s-3", "s-4"]) seedSession(db, id);
    db.query(`
      INSERT INTO agent_jobs (id, agent_id, status, trigger, run_reason, target_session_id, input_json, started_at)
      VALUES ('job-batch', 'agent-session-summary', 'running', 'backfill', 'backfill_summary', 's-1', $input, $t)
    `).run({ $input: JSON.stringify({ session_ids: ["s-1", "s-2", "s-3"] }), $t: new Date().toISOString() });

    const report = buildReconcileReport(db);
    const cov = report.coverage.find((c) => c.kind === "summary");
    expect(cov?.in_progress).toBe(3);
    expect(cov?.missing).toBe(1);
    expect(report.status).toBe("pending");
  });

  it("批量失败 job 中首个会话已成功、后续会话未完成时，不吞掉失败并返回未完成 session_ids", () => {
    const db = makeDb();
    seedSession(db, "s-1");
    seedSession(db, "s-2");
    seedSummary(db, "s-1");
    const now = new Date().toISOString();
    db.query(`
      INSERT INTO agent_jobs (id, agent_id, status, trigger, run_reason, target_session_id, input_json, started_at, finished_at, error)
      VALUES ('job-fail-batch', 'agent-session-summary', 'failed', 'backfill', 'backfill_summary', 's-1', $input, $t, $t, 'The operation timed out.')
    `).run({ $input: JSON.stringify({ session_ids: ["s-1", "s-2"] }), $t: now });

    const buckets = failureBuckets(db);
    expect(buckets).toHaveLength(1);
    expect(buckets[0].session_ids).toEqual(["s-2"]);
    expect(buckets[0].action).toBe("retry");
  });
});
