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
  <strong>Runmark</strong> — Centralize every AI coding conversation — from Codex on one machine, Claude Code on another — into a single place for analysis, search, and cost insight.
</p>

<p align="center">
  <a href="README_ZH.md">中文</a> · <a href="LICENSE">MIT License</a>
</p>

### ✨ Features

- 📡 **Unified collection & review** — Review usage, costs, and conversations from Cursor, OpenCode, Codex, Claude Code, CodeBuddy, WorkBuddy, Grok Build, and Antigravity in one place.
- 📝 **AI-powered summaries** — Automatically summarizes your AI conversations, so you can quickly see what was done and keep handoff notes up to date.
- 🔗 **Open API & SDK** — Standard ingest and query APIs let you plug Runmark into any agent or automation workflow.
- 📊 **Usage & cost insight** — Aggregates tokens, cost, model, and client distribution over today / this week / this month windows, so you always know where the money goes.
- 📋 **Matter archive** — Persists work outcomes and handoff-able items across sessions. Focus on "what was done" instead of scrolling through sessions.
- 📈 **Live project boards** — Track repository-level Token usage, USD/CNY costs, model distribution, activity, and work in progress. [Set up and share a project board](#live-project-boards).
- 🧠 **Layered memory** — Keep preferences and decisions per global / project scope, shared across machines, with optional named-Agent memories. A short index for discovery, details read on demand; see [Memory](docs/memory.md).
- 🔍 **Call-chain tracing** — A dense trace view that walks back through the messages, reasoning turns, and tool calls of a single conversation.
- 💰 **Cursor billing sync** — Integrates the Cursor Usage API and reconciles it against local telemetry for an official billing perspective.
- 🤖 **Configurable agents** — Custom triggers (throttle on new conversations, scheduled CRON) run background jobs like summary and archiving automatically.
- 🚀 **One-command deploy** — `setup.sh` handles service install, auth, and client configuration; the Dashboard ships a built-in help center.

<table align="center" width="100%">
  <tr>
    <td width="25%" align="center" valign="top">
      <img src="docs/images/preview-overview.jpg" alt="Overview" width="100%" />
      <br /><sub>Overview</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="docs/images/preview-session-list.jpg" alt="Session list" width="100%" />
      <br /><sub>Session list</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="docs/images/preview-session-summary.jpg" alt="Session summary" width="100%" />
      <br /><sub>Session summary</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="docs/images/preview-matter.jpg" alt="Matter archive" width="100%" />
      <br /><sub>Matter archive</sub>
    </td>
  </tr>
</table>

## Architecture

```text
[Cursor Hook]        ─┐
[OpenCode Plugin]    ─┤
[Codex Hook Plugin]  ─┤
[Claude Code Plugin] ─┼─ POST /v1/ingest ─▶ [Runmark Server] ─▶ [Dashboard]
[CodeBuddy Plugin]   ─┤
[WorkBuddy Plugin]   ─┤
[Grok Build Hooks]   ─┘
[magpie / OTLP tool] ── POST /v1/traces ─▶ [Runmark Server]
```

## Quick Start

Two steps: **deploy the server first**, then **install the client plugins** on each machine, or point an OTLP tool such as magpie at the server. Per-product instructions and troubleshooting live in the Dashboard help center: `http://<server-address>:3456/#/help`.

| Path | Where to start |
|------|----------------|
| Cursor / OpenCode / Codex / Claude Code / CodeBuddy / WorkBuddy / Grok Build | [Install clients](#2-install-clients) |
| Antigravity IDE / desktop app / `agy` CLI | [Install from source](#antigravity) |
| magpie / OTLP tools | [Configure magpie and other OTLP tools](#3-configure-magpie-or-any-otlp-tool) — no Runmark plugin needed |

### 1. Deploy the server

#### Recommended: let an AI do it for you

Paste the prompt below into Cursor / OpenCode / Codex (or any agent), filling in your SSH command or local path:

```text
Please deploy Runmark for me.

Target environment:
- This machine / remote server (if remote, give the SSH connection command)

Strictly follow skills/agent-tracker-setup/SKILL.md in this repo:
1. If remote, SSH into the target machine first
2. Run ./setup.sh --server per the "Server deployment" section
3. Verify /health with curl
4. Report back the Dashboard URL, API Key, and help center URL

Do not install client plugins on this machine; after deployment point me to the Dashboard help center or the README "Install clients" section.
```

Skill: [skills/agent-tracker-setup/SKILL.md](skills/agent-tracker-setup/SKILL.md)

Docker deployment is also supported. Image build, volumes, env vars, and upgrade flow: see [Docker deployment guide](docs/docker.md).

<details>
<summary><strong>Manual server deployment (expand)</strong></summary>

#### Deploy the service

On the target machine:

```bash
git clone https://github.com/yee94/runmark.git /opt/agent-tracker
cd /opt/agent-tracker
./setup.sh --server
```

`--server` performs: preflight checks → install dependencies → init SQLite → generate `.env` → register systemd → start the service.

The terminal prints the **Dashboard URL** and **API Key** (which also acts as the login password). Verify:

```bash
curl http://<server-address>:3456/health
```

A `{"status":"ok",...}` response means it works.

#### Local development

```bash
git clone https://github.com/yee94/runmark.git
cd runmark
./setup.sh
```

Or manually:

```bash
bun install
cd packages/server
bun dev
```

Dashboard: `http://localhost:3456/`. The script is idempotent — rerunning never overwrites existing config.

</details>

#### Server updates and database migrations

After updating the server code or package, restart the service to migrate the existing database automatically; no manual SQL is required. Startup adds missing columns and indexes with `CREATE INDEX IF NOT EXISTS`, including the four composite indexes used by session lists and details. Repeated startup is safe. The performance upgrade does not change historical records, costs, or usage. Building indexes on a large database may extend the first startup; wait for the health check to recover.

Monthly large-payload storage requires the updated external updater for automatic migration; replacing only the server package does not update that script. Direct deployments can migrate explicitly. Back up the main database and its monthly files together, and inline all payloads before downgrading to an older server. See the [storage and rollback guide](docs/monthly-sqlite-storage.md).

### 2. Install clients

Once the server is up, install the plugins on each machine: Cursor / OpenCode / Codex / Claude Code / CodeBuddy / WorkBuddy / Grok Build. The unified entry point is the `@runmarks/runmark` package.

#### Option A: let an AI read the Skill (recommended)

Paste this prompt into your local agent (Cursor / OpenCode / Codex etc.), filling in your Dashboard address and API Key:

```text
Please install the Runmark client plugins on this machine.

Server:
- Dashboard / endpoint: http://<server-address>:3456
- API Key: <server API key>

Strictly follow skills/agent-tracker-clients/SKILL.md in this repo:
1. List the available clients (Cursor / OpenCode / Codex / Claude Code / CodeBuddy / WorkBuddy / Grok Build) and let me pick; do not default to all
2. Write or verify ~/.config/runmark/env (RUNMARK_ENDPOINT + RUNMARK_API_KEY)
3. Install via the unified entry: npx @runmarks/runmark --clients <my selection>
4. Tell me which clients need a restart and how to verify on the Dashboard
```

Skill: [skills/agent-tracker-clients/SKILL.md](skills/agent-tracker-clients/SKILL.md)

#### Option B: manual install

1. Write the unified config (required for new installs; if the file exists, verify — don't blindly overwrite):

```bash
mkdir -p ~/.config/runmark
cat > ~/.config/runmark/env << 'EOF'
export RUNMARK_ENDPOINT="http://<server-address>:3456"
export RUNMARK_API_KEY="<server API key>"
EOF
```

2. Install with the brand package:

```bash
# Interactive install (recommended): auto-detects; rerunning preselects and updates installed clients
npx @runmarks/runmark

# Update only installed Runmark clients (non-interactive)
npx @runmarks/runmark --clients installed
# or: npx @runmarks/runmark --yes

# Install everything / on demand
npx @runmarks/runmark --clients all
npx @runmarks/runmark --clients cursor,codex,workbuddy

# Uninstall example
npx @runmarks/runmark --clients codebuddy --uninstall
```

If `npx @runmarks/runmark` reports `command not found`, use:

```bash
npx -p @runmarks/runmark runmark
# or: bunx @runmarks/runmark
```

3. **Restart** the installed clients (Claude / CodeBuddy / WorkBuddy support `/reload-plugins`; Grok Build just needs a new session). If Codex / Claude-family prompts for trust, review and trust the Runmark plugin hooks in the app.

4. Open the Dashboard sessions page and confirm `agent=cursor|opencode|codex|claude|codebuddy|workbuddy|grok`.

Available clients: `cursor` · `opencode` · `codex` · `claude` · `codebuddy` · `workbuddy` · `grok` · `all` · `installed` · `detected`. With no arguments it auto-detects and prompts interactively (preselecting and updating what's already installed).

#### Antigravity

Antigravity support requires macOS or Linux, Node.js 18+, and Runmark Server 0.2.55 or later. Configure `~/.config/runmark/env` as above, then run these commands from the repository root while the npm release is pending:

```bash
bun install --frozen-lockfile
bun --filter @runmarks/antigravity-plugin build
node packages/plugin-antigravity/bin/install.mjs
```

Restart Antigravity, start a new conversation, and filter the Dashboard sessions by `agent=antigravity`. The `agy` CLI can also show the loaded hooks with `/hooks`. Recognized local transcripts supply replies and per-request Token usage. Tool arguments and output are off by default. See the [Antigravity plugin guide](packages/plugin-antigravity/README.md) for isolated ACP profiles, collection controls, and removal.

### 3. Configure magpie or any OTLP tool

Open **Dashboard → Help center → OTLP ingestion (magpie and others)**: `http://<server-address>:3456/#/help/otlp`. The page fills in the current server address and API key for you.

In magpie, open **Settings → Observability** and configure:

| Field | Value |
|-------|-------|
| Collector | OTLP |
| OTLP endpoint | Runmark root address, e.g. `http://<server-address>:3456` |
| OTLP headers | `X-API-Key=<your API key>` |
| OTLP export | On |
| Trace agent conversations | Recommended: On |
| Request and response content | On if you want prompts and replies |
| Export metrics | Off (metrics are not shown yet) |

Other tools that need a full Traces URL use `http://<server-address>:3456/v1/traces`, pick the **OTLP/HTTP JSON** encoding, and send the `X-API-Key` header. The default Langfuse SDK setup (protobuf / Basic auth) is not supported.

After one new call, open the Dashboard sessions page and filter by the agent name reported by the tool. What you see depends on what the tool actually reports. See the [user guide](packages/server/public/help/otlp.md) and the [protocol notes](docs/otlp.md).

## Live project boards

On Runmark Server 0.2.58 or later, sign in to the Dashboard, open **项目实况** (Live project boards), and generate a board for a repository already reported by a client. The preview shows Token usage, USD and CNY costs, a 42-day activity heatmap, model totals grouped across providers, and four matter stages (In progress, In review, Blocked, and Done).

With automatic Agent runs enabled and a model configured for the **事项状态维护** (Matter Workflow) agent, new conversations on enabled boards can create cards and update their stages. The server checks for stale cards every five minutes. Cards in progress move to review after 90 minutes without new evidence, and cards in review move to Done after 30 minutes. Lock a card to keep its stage under manual control.

Use **分享** (Share) to create a 24-hour read-only link. Individual links can be revoked through the [project board API](skills/runmark/references/api-map.md). Enabled boards also have an anonymous preview that shows the project name, usage, and card titles. The public board list includes the repository identifier. A public card title overrides the original title in both read-only views. Disable a board to close both views and pause automatic tracking.

## Development

```bash
bun install
bun test
```

Key packages:

- `packages/runmark` — unified install entry point `@runmarks/runmark`
- `packages/server` — Bun + Hono + SQLite server and Dashboard
- `packages/plugin-opencode` — OpenCode plugin
- `packages/plugin-codex` — Codex hook plugin
- `packages/plugin-claude-compat` — Plugin Marketplace package for Claude Code / CodeBuddy / WorkBuddy (product selected via `--runtime`; idempotent `npx` upgrades)
- `packages/plugin-grok` — Grok Build user-level hooks plugin (`~/.grok/hooks`, reads local sessions on Stop)
- `packages/plugin-antigravity` — shared hooks for Antigravity IDE, desktop app, and CLI
- `packages/hook-cursor` — Cursor hook
- `shared` — shared types, pricing, and utilities
- `skills/agent-tracker-setup` / `skills/agent-tracker-clients` — server deploy / client install skills

## License

[MIT](LICENSE)
