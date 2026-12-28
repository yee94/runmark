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
  Runmark is a self-hosted telemetry service for AI coding workflows. It centralizes sessions from Cursor, OpenCode, Codex, Claude Code, and Antigravity into one dashboard, tracking tokens, costs, tool calls, deliverables, and cross-machine memory.
</p>

<p align="center">
  <a href="README_ZH.md">中文</a> · <a href="LICENSE">MIT License</a>
</p>

### Features

- **Multi-client collection**: Ingests sessions from Cursor, OpenCode, Codex, Claude Code, CodeBuddy, WorkBuddy, Grok Build, Antigravity, and OTLP tools like magpie.
- **Token and cost tracking**: Categorizes input, output, cache read/write, and reasoning tokens, aggregates identical models across providers, and tracks costs in USD and CNY over today, 24h, 7d, current month, or all-time windows.
- **Trace inspection**: Dense call-chain view for reviewing messages, LLM reasoning turns, and tool inputs/outputs within a single conversation.
- **Summaries and matter archives**: Distills deliverables from conversations into a matter board so you can track progress instead of digging through raw chat logs.
- **Live project boards**: Repository-level aggregation of token usage, costs, 42-day activity heatmaps, model breakdowns, and 4-stage matter workflow boards.
- **Layered persistent memory**: Cross-machine global and project-scoped storage for technical decisions, with optional named-Agent isolation, fast index lookup, and on-demand details (see [docs/memory.md](docs/memory.md)).
- **Cursor billing reconciliation**: Integrates with the Cursor Usage API to reconcile local traces against official billing records.
- **Open API and background agents**: Standard Ingest, Traces, and query endpoints with background agents for automated summaries and matter lifecycle tracking.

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

Deploy the server first, then install the client plugins on your development machines (or configure OTLP export). Per-client guides and troubleshooting are in the Dashboard help center at `http://<server-address>:3456/#/help`.

