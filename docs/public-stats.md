# 公网脱敏用量统计

Runmark 按北京时间聚合已结束的自然日，将脱敏日桶增量推到自定义域名。看板发布还可发送实时统计和事项流转。默认不发送。

```mermaid
flowchart LR
  subgraph 内网
    A[(Runmark SQLite)] --> B[按日汇总根会话、归并并取整]
    B --> C[比较已确认日桶摘要]
    C --> P[管理员预览]
  end
  subgraph 公网
    D[Cloudflare Worker] --> E[(D1 日桶)]
    E --> F[只读 API 与静态页面]
  end
  C -->|HTTPS / Bearer / 变化日期| D
  D -->|确认日期| C
```

## 日统计口径

只计 `parent_session_id IS NULL` 的会话，与内网每日统计的根会话口径一致；各范围都排除 `runmark` 与 `agent-*` 内部 Agent。仓库依据根会话，兼容 HTTPS、SSH 和 `git@host:path` remote 写法。

| 公开字段 | 含义 |
| --- | --- |
| `date` | 北京日期 `YYYY-MM-DD`，不含今天 |
| `family` | GPT、Claude、Gemini、Grok、DeepSeek、Kimi、Qwen、GLM、Doubao、Llama、Mistral 或「其他」 |
| `tokens` | 家族日 Token 合计，四舍五入到 1 万 |
| `turns` | 家族日 Turn 数，四舍五入到 10 |

模型先合并渠道，再识别家族。无法识别或单个家族占当天 Token 不到 2% 时，并入「其他」，合并之后才取整。公网累计值与占比从这些日桶导出，活跃天数按存在公开桶的日期计算。不会公开费用、小时粒度、原始模型、Provider、项目或仓库、标题、目录、主机、精确会话数。仅鉴权写入使用 `version`，公网读接口不返回版本或同步时间。

## 配置

公开项目在 Runmark 「项目实况看板」对应行的「公网发布」面板配置。保存地址和密钥后，再点「启用发布」。每个项目使用独立的 Worker、域名、密钥和 D1。

下列变量用于兼容既有部署。带看板 ID 的有效发布会连同回执迁入后台，之后由后台配置控制。无看板 ID 的日统计仍由环境变量控制。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `RUNMARK_PUBLIC_STATS_ENDPOINT` | 空 | 完整 HTTPS 地址，如 `https://stats.example.com/api/ingest`；使用内网机器可达的 Cloudflare 自定义域名 |
| `RUNMARK_PUBLIC_STATS_TOKEN` | 空 | 与 Worker 的 `INGEST_TOKEN` 相同的独立密钥 |
| `RUNMARK_PUBLIC_STATS_SCOPE` | `external` | 对指定仓库的主机额外限制。`external` 仅允许 `github.com`，`non-company` 排除常见内网域和 IP，`all` 允许任意仓库主机。三个选项均只发布指定仓库 |
| `RUNMARK_PUBLIC_STATS_REPOSITORIES` | 空 | 必须填写单个完整 remote，例如 `https://github.com/example/demo-project`。缺失、配置了多个或无法解析时停发，可在 `status` 查看 `invalid_repositories` |
| `RUNMARK_PUBLIC_STATS_BOARD_ID` | 空 | 已启用的项目实况看板 ID。事项同步要求同时配置该看板对应的单个仓库白名单 |
| `RUNMARK_PUBLIC_STATS_LIVE` | `false` | 设为 `true` 后发布原实况看板的五个统计区间，包括当天用量、费用、会话活动、具体模型版本和 42 天小时热力图，需配置看板 ID |
| `RUNMARK_PUBLIC_STATS_HISTORY_DAYS` | `90` | 回填与每周对账的窗口，3–400 天 |
| `RUNMARK_PUBLIC_STATS_INTERVAL_MINUTES` | `10` | 调度间隔，0.25–1440 分钟。实况看板可设为 `0.25`（15 秒） |

启用需要同时配置 HTTPS endpoint、token 和单个仓库。指定了看板 ID 时，看板仓库必须与配置一致。每个公网 D1 对应一个仓库。环境变量沿用 `RUNMARK_*` 优先、`AGENT_TRACKER_*` 兼容规则。

## 预览与启用

通过后台配置时，可在启用发布前打开该项目的看板预览。下面是环境变量模式的预览与启用步骤。

