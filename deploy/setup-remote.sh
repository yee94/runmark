#!/usr/bin/env bash
# 在目标机器上执行：安装 Bun、依赖、systemd 服务
set -euo pipefail

APP_ROOT="/opt/agent-tracker"
ENV_FILE="$APP_ROOT/.env"
BUN_INSTALL="$HOME/.bun/bin/bun"

echo "==> Runmark remote setup ($APP_ROOT)"

if [[ ! -x "$BUN_INSTALL" ]]; then
  echo "==> Installing Bun..."
  curl -fsSL https://bun.sh/install | bash
fi

export PATH="$HOME/.bun/bin:$PATH"
bun --version

cd "$APP_ROOT"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "==> Creating $ENV_FILE"
  API_KEY="$(openssl rand -hex 24)"
  CURSOR_KEY="$(openssl rand -hex 32)"
  cp "$APP_ROOT/deploy/env.example" "$ENV_FILE"
  sed -i "s/^AGENT_TRACKER_API_KEY=CHANGE_ME/AGENT_TRACKER_API_KEY=$API_KEY/" "$ENV_FILE"
  sed -i "s/^AGENT_TRACKER_CURSOR_CRYPTO_KEY=CHANGE_ME_CURSOR_CRYPTO_KEY/AGENT_TRACKER_CURSOR_CRYPTO_KEY=$CURSOR_KEY/" "$ENV_FILE"
  echo "==> Generated AGENT_TRACKER_API_KEY (saved in $ENV_FILE)"
  echo "==> Generated AGENT_TRACKER_CURSOR_CRYPTO_KEY (for Cursor Session Token encryption)"
else
  echo "==> Reusing existing $ENV_FILE"
fi

mkdir -p "$APP_ROOT/packages/server/data"

echo "==> Installing dependencies..."
bun install --frozen-lockfile 2>/dev/null || bun install

echo "==> Initializing / migrating SQLite database..."
(
  cd "$APP_ROOT/packages/server"
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
  bun -e '
    import { loadConfig } from "./src/config";
    import { getDatabase } from "./src/db";
    const cfg = loadConfig();
    const db = getDatabase(cfg.dbPath);
    db.close();
    console.log(`DB ready: ${cfg.dbPath}`);
  '
)

echo "==> Installing systemd unit..."
cp "$APP_ROOT/deploy/agent-tracker.service" /etc/systemd/system/agent-tracker.service
systemctl daemon-reload
systemctl enable agent-tracker
systemctl restart agent-tracker

echo "==> Runmark Server 仅支持手动升级，升级前请先备份数据和配置。"

sleep 2
systemctl status agent-tracker --no-pager || true

PORT="$(grep '^AGENT_TRACKER_PORT=' "$ENV_FILE" | cut -d= -f2)"
API_KEY="$(grep '^AGENT_TRACKER_API_KEY=' "$ENV_FILE" | cut -d= -f2)"

echo ""
echo "==> Deploy complete"
echo "    Dashboard: http://$(hostname -I | awk '{print $1}'):${PORT}/"
echo "    Health:    http://$(hostname -I | awk '{print $1}'):${PORT}/health"
echo "    API Key:   ${API_KEY}"
echo ""
echo "OpenCode 插件 / Cursor Hook 共用配置（~/.config/agent-tracker/env）："
echo "    endpoint=\"http://<服务地址>:${PORT}\""
echo "    apiKey=\"${API_KEY}\""
echo ""
echo "Cursor Hook 初始化（本机执行一次）："
echo "    npx @runmarks/cursor-hooks init"
echo "    # 然后重启 Cursor IDE"
echo ""
echo "Cursor 账单对账（Dashboard 可选）："
echo "    登录 Dashboard → 顶栏「Cursor 账单」→ 粘贴 WorkosCursorSessionToken"
