/**
 * 与各实时插件（plugin-claude-compat / plugin-codex / plugin-grok / plugin-antigravity）对齐的 provider 推断，
 * 避免历史补报把 provider 写成 agent 名导致看板模型统计裂行。
 */
export function inferProvider(model, fallback = "unknown") {
  if (!model || typeof model !== "string") return fallback;
  const m = model.trim().toLowerCase();
  if (!m || m === "unknown") return fallback;
  if (m.includes("claude")) return "anthropic";
  if (m.includes("gpt") || m.includes("codex") || /(?:^|[-/])o[134](?:[-]|$)/.test(m)) return "openai";
  if (m.includes("gemini") || m.includes("gemma")) return "google";
  if (m.includes("grok")) return "xai";
  if (m.includes("deepseek")) return fallback === "codebuddy" ? "codebuddy" : "deepseek";
  if (m.includes("glm")) return "zhipu";
  if (m.includes("hy3") || m.includes("hy-3") || m.includes("hy4") || m.includes("hunyuan")) return "hunyuan";
  if (m.includes("kimi") || m.includes("moonshot")) return "moonshot";
  if (m.includes("qwen")) return "aliyun";
  return fallback;
}
