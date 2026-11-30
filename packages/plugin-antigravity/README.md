# Runmark Antigravity Hook

macOS / Linux 上接入 Antigravity IDE、Antigravity App 和 `agy` CLI。安装需要 Node.js ≥18，以及 Runmark Server 0.2.55 或更新版本。

统一安装器从 0.1.11 起支持以下命令。npm 包发布前，使用下方的源码安装方式。

```bash
npx @runmarks/runmark --clients antigravity
npx @runmarks/runmark --clients antigravity --uninstall
```

源码安装：在仓库根目录执行 `bun install --frozen-lockfile`、`bun --filter @runmarks/antigravity-plugin build` 和 `node packages/plugin-antigravity/bin/install.mjs`。用同一个安装器加 `--uninstall` 卸载。安装器只在 `~/.gemini/config/hooks.json` 中管理 `runmark` 组，保留其它 Hook。重启客户端后，CLI 可用 `/hooks` 确认加载，Dashboard 查看 `agent=antigravity`。

以 ACP 接入的编辑器（如 T3 Code）若启动 `agy acp` 时指定了独立的目录，需把同一组参数传给安装器，例如 `node packages/plugin-antigravity/bin/install.mjs --gemini-dir "<ACP 的绝对配置目录>" --app-data-dir antigravity-acp`。卸载时带回同一组参数和 `--uninstall`。安装后重启编辑器，不需要改 Runmark 的上报地址。

官方 Hook 上报会话、用户提示词和工具执行状态；如果同一会话的本地 transcript 含已识别的记录，还会上报助手回复和逐次 Token。已支持 `agy` 的 transcript 格式；IDE / App 在日志格式匹配时才补齐这些字段。未知 Token 不上报，费用由 Runmark 根据已配置的模型单价估算，不是 Antigravity 账单。

复用 `~/.config/runmark/env` 的 `RUNMARK_ENDPOINT` 和 `RUNMARK_API_KEY`。`RUNMARK_INCLUDE_MESSAGES=false` 关闭正文；工具参数、输出、详细错误默认不采集，可用 `RUNMARK_INCLUDE_TOOL_OUTPUT=true` 开启。工具输出仅在日志中能可靠匹配时补齐，不上传模型推理文本。

测试：`bun test packages/plugin-antigravity`。如本机已装 `agy`，加 `RUNMARK_TEST_AGY=1` 可用临时 HOME 和本地模拟 Gemini 验证真实 CLI、ACP，不需要登录或外部模型配额。
