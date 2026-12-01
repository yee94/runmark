公开页面使用 Cloudflare Worker 托管，访问自定义域名的根路径即可打开只读看板。Runmark 默认关闭公网同步，每项发布配置只同步对应看板的仓库。每个公开项目使用独立的域名、D1 和上报密钥。

## 1. 选择要发布的看板

在 Runmark 的「项目实况」管理页启用目标看板，打开预览核对仓库、统计和事项标题。标题含内部信息时，应先设置该事项的公开标题。

实时模式会公开精确 Token、估算费用、会话活动、累计指标、具体模型版本和 42 天小时热力图。事项沿用公开标题或原始标题，遮盖可识别的凭据，保留匿名 ID、状态和回放记录。事项正文、状态变更原因和对话证据留在 Runmark。

## 2. 部署 Cloudflare Worker

准备一个已托管到 Cloudflare 的域名，以及有权限管理该域名、Workers 和 D1 的账户。从 [Runmark 公开仓库](https://github.com/yee94/runmark) 下载源码，再执行以下命令。

```bash
cd packages/public-stats-worker
bunx wrangler@4 login
bunx wrangler@4 d1 create runmark-public-stats
```

编辑 `wrangler.jsonc`。将 `d1_databases` 中的 `database_id` 换成创建结果，若修改了库名，同时更新 `database_name`。保留 `DB` 绑定和 `migrations` 目录。将 `routes` 中的 `stats.example.com` 换成自己的子域名，保留 `custom_domain: true`、`workers_dev: false` 和 `preview_urls: false`。可在 `vars` 中设置 `SITE_TITLE`，正式站保持 `DEMO_MODE` 为字符串 `false`。

```bash
bunx wrangler@4 d1 migrations apply DB --remote
bun run build:assets
bunx wrangler@4 deploy
bunx wrangler@4 secret put INGEST_TOKEN
```

最后一条命令会提示输入密钥。使用独立随机密钥，可用 `openssl rand -hex 32` 生成。下一步在发布面板填写同一个值。

## 3. 在 Runmark 后台配置发布

1. 登录 Runmark，进入「项目实况看板」，在目标项目的行上选择「公网发布」。弹窗显示将要公开的仓库，发布范围随看板确定。
2. 填入 Worker 的完整上报地址，例如 `https://stats.example.com/api/ingest`，以及 `INGEST_TOKEN`。按需调整同步间隔，默认 10 分钟，`0.25` 分钟表示 15 秒。
3. 点击「保存配置」。可先通过项目行的「预览」核对用量和事项。首次保存后，点击「启用发布」才开始上报，无需重启 Runmark。

系统会将原先通过环境变量配置的看板和同步进度迁入后台。此后在同一个发布面板管理。保存新地址时需要输入该地址对应的密钥，再点击「启用发布」。

## 4. 验证和停发

- 在「公网发布」面板刷新状态，查看最近上报时间和同步错误。首次启用后，Runmark 会回填历史日统计并同步原版看板的五个区间。
- 打开 `https://stats.example.com/`，核对当前用量、区间切换、事项标题和回放。`/api/daily?days=90` 可查看已发布的日统计。
- 在发布面板点击「停止发布」即可停发，公开历史会保留。要下线页面，在 Cloudflare 移除自定义域名。要清除发布数据，在停发后清理专用 D1。
- 每个公网域名对应一个项目。发布另一个项目时，为它部署独立的 Worker、空 D1、自定义域名和密钥。