1. 保持 endpoint 为空，填入 token 和拟发布范围。启动或重启 Runmark，使用管理员 API Key 预览。即使 Dashboard 免登录，这两个接口也要求认证。预览事项时，Runmark 使用 token 生成一致的匿名 ID。

   ```sh
   curl -fsS -H "X-API-Key: $RUNMARK_API_KEY" \
     'http://localhost:3456/v1/public-stats/preview?days=90'
   curl -fsS -H "X-API-Key: $RUNMARK_API_KEY" \
     'http://localhost:3456/v1/public-stats/status'
   ```

   `preview` 返回候选 `dates`、实际出站格式的各批 `payloads` 和当前 `sync` 状态。`days` 可选，范围 1–400；省略时采用下一次调度的窗口。预览不发请求、不写状态，正式同步的版本按当时状态重新计算。
2. 按 [Worker 部署说明](../packages/public-stats-worker/README.md) 创建 D1、设置密钥并绑定域名，再为 Runmark 配置 endpoint 和 token。
3. 重启 Runmark；从 `/v1/public-stats/status` 查看确认日期数、最后成功时间与最近错误。公网 `/` 展示页面，`/api/daily?days=90` 与 `/api/summary` 提供只读数据。

Worker 的部署更新页面和接收接口。Runmark 服务器发布后，通过部署环境配置 endpoint、仓库白名单与密钥，服务启动后自动回填并继续增量同步。官网可以在现有页面中添加指向公开站点的链接，数据更新无需触发官网构建。

公网页面复用 `/projects/` 看板。实时模式发布五个区间的精确用量、估算费用、会话活动、模型名称和 42 天小时热力图，只统计归属同一仓库的会话。事项优先使用公开标题，其次使用原始标题。管理员可通过看板事项 API 的 `public_title` 字段设置公开标题。遮盖规则处理可识别的凭据，发布前仍需核对标题内容。快照保留分钟级时间与匿名 ID，最多 120 张卡片、40 条推进记录。事项正文、状态变更原因和对话证据不随快照发送。 [看板 API](../skills/runmark/openapi.yaml)

## 本地联调

使用临时 Runmark 数据库和 Wrangler 本地 D1。先在 Worker 目录运行 `bun run build:assets` 和 `bunx wrangler@4 d1 migrations apply DB --local`，在同目录的 `.dev.vars` 中配置一个测试用 `INGEST_TOKEN`，再用 `bunx wrangler@4 dev --local-protocol https` 启动。可以通过 `--https-key-path` 和 `--https-cert-path` 使用本地证书，并通过 `NODE_EXTRA_CA_CERTS` 将其加入 Runmark 进程的信任列表。两边使用同一测试密钥，Runmark endpoint 指向 Wrangler 的 HTTPS 地址和 `/api/ingest`。

通过 Runmark 的 `/v1/ingest` 写入已结束日期的测试会话和 Turn。启动后的首次同步约在 30 秒后触发。需要观察后续增量时，可将 `RUNMARK_PUBLIC_STATS_INTERVAL_MINUTES` 设为 `1`，继续写入历史日期的测试 Turn，再核对预览、同步状态和 Worker 的 `/api/daily`。

## 增量同步

- 首次启用、每次进程启动及其后每隔七天对账 `historyDays`，其余轮次重算最近三个已结束日。对账中途失败会从下一轮继续；已确认且未变化的日期不再发送。
- 整日按固定家族顺序取整后计算 SHA-256，只有摘要变化才发送。已发布日失去所有可公开记录时，发送 `families: []`。每批最多 31 天，版本单调递增。
- Worker 在 D1 事务里整日覆盖，只接受更高版本。Runmark 仅在收到 2xx 且收到对应日期的确认后写入 `public_stats_sync`。发送前将待确认的日期和版本记入 `public_stats_pending`，进程重启、超时或回执丢失后仍可重算这些日期，即使它们已离开常规三日窗口。一个 D1 只接收一个 Runmark 实例的同步。

## 停发与清理

1. 在对应项目的「公网发布」面板点击「停止发布」。仅用环境变量发布日统计时，移除 Runmark 进程的 endpoint 或 token（包括其 `AGENT_TRACKER_*` 别名）并重启。停发会保留公网历史。
2. 要下线展示，可在 Cloudflare 移除自定义域名。要清除数据，先停发，再清理 D1 的 `daily_usage`、`day_versions`、`public_board_workflow` 和 `public_board_metrics` 或删除专用 D1。已缓存响应会在缓存过期后消失，也可在 Cloudflare 手动清理缓存。
3. 使用新域名和空 D1 时，保存新地址并启用发布即可回填。沿用原地址重建 D1 时，停发后只清理内网 `public_stats_sync` 和 `public_stats_pending` 中对应发布地址的回执。后台发布的回执键前缀为 `publication:<看板 ID>:<上报地址的 SHA-256>:`，环境变量日统计使用无前缀的日期键。更换项目时使用该项目专用的 Worker、域名、空 D1 和发布密钥。
