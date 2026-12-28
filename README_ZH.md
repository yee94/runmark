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
  Runmark 是自托管的 AI 编码会话遥测服务。集中采集各机器上的 Cursor、OpenCode、Codex、Claude Code、Antigravity 等会话，统一统计 Token 与费用，提供调用链追溯、交付事项流转与跨机器长期记忆。
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="LICENSE">MIT License</a>
</p>

### 功能概览

- **全客户端采集**：汇总 Cursor、OpenCode、Codex、Claude Code、CodeBuddy、WorkBuddy、Grok Build、Antigravity，以及 magpie 等 OTLP 工具上报的会话。
- **Token 与费用分析**：细分输入、输出、缓存读写和推理 Token，跨服务商合并同名模型统计，支持 USD 与 CNY，可按今天、24 小时、7 天、当月或全量查看。
- **调用链追溯**：密集 Trace 视图，完整回溯单次会话的消息上下文、LLM 推理轮次（Turn）与工具调用输入输出。
- **事项与总结归档**：自动提炼每次会话的工作成果，按事项看板跟踪交付，不必在原始长对话中翻找进度。
- **项目实况看板**：按 Git 仓库聚合用量、费用、42 天活跃度热力图与事项流转，支持 24 小时只读分享与匿名预览。
- **分层长期记忆**：全局与项目决策跨机器共享，支持 Agent 专属隔离，短索引检索、按需读取详情（见 [docs/memory.md](docs/memory.md)）。
- **Cursor 账单核对**：接入 Cursor Usage API，对比本地遥测与官方账单用量。
- **开放 API 与后台任务**：提供 Ingest、Traces 和查询接口，支持定时或事件驱动的自动总结与事项维护。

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
      <br /><sub>事项归档</sub>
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

先部署服务端，再在各开发机安装客户端插件或配置 OTLP 工具。各客户端详细配置与排障见 Dashboard 帮助中心：`http://<服务地址>:3456/#/help`。

