# Runmark 公网用量 Worker

该 Worker 将脱敏日桶和匿名事项流转存入 D1，用 Workers Static Assets 提供 Runmark 项目实况看板。页面资源从 `packages/server/public/projects/` 构建。部署需要一个已托管到 Cloudflare 的自定义域名，保留 `workers_dev: false`。

1. 从仓库根目录进入 `packages/public-stats-worker`，在已登录 Wrangler 的环境创建 D1：

   ```sh
   npx wrangler d1 create runmark-public-stats
   ```

2. 将返回的 `database_id` 填入 `wrangler.jsonc`，将 `routes` 里的 `stats.example.com` 改成自定义域名。应用迁移：

   ```sh
   npx wrangler d1 migrations apply runmark-public-stats --remote
   ```

3. 构建页面、部署 Worker，再输入独立的随机密钥：

   ```sh
   bun run build:assets
   npx wrangler deploy
   npx wrangler secret put INGEST_TOKEN
   ```

4. 在 Runmark 的「项目实况看板」打开目标项目的「公网发布」。填入 `https://stats.example.com/api/ingest` 和 `INGEST_TOKEN`，保存后点击「启用发布」。

公网根地址 `https://stats.example.com/` 直接展示看板，`/projects/` 也可访问。`GET /api/daily?days=90` 默认查询最近 90 个已结束日，最大 400 天。同步与停发见 [公网用量统计](../../docs/public-stats.md)。

部署配置可通过 `vars.SITE_TITLE` 设置站点标题。演示站可设置 `vars.DEMO_MODE` 为字符串 `true`，页面会标记演示数据。切换到正式数据时，换用空的生产 D1，再关闭演示标记。

Yuri 公网看板可设置 `vars.SITE_BRAND` 为 `yuri` 以启用官网风格的导航。

仓库根目录用 `bun test` 和 `bun run typecheck` 可测试、检查 Worker，无需安装 Wrangler。
