<p align="center">
  <img src="docs/images/runmark-logo.png" alt="Runmark" width="320" />
</p>

<p align="center">
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/%3C/%3E-TypeScript-0072C4.svg" alt="TypeScript" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="MIT License" /></a>
  <a href="https://www.npmjs.com/package/@runmarks/runmark"><img src="https://img.shields.io/npm/v/@runmarks/runmark.svg?logo=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@runmarks/runmark"><img src="https://img.shields.io/npm/dm/@runmarks/runmark.svg" alt="npm downloads" /></a>
  <a href="https://github.com/yee94/runmark/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/yee94/runmark/ci.yml?branch=main&label=CI" alt="CI" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-fbf0df?logo=bun&logoColor=000" alt="Bun" /></a>
</p>

<p align="center">
  <strong>Runmark</strong> — 把你在 A 电脑与 CodeX、B 电脑与 Claude Code 等所有 AI 编码对话集中上报到一处，统一分析与搜索。
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="LICENSE">MIT License</a>
</p>

### ✨ 特性

- 📡 **统一采集与审查** — 在一处查看 Cursor、OpenCode、Codex、Claude Code、CodeBuddy、WorkBuddy、Grok Build 和 Antigravity 上报的会话、用量与费用。
- 📝 **AI 智能 Summary** — 自动总结你与 AI 的对话事项，快速了解做了什么，帮助做好日常记录与交接。
- 🔗 **Open API 与 SDK** — 提供标准接口与接入能力，可把整套服务对接到你的任意 Agent 或自动化流程中。
- 📊 **用量与费用洞察** — 按今天 / 本周 / 本月等时间窗口，聚合 token、费用、模型与客户端分布，一眼看清花在哪。
- 📋 **事项归档** — 跨会话沉淀工作成果与可交接事项，优先回顾「做了什么」，不必逐条翻 Session。
- 🧠 **分层记忆** — 按全局、项目保存偏好与决策，跨机器共享，也支持命名 Agent 专属记忆；短索引发现、按需读取详情，见[记忆说明](docs/memory.md)。
- 🔍 **会话调用链追溯** — 密集 trace 视图，回溯某次对话的消息、推理 turn 与工具调用细节。
- 💰 **Cursor 账单同步** — 对接 Cursor Usage API，与本地遥测数据对账，补齐官方账单视角。
- 🤖 **可配置智能体** — 自定义触发器（新对话 throttle、定时 CRON），自动执行 Summary、归档等后台任务。
- 🚀 **一键部署** — `setup.sh` 完成服务安装、鉴权与客户端配置，Dashboard 内置帮助中心引导接入。

<table align="center" width="100%">
  <tr>
    <td width="25%" align="center" valign="top">
      <img src="docs/images/preview-overview.jpg" alt="Runmark 总览" width="100%" />
      <br /><sub>总览</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="docs/images/preview-session-list.jpg" alt="Runmark 会话记录" width="100%" />
      <br /><sub>会话记录</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="docs/images/preview-session-summary.jpg" alt="Runmark 会话总结" width="100%" />
      <br /><sub>会话总结</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="docs/images/preview-matter.jpg" alt="Runmark 事项归档" width="100%" />
      <br /><sub>跨会话事项归档</sub>
    </td>
  </tr>
</table>

## 架构

```text
[Cursor Hook]        ─┐
[OpenCode Plugin]    ─┤
[Codex Hook Plugin]  ─┤
[Claude Code Plugin] ─┼─ POST /v1/ingest ─▶ [Runmark Server] ─▶ [Dashboard]
[CodeBuddy Plugin]   ─┤
[WorkBuddy Plugin]   ─┤
[Grok Build Hooks]   ─┘
[magpie / OTLP 工具] ── POST /v1/traces ─▶ [Runmark Server]
```

## 快速开始

分两步：**先部署服务端**，再选择安装客户端插件，或配置 magpie 等 OTLP 工具上报。分产品说明与排障见 Dashboard 帮助中心：`http://<服务地址>:3456/#/help`。