| 客户端类别 | 接入入口 |
|------------|----------|
| Cursor / OpenCode / Codex / Claude Code / CodeBuddy / WorkBuddy / Grok Build | [本机安装客户端](#2-本机安装客户端) |
| Antigravity IDE / 桌面 App / `agy` CLI | [从源码安装](#antigravity) |
| magpie 及其他 OTLP 工具 | [配置 magpie 等 OTLP 工具](#3-配置-magpie-等-otlp-工具)（无需安装插件） |

### 1. 部署服务端

**升级到 1.0.0 时请手动安装。** 先停写并备份数据库、月库和配置，再按[升级说明](docs/deployment.md)切换版本。分块存储可单独启用，已转换的库降级到 0.x 前须先执行 `unpack`。 [分块存储说明](docs/packed-storage.md)

#### 方式一：交由 AI 代理部署（推荐）

将以下提示词发给本地 Agent（Cursor、OpenCode、Codex 等），替换目标环境连接信息：

```text
请帮我部署 Runmark 服务端。

目标环境：
- 本机 / 远程服务器（若为远程，给出 SSH 命令）

严格遵循仓库内 skills/agent-tracker-setup/SKILL.md：
1. 远程机器先 SSH 连上
2. 执行 ./setup.sh --server
3. 用 curl 检查 /health 接口
4. 返回 Dashboard 地址、API Key 和帮助中心链接

注意：仅部署服务端，不要在当前机器装客户端插件。
```

Skill：[skills/agent-tracker-setup/SKILL.md](skills/agent-tracker-setup/SKILL.md)。Docker 部署参数、挂载与升级说明见 [Docker 部署指南](docs/docker.md)。

<details>
<summary><strong>方式二：手动部署与本地运行（展开）</strong></summary>

#### 服务端部署

在目标服务器执行：

```bash
git clone https://github.com/yee94/runmark.git /opt/agent-tracker
cd /opt/agent-tracker
./setup.sh --server
```

脚本自动检查环境、安装依赖、初始化 SQLite、生成 `.env`、注册 systemd 服务并启动。终端输出 Dashboard 地址和 API Key。验证服务：

```bash
curl http://<服务地址>:3456/health
```

返回 `{"status":"ok",...}` 即表示成功。

#### 本地开发

```bash
git clone https://github.com/yee94/runmark.git
cd runmark
bun install
cd packages/server && bun dev
```

本地访问：`http://localhost:3456/`。重复执行 `./setup.sh` 不会覆盖已有配置。

</details>

#### 服务端更新与数据库迁移

拉取新代码或更新安装包后，重启服务即可自动完成迁移。启动时会通过 `CREATE INDEX IF NOT EXISTS` 自动补齐缺失字段和会话列表、调用链所需的复合索引，不修改已有历史记录、费用和 Token。数据量较大时初次建索引需稍等片刻，待健康检查恢复即可。

备份须同时包含主库和月库。分块转换、增量备份和回退步骤见[分块存储说明](docs/packed-storage.md)。

### 2. 本机安装客户端

服务端运行后，在开发机安装插件。统一入口为 `@runmarks/runmark`。

#### 方式一：交由 AI 代理安装（推荐）

将以下提示词发给开发机上的 Agent：

```text
请帮我在本机安装 Runmark 客户端插件。

服务端配置：
- Dashboard / 上报地址：http://<服务地址>:3456
- API Key：<服务端 API Key>

严格遵循 skills/agent-tracker-clients/SKILL.md：
1. 列出当前机器适用的客户端供我选择，不要默认装全部
2. 写入或核对 ~/.config/runmark/env（配置 RUNMARK_ENDPOINT 和 RUNMARK_API_KEY）
3. 执行安装：npx @runmarks/runmark --clients <选定客户端>
4. 告知需重启的应用和 Dashboard 验证方式
```

Skill：[skills/agent-tracker-clients/SKILL.md](skills/agent-tracker-clients/SKILL.md)。

#### 方式二：手动配置与安装

1. 写入配置文件（若已存在，核对即可，勿覆盖）：

```bash
mkdir -p ~/.config/runmark
cat > ~/.config/runmark/env << 'EOF'
export RUNMARK_ENDPOINT="http://<服务地址>:3456"
export RUNMARK_API_KEY="<服务端 API Key>"
EOF
```

2. 运行统一安装器：

```bash
# 交互式安装：自动探测本机工具；已装环境再次运行会自动勾选已装项并更新
npx @runmarks/runmark

# 仅更新已装客户端（非交互）
npx @runmarks/runmark --clients installed

# 自动更新；若本机未装任何客户端，则直接安装探测到的宿主工具
npx @runmarks/runmark --yes

# 安装全部或指定客户端
npx @runmarks/runmark --clients all
npx @runmarks/runmark --clients cursor,codex,workbuddy

# 卸载指定插件
npx @runmarks/runmark --clients codebuddy --uninstall
```

若 `npx @runmarks/runmark` 提示找不到命令，可指定包名或用 bunx：

```bash
npx -p @runmarks/runmark runmark
bunx @runmarks/runmark
```

3. 重启客户端：Claude Code、CodeBuddy、WorkBuddy 在对话中输入 `/reload-plugins` 刷新；Grok Build 新开会话；Codex 与 Claude 系列若弹出信任提示，在应用内选择信任。
4. 打开 Dashboard 会话页，筛选 `agent=cursor|opencode|codex|claude|codebuddy|workbuddy|grok` 核实上报。

#### Antigravity

支持 macOS 和 Linux，Node.js 18+，需 Runmark Server 0.2.55 及以上（含本版本）。配置好 `~/.config/runmark/env` 后，在 npm 正式发版前从源码构建安装：

```bash
bun install --frozen-lockfile
bun --filter @runmarks/antigravity-plugin build
node packages/plugin-antigravity/bin/install.mjs
```

重启 Antigravity 并新开会话，在 Dashboard 会话列表筛选 `agent=antigravity` 查看。`agy` 可运行 `/hooks` 查看加载状态。在 IDE 与桌面 App 端，仅当识别到本地 transcript 日志时才会补齐助手回复与每轮 Token；工具参数与输出默认关闭。ACP 隔离与配置见 [Antigravity 插件文档](packages/plugin-antigravity/README.md)。

### 3. 配置 magpie 等 OTLP 工具

访问 Dashboard 内置指引：`http://<服务地址>:3456/#/help/otlp`，该页面已填入当前服务地址与 API Key。

在 magpie 打开 **Settings → Observability** 填写：

| 配置项 | 填写值 |
|--------|--------|
| Collector | OTLP |
| OTLP endpoint | Runmark 根地址，如 `http://<服务地址>:3456` |
| OTLP headers | `X-API-Key=<你的 API Key>` |
| OTLP export | 开启 |
| Trace agent conversations | 建议开启 |
| Request and response content | 需记录提示词和回复正文时开启 |
| Export metrics | 关闭（暂不展示指标） |

其他 OTLP 工具若需完整 Trace 路径，填 `http://<服务地址>:3456/v1/traces`，编码选 **OTLP/HTTP JSON**，并附带 `X-API-Key` 请求头（不支持 protobuf 与 Basic 鉴权）。

发起一次新调用后，在 Dashboard 会话列表按 Agent 名称筛选查看。详细说明见 [OTLP 用户手册](packages/server/public/help/otlp.md) 与 [OTLP 技术文档](docs/otlp.md)。

## 项目实况看板

![项目实况看板演示，动图中的用量和事项均为示例](docs/images/preview-project-board.gif)

Runmark Server 0.2.58 及以上版本支持。登录 Dashboard 进入「项目实况」，可为已有上报的 Git 仓库创建看板，聚合 Token 用量、费用、42 天开发节律热力图、跨服务商模型统计与四列事项。

启用 Agent 自动运行并为「事项状态维护」配置模型后，已启用的看板可根据新对话建卡或更新状态。服务端每 5 分钟检查一次。进行中 90 分钟无新活动转为待验收，待验收 30 分钟无新活动转为已完成。锁定后由人工调整状态。

- 支持生成 24 小时只读分享链接，可通过 [看板 API](skills/runmark/references/api-map.md) 撤销。
- 开启看板支持匿名预览，展示项目名、累计用量与事项标题；公开列表含仓库标识。
- 可配置事项公开标题，在所有只读与匿名视图中替代原始标题。
- 停用看板立刻关闭只读分享与匿名预览，并暂停自动跟进。

### 发布到自己的域名

从服务端 0.2.61 起，可用 [Cloudflare Worker](packages/public-stats-worker/README.md) 和专用 D1 在自定义域名上展示看板。部署后，在「项目实况」中打开对应项目的「公网发布」，保存 Worker 地址和上报密钥，再启用发布。

实时看板会公开精确 Token、估算费用、模型名称、小时活跃度和事项标题。原标题含内部信息时，启用前先设置公开标题。停止同步后，已发布的数据仍保存在 D1。字段和清理步骤见[公网用量说明](docs/public-stats.md)。

## 对账与历史补报

在 Dashboard 打开「对账中心」，可以查看摘要和事项归档缺口、检查定价盲区，再按批补账。若会话仍保存在本机客户端，可用 [runmark-backfill Skill](skills/runmark-backfill/SKILL.md) 先生成对账报告并试跑，再补报缺失记录。

## 跨机同步

Runmark 实例可配对，同步会话、记忆、事项和项目看板定义。在每台服务上设置私有 `RUNMARK_BRIDGE_DIR`，再打开「系统配置 → 跨机同步」。只连接同一信任范围内的设备，已配对设备之间可以转发数据。 [跨机同步说明](docs/bridge.md)

## 开发

```bash
bun install
bun test
```

核心包：

- `packages/runmark`：统一安装入口 `@runmarks/runmark`
- `packages/server`：Bun + Hono + SQLite 服务端与 Dashboard
- `packages/plugin-opencode`：OpenCode 插件
- `packages/plugin-codex`：Codex 命令行 Hook 插件
- `packages/plugin-claude-compat`：Claude Code / CodeBuddy / WorkBuddy 插件（`--runtime` 区分平台）
- `packages/plugin-grok`：Grok Build 用户级 Hooks 插件（`~/.grok/hooks`，Stop 阶段解析会话）
- `packages/plugin-antigravity`：Antigravity IDE / 桌面端 / CLI 的 Hook 插件
- `packages/hook-cursor`：Cursor Hook 插件
- `packages/shared`：跨包共享类型、计价逻辑与工具函数
- `skills/agent-tracker-setup` 与 `skills/agent-tracker-clients`：服务端部署与客户端安装 Skill

## License

[MIT](LICENSE)
