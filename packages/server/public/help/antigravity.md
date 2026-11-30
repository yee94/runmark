# Antigravity 安装配置

Runmark 通过 Antigravity 的共享 Hook 接入 IDE、桌面 App 和 `agy` CLI。安装需要 macOS 或 Linux、Node.js ≥18，以及 Runmark Server 0.2.55 或更新版本。

## 安装与验证

先完成[统一接入配置](#/help?article=quickstart)。统一安装器从 0.1.11 起支持以下命令。npm 包发布前，请按[源码安装说明](https://github.com/yee94/runmark#antigravity)安装。

```bash
npx @runmarks/runmark --clients antigravity
```

安装只更新 `~/.gemini/config/hooks.json` 中的 `runmark` 组，不覆盖其它 Hook。重启 Antigravity 后新开一个会话。`agy` 可用 `/hooks` 检查是否加载；Dashboard 会话页筛选 `agent=antigravity`。

## 上报范围

- 官方 Hook 提供会话、用户提示词、模型名和工具执行状态。
- `agy` 已验证可从本地会话日志补齐助手回复和逐次 Token。IDE 和桌面 App 只有在日志格式匹配时才能补齐，尚未实机验证。
- 工具参数、输出和详细错误默认不上报；在 `~/.config/runmark/env` 设置 `RUNMARK_INCLUDE_TOOL_OUTPUT=true` 后，仅在能够匹配日志时补齐。设置 `RUNMARK_INCLUDE_MESSAGES=false` 可关闭消息正文上报。
- 费用由 Runmark 按已配置的模型单价估算，不是 Antigravity 账单；没有可用 Token 不会生成用量记录。

## 卸载

```bash
npx @runmarks/runmark --clients antigravity --uninstall
```

从源码安装时，在仓库根目录运行 `node packages/plugin-antigravity/bin/install.mjs --uninstall`。使用隔离 ACP 配置时，卸载需传入安装时的目录参数。
