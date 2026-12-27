import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// 在隔离沙箱中加载 memory-viz.js 的纯数据与布局算法，验证图谱、3D 星球与词云的语义构建。
const source = readFileSync(new URL("../public/modules/memory-viz.js", import.meta.url), "utf8")
  .replace(/^export /gm, "");

const sandbox: Record<string, any> = {
  Intl,
  Math,
  Map,
  Set,
  Uint8Array,
  window: {},
};
runInNewContext(source, sandbox);
const { extractTokens, buildMemoryModel } = sandbox.window.RunmarkMemoryViz;

test("extractTokens preserves Chinese domain compounds and normalizes tech terms", () => {
  const tokens = extractTokens({
    name: "yuri-miniprogram-mcp-proxy",
    description: "Yuri 在真机测试小程序时通过 MCP 走系统代理，不改写提示词。",
  });
  expect(tokens).toContain("Yuri");
  expect(tokens).toContain("小程序");
  expect(tokens).toContain("MCP");
  expect(tokens).toContain("真机测试");
  expect(tokens).not.toContain("程序");
});

test("buildMemoryModel groups scope hubs, builds semantic/session edges, and populates sphere coords", () => {
  const spaces = [
    { id: "global", scope: "global", label: "global", context: { scope: "global" } },
    { id: "p-yuri", scope: "project", label: "github.com/yee94/yuri", context: { repo_url: "git://github.com/yee94/yuri" } },
    { id: "p-rm", scope: "project", label: "git.example.org/demo/runmark", context: { repo_url: "git://git.example.org/demo/runmark" } },
  ];
  const items = [
    { id: "m1", scope: "project", project_id: "p-yuri", type: "project", name: "yuri-liquid-glass", description: "Yuri 桌面端液态玻璃面板需兼顾折射与渲染性能。", recall_count: 32, origin_session_id: "ses-1" },
    { id: "m2", scope: "project", project_id: "p-yuri", type: "feedback", name: "yuri-ui-minimal", description: "Yuri 界面液态玻璃与渲染保持克制。", recall_count: 14, origin_session_id: "ses-1" },
    { id: "m3", scope: "project", project_id: "p-rm", type: "project", name: "runmark-liquid-glass", description: "Runmark 看板液态玻璃卡片兼顾折射与渲染性能。", recall_count: 20, origin_session_id: "ses-2" },
    { id: "m4", scope: "global", project_id: "global", type: "user", name: "global-illustration", description: "文章配图默认现代轻漫画编辑风。", recall_count: 45, origin_session_id: "ses-3" },
  ];

  const model = buildMemoryModel(items, spaces);
  expect(model.hubs.map((h: any) => h.label)).toEqual(["全局记忆", "yuri", "runmark"]);
  expect(model.nodes).toHaveLength(4);
  expect(model.edges.length).toBeGreaterThan(0);
  // 同源会话边存在
  expect(model.edges.some((e: any) => e.kind === "session")).toBe(true);
  // 跨项目语义边（液态玻璃 / 渲染）存在
  expect(model.edges.some((e: any) => e.kind === "semantic")).toBe(true);
  // 词云按热度与频次输出有效词条
  expect(model.terms.length).toBeGreaterThan(0);
  expect(model.terms.some((t: any) => t.term === "液态玻璃")).toBe(true);
  // 所有节点具备归一化 3D 球面坐标与高程
  for (const n of model.nodes) {
    const len = Math.hypot(n.sx, n.sy, n.sz);
    expect(len).toBeGreaterThan(0.99);
    expect(len).toBeLessThan(1.01);
    expect(n.alt).toBeGreaterThanOrEqual(1);
  }
});