| 接入方式 | 使用入口 |
|----------|----------|
| Cursor / OpenCode / Codex / Claude Code / CodeBuddy / WorkBuddy / Grok Build | [本机安装客户端](#2-本机安装客户端) |
| Antigravity IDE / 桌面 App / `agy` CLI | [从源码安装](#antigravity) |
| magpie / OTLP 工具 | [配置 magpie 等工具](#3-配置-magpie-等-otlp-工具)，无需安装 Runmark 插件 |

### 1. 部署服务端

#### 推荐：让 AI 帮你部署

把下面提示词发给 Cursor / OpenCode / Codex 等 Agent，并把 SSH 命令或本机路径替换进去：

```text
请帮我部署 Runmark。

目标环境：
- 本机 / 远程服务器（若远程，请给出 SSH 连接命令）

请严格参考仓库内 skills/agent-tracker-setup/SKILL.md 完成：
1. 若远程则先 SSH 连上目标机
2. 按 Skill「服务端部署」章节执行 ./setup.sh --server
3. 用 curl 验证 /health
4. 把 Dashboard 地址、API Key、帮助中心地址回给我

不要在本机配置客户端插件；部署完成后告诉我去 Dashboard 帮助中心或按 README「本机安装客户端」继续接入。
```

Skill 路径：[skills/agent-tracker-setup/SKILL.md](skills/agent-tracker-setup/SKILL.md)

也可用 Docker 部署。镜像构建、数据卷、环境变量和升级流程见 [Docker 部署指南](docs/docker.md)。

<details>
<summary><strong>人工部署服务端（展开）</strong></summary>

#### 部署服务

在目标机上执行：

```bash
git clone https://github.com/yee94/runmark.git /opt/agent-tracker
cd /opt/agent-tracker
./setup.sh --server
```

`--server` 会完成：前置检查 → 安装依赖 → 初始化 SQLite → 生成 `.env` → 注册 systemd → 启动服务。

终端会打印 **Dashboard 地址** 和 **API Key**（同时是登录密码）。验证：

```bash
curl http://<服务器地址>:3456/health
```

返回 `{"status":"ok",...}` 即表示可用。

#### 本地开发

```bash
git clone https://github.com/yee94/runmark.git
cd runmark
./setup.sh
```

或手动：

```bash
bun install
cd packages/server
bun dev
```

Dashboard：`http://localhost:3456/`。脚本幂等，重复执行不会覆盖已有配置。

</details>

### 2. 本机安装客户端

服务端就绪后，在本机安装 Cursor / OpenCode / Codex / Claude Code / CodeBuddy / WorkBuddy / Grok Build 等插件。统一入口是品牌包 `@runmarks/runmark`。

#### 方式 A：让 AI 读 Skill 安装（推荐）

把下面提示词发给本机 Agent（Cursor / OpenCode / Codex 等），并填入你的 Dashboard 地址与 API Key：

```text
请帮我在本机安装 Runmark 客户端插件。

服务端：
- Dashboard / endpoint：http://<服务地址>:3456
- API Key：<服务端 API Key>

请严格参考仓库内 skills/agent-tracker-clients/SKILL.md：
1. 先列出可选 Client（Cursor / OpenCode / Codex / Claude Code / CodeBuddy / WorkBuddy / Grok Build）让我勾选，不要默认 all
2. 写入或核对 ~/.config/runmark/env（RUNMARK_ENDPOINT + RUNMARK_API_KEY）
3. 用统一入口安装：npx @runmarks/runmark --clients <我选的列表>
4. 装完告诉我需要重启哪些客户端，并给出 Dashboard 验证方式
```

Skill 路径：[skills/agent-tracker-clients/SKILL.md](skills/agent-tracker-clients/SKILL.md)

#### 方式 B：手动安装

1. 写入统一配置（新装必做；已有文件则核对，勿盲目覆盖）：

```bash
mkdir -p ~/.config/runmark
cat > ~/.config/runmark/env << 'EOF'
export RUNMARK_ENDPOINT="http://<服务地址>:3456"
export RUNMARK_API_KEY="<服务端 API Key>"
EOF
```

2. 用品牌包安装：

```bash
# 交互安装（推荐）：自动探测；已装用户再次运行会预选已装项并更新
npx @runmarks/runmark

# 只更新已装 Runmark 的客户端（无交互）
npx @runmarks/runmark --clients installed
# 或：npx @runmarks/runmark --yes

# 一键装齐 / 按需
npx @runmarks/runmark --clients all
npx @runmarks/runmark --clients cursor,codex,workbuddy

# 卸载示例
npx @runmarks/runmark --clients codebuddy --uninstall
```

若本机 `npx @runmarks/runmark` 报 `command not found`，改用：

```bash
npx -p @runmarks/runmark runmark
# 或：bunx @runmarks/runmark
```

3. **重启**已安装的客户端（Claude / CodeBuddy / WorkBuddy 可用 `/reload-plugins`；Grok Build 新开会话即可）。Codex / Claude 系若提示未信任，在 App 内审查并信任 Runmark plugin hooks。

4. 打开 Dashboard 会话页，确认对应 `agent=cursor|opencode|codex|claude|codebuddy|workbuddy|grok`。

可选客户端：`cursor` · `opencode` · `codex` · `claude` · `codebuddy` · `workbuddy` · `grok` · `all` · `installed` · `detected`。无参数时默认探测并交互勾选（有已装则预选已装并更新）。

#### Antigravity

需要 macOS 或 Linux、Node.js 18+ 和 Runmark Server 0.2.55 或更新版本。按上文完成 `~/.config/runmark/env` 配置。npm 包发布前，在仓库根目录执行：

```bash
bun install --frozen-lockfile
bun --filter @runmarks/antigravity-plugin build
node packages/plugin-antigravity/bin/install.mjs
```

重启 Antigravity 并新开会话，在 Dashboard 会话页筛选 `agent=antigravity`。`agy` 可用 `/hooks` 查看已加载的 Hook。能够识别本地日志时会补齐助手回复和逐次 Token，工具参数与输出默认关闭。隔离 ACP 配置、采集开关和卸载方法见 [Antigravity 插件说明](packages/plugin-antigravity/README.md)。

### 3. 配置 magpie 等 OTLP 工具

打开 Dashboard **帮助中心 → OTLP 接入（magpie 等）**：`http://<服务地址>:3456/#/help/otlp`。页面会自动填入当前服务地址和 API Key，可直接复制。

magpie 中打开 **Settings → Observability**，按下表配置：

| 项目 | 填写内容 |
|------|----------|
| Collector | OTLP |
| OTLP endpoint | Runmark 服务根地址，例如 `http://<服务地址>:3456` |
| OTLP headers | `X-API-Key=<你的 API Key>` |
| OTLP export | On |
| Trace agent conversations | 建议 On |
| Request and response content | 需要查看提示词和回复时开启正文 |
| Export metrics | Off（当前不展示指标数据） |

其他工具若要求填写完整 Traces 地址，使用 `http://<服务地址>:3456/v1/traces`，选择 **OTLP/HTTP JSON** 编码，并配置 `X-API-Key` 请求头。当前不支持直接使用 Langfuse SDK 默认的 protobuf / Basic 配置。

配置后新产生一次调用，再到 Dashboard 会话页查看，并按工具上报的 Agent 名称筛选。可显示的内容取决于工具实际上报的数据。详细操作见[用户接入说明](packages/server/public/help/otlp.md)，协议说明见 [OTLP 文档](docs/otlp.md)。

## 项目实况看板

在 Runmark Server 0.2.58 或更新版本中，登录 Dashboard，打开「项目实况」，为已有会话上报的 Git 仓库生成看板。预览显示项目 Token 用量、美元和人民币费用、42 天开发节律、跨渠道模型统计，以及进行中、待验收、阻塞、已完成四列事项。

启用 Agent 自动运行并为「事项状态维护」配置模型后，看板可根据新对话自动建卡和更新状态。服务端每 5 分钟检查一次超时事项。进行中 90 分钟无新证据会转为待验收，待验收 30 分钟后会转为已完成。锁定卡片可改由人工控制状态。

点击「分享」可生成有效期 24 小时的只读链接。单条链接可通过[看板 API](skills/runmark/references/api-map.md)撤销。已启用的看板支持匿名预览，会展示项目名、用量和事项标题。公开的看板列表包含仓库标识。设置公开标题后，两种只读视图均使用该标题。停用看板会关闭两种视图并暂停自动跟进。

## 开发

```bash
bun install
bun test
```

常用入口：

- `packages/runmark`：品牌统一安装入口 `@runmarks/runmark`
- `packages/server`：Bun + Hono + SQLite 服务端和 Dashboard
- `packages/plugin-opencode`：OpenCode 插件
- `packages/plugin-codex`：Codex Hook 插件
- `packages/plugin-claude-compat`：Claude Code / CodeBuddy / WorkBuddy 的 Plugin Marketplace 安装包（按 `--runtime` 分产品；`npx` 幂等升级）
- `packages/plugin-grok`：Grok Build 用户级 Hooks 插件（`~/.grok/hooks`，Stop 读本地 session）
- `packages/plugin-antigravity`：Antigravity IDE、桌面 App 和 CLI 的共享 Hook 插件
- `packages/hook-cursor`：Cursor Hook
- `shared`：共享类型、定价和工具函数
- `skills/agent-tracker-setup` / `skills/agent-tracker-clients`：服务端部署 / 本机客户端安装 Skill

## License

[MIT](LICENSE)