| Client Type | Getting Started |
|-------------|-----------------|
| Cursor / OpenCode / Codex / Claude Code / CodeBuddy / WorkBuddy / Grok Build | [Install clients](#2-install-clients) |
| Antigravity IDE / Desktop App / `agy` CLI | [Install from source](#antigravity) |
| magpie and other OTLP tools | [Configure magpie and OTLP tools](#3-configure-magpie-or-any-otlp-tool) (no plugin needed) |

### 1. Deploy the server

**Upgrading to 1.0.0?** Stop writes and back up your database, monthly files, and configuration first. Follow the [manual upgrade guide](docs/deployment.md). Packed storage is optional. Use `unpack` before giving a converted database to a 0.x server. [Storage guide](docs/packed-storage.md)

#### Option A: Deploy via an AI Agent (Recommended)

Paste this prompt into your agent (Cursor, OpenCode, Codex, etc.), with your target environment details:

```text
Please deploy Runmark server for me.

Target environment:
- Local machine / remote server (if remote, provide SSH command)

Follow skills/agent-tracker-setup/SKILL.md in this repository:
1. If remote, connect via SSH first
2. Run ./setup.sh --server
3. Verify the installation with curl on /health
4. Return the Dashboard URL, API Key, and help center link

Note: Deploy the server only. Do not install client plugins yet.
```

Skill reference: [skills/agent-tracker-setup/SKILL.md](skills/agent-tracker-setup/SKILL.md). For Docker deployments, image builds, volume mounts, and upgrades, see the [Docker deployment guide](docs/docker.md).

<details>
<summary><strong>Option B: Manual deployment and local development (expand)</strong></summary>

#### Server deployment

On your target server:

```bash
git clone https://github.com/yee94/runmark.git /opt/agent-tracker
cd /opt/agent-tracker
./setup.sh --server
```

The script checks prerequisites, installs dependencies, initializes SQLite, writes `.env`, registers a systemd service, and starts it. The terminal outputs your Dashboard URL and API Key. Verify:

```bash
curl http://<server-address>:3456/health
```

A `{"status":"ok",...}` response confirms the service is up.

#### Local development

```bash
git clone https://github.com/yee94/runmark.git
cd runmark
bun install
cd packages/server && bun dev
```

Dashboard runs at `http://localhost:3456/`. Rerunning `./setup.sh` will not overwrite existing configuration.

</details>

#### Server updates and database migrations

Restart the service after pulling new code or updating the package. On startup, missing columns and indexes are created automatically with `CREATE INDEX IF NOT EXISTS`, including composite indexes for session lists and traces. Existing historical records, tokens, and costs remain untouched. On larger databases, initial index creation may take a moment before `/health` responds.

Backups must include both the main database and monthly files. For optional storage conversion and rollback, see the [packed storage guide](docs/packed-storage.md).

### 2. Install clients

Once the server is running, install client plugins on your development machines using `@runmarks/runmark`.

#### Option A: Install via an AI Agent (Recommended)

Paste this prompt into your local agent:

```text
Please install Runmark client plugins on this machine.

Server settings:
- Dashboard / Ingest endpoint: http://<server-address>:3456
- API Key: <server API key>

Follow skills/agent-tracker-clients/SKILL.md:
1. List available clients and let me choose; do not default to all
2. Verify or create ~/.config/runmark/env with RUNMARK_ENDPOINT and RUNMARK_API_KEY
3. Run: npx @runmarks/runmark --clients <chosen clients>
4. Tell me which applications to restart and how to verify in the Dashboard
```

Skill reference: [skills/agent-tracker-clients/SKILL.md](skills/agent-tracker-clients/SKILL.md).

#### Option B: Manual configuration and installation

1. Write the configuration file (if it already exists, verify values without overwriting):

```bash
mkdir -p ~/.config/runmark
cat > ~/.config/runmark/env << 'EOF'
export RUNMARK_ENDPOINT="http://<server-address>:3456"
export RUNMARK_API_KEY="<server API key>"
EOF
```

2. Run the installer:

```bash
# Interactive mode: detects tools; running again pre-selects installed plugins for updates
npx @runmarks/runmark

# Update installed Runmark plugins non-interactively
npx @runmarks/runmark --clients installed

# Update installed plugins; if none installed, install all detected host tools
npx @runmarks/runmark --yes

# Install all or specific clients
npx @runmarks/runmark --clients all
npx @runmarks/runmark --clients cursor,codex,workbuddy

# Uninstall a specific plugin
npx @runmarks/runmark --clients codebuddy --uninstall
```

If `npx @runmarks/runmark` is not found, specify the package or run with bunx:

```bash
npx -p @runmarks/runmark runmark
bunx @runmarks/runmark
```

3. Restart clients: run `/reload-plugins` inside Claude Code, CodeBuddy, or WorkBuddy; start a new session in Grok Build; approve plugin hooks in Codex or Claude family apps if prompted.
4. Verify reporting: open Dashboard sessions and filter by `agent=cursor|opencode|codex|claude|codebuddy|workbuddy|grok`.

#### Antigravity

Supports macOS and Linux on Node.js 18+ with Runmark Server 0.2.55 or later (including 0.2.55). With `~/.config/runmark/env` configured, build and install from source while the npm release is pending:

```bash
bun install --frozen-lockfile
bun --filter @runmarks/antigravity-plugin build
node packages/plugin-antigravity/bin/install.mjs
```

Restart Antigravity and start a session, then check the Dashboard filtered by `agent=antigravity`. Use `/hooks` in the `agy` CLI to inspect active hooks. In the IDE and desktop app, assistant replies and per-turn token usage are populated only when recognized local transcript logs exist; tool arguments and outputs are off by default. See the [Antigravity plugin guide](packages/plugin-antigravity/README.md) for ACP profile isolation and setup details.

### 3. Configure magpie or any OTLP tool

Open the built-in guide at `http://<server-address>:3456/#/help/otlp`, which fills in your server address and API key.

In magpie, go to **Settings → Observability**:

| Setting | Value |
|---------|-------|
| Collector | OTLP |
| OTLP endpoint | Runmark server root address, e.g. `http://<server-address>:3456` |
| OTLP headers | `X-API-Key=<your API key>` |
| OTLP export | Enabled |
| Trace agent conversations | Recommended: Enabled |
| Request and response content | Enabled if you want to store prompts and completions |
| Export metrics | Disabled (metrics are not currently displayed) |

For tools requiring a full traces path, use `http://<server-address>:3456/v1/traces` with **OTLP/HTTP JSON** encoding and the `X-API-Key` header. Protobuf and Basic authentication are not supported.

Run a test prompt, then filter Dashboard sessions by the reported agent name. Detailed guides: [OTLP user guide](packages/server/public/help/otlp.md) and [OTLP protocol notes](docs/otlp.md).

## Live project boards

![Project board demo with sample usage and a card moving to review](docs/images/preview-project-board.gif)

Available on Runmark Server 0.2.58 or later. In the Dashboard, open **项目实况** (Live project boards) to create a board for any repository that has reported sessions. The board tracks total tokens, costs, a 42-day activity heatmap, model distribution across providers, and a 4-stage matter workflow board.

With background agents enabled and a model assigned to the Matter Workflow agent, new conversations on enabled boards can create cards and update their status. The server checks for inactivity every five minutes. In-progress cards move to review after 90 minutes without activity, and cards in review move to Done after 30 minutes without activity. Locked cards remain under manual control.

- Generate 24-hour read-only share links, revocable via the [Project Board API](skills/runmark/references/api-map.md).
- Active boards allow anonymous preview showing project name, usage, and matter titles; the public directory lists repository identifiers.
- Custom public titles replace original card titles in all read-only views.
- Disabling a board closes both read-only and anonymous views, pausing automated tracking.

### Publish a board to your own domain

From Server 0.2.61, deploy the [Cloudflare Worker](packages/public-stats-worker/README.md) with a dedicated D1 database and domain. In the Dashboard, open **公网发布** (Public publishing) for the project, save the Worker endpoint and ingest token, then enable publishing.

A live board publishes exact token totals, estimated costs, model names, hourly activity, and card titles. Set public titles before enabling sync if the original titles contain internal details. Stopping sync leaves the published data in D1. See the [public statistics guide](docs/public-stats.md) for the payload and cleanup steps.

## Reconciliation and history backfill

Open **对账中心** (Reconciliation) in the Dashboard to find sessions missing summaries or matter archives, inspect pricing gaps, and run backfill jobs in batches. To compare session history still stored on a client machine and re-ingest missing records, use the [runmark-backfill Skill](skills/runmark-backfill/SKILL.md). Start with its report and dry run.

## Sync between devices

Runmark servers can pair and exchange session history, memories, matters, and project board definitions. Set a private `RUNMARK_BRIDGE_DIR` on each server, then open **系统配置 → 跨机同步** (System configuration → Device sync). Pair only within the same trust group. Data can be forwarded through other paired devices. [Device sync guide](docs/bridge.md)

## Development

```bash
bun install
bun test
```

Core packages:

- `packages/runmark`: unified installer `@runmarks/runmark`
- `packages/server`: Bun + Hono + SQLite backend and Dashboard
- `packages/plugin-opencode`: OpenCode plugin
- `packages/plugin-codex`: Codex CLI hook plugin
- `packages/plugin-claude-compat`: Marketplace bundle for Claude Code, CodeBuddy, and WorkBuddy (`--runtime`)
- `packages/plugin-grok`: Grok Build user hooks (`~/.grok/hooks`, parses session files on Stop)
- `packages/plugin-antigravity`: Hook plugin for Antigravity IDE, desktop app, and CLI
- `packages/hook-cursor`: Cursor hook plugin
- `packages/shared`: shared types, pricing logic, and utilities
- `skills/agent-tracker-setup` & `skills/agent-tracker-clients`: deployment and client setup skills

## License

[MIT](LICENSE)
