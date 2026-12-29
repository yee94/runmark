# Changelog

## Unreleased

## 1.0.4 (Server) - 2026-12-29

**Security update.** Follow the [manual upgrade guide](https://github.com/yee94/runmark/blob/server-v1.0.4/docs/deployment.md).

- Restrict Help Center setup credentials to administrators and prevent caching of the response.
- If your previous deployment was accessible to untrusted users, rotate the primary API key after upgrading and update your clients.

## 1.0.3 (Server) - 2026-12-28

**Upgrade manually.** Back up the database, monthly files and device state. Pause sync and upgrade all paired devices before resuming. [Upgrade guide](https://github.com/yee94/runmark/blob/server-v1.0.3/docs/deployment.md)

- Scope automatic conversation jobs to messages collected by the local server. Manual summaries and backfill can still use synchronized history.
- Sync memory consolidation snapshots and preserve explicit forget and restore decisions when offline edits arrive concurrently.
- Use peer protocol 4 while retaining existing scan cursors.

## 1.0.2 (Server) - 2026-12-28

**Upgrade manually.** Pause synchronization and writes, then back up the database, monthly files, and device state. [Upgrade guide](https://github.com/yee94/runmark/blob/server-v1.0.2/docs/deployment.md)

- Repair historical sessions with missing IDs during peer startup and reject new events without a session ID.
- Show per-device scan progress, transfer rates and estimated remaining time.
- Preserve direct links to providers, Cursor billing, individual devices and advanced settings. Add `RUNMARK_LISTEN_HOST` for deployments that need an explicit bind address.

## 1.0.0 (Server) - 2026-12-28

**Upgrade manually.** Back up the database, monthly files, and configuration before switching versions. Follow the [upgrade guide](https://github.com/yee94/runmark/blob/server-v1.0.0/docs/deployment.md).

- Add optional packed SQLite storage, incremental backups, and an index for history search. Existing databases remain usable without a storage conversion.
- Add opt-in device pairing and peer synchronization for sessions, memories, matters, and project board definitions.
- Keep release checks in the Dashboard. Install the release archive or switch Docker image versions manually.

## 0.2.71 (Server) - 2026-12-23

- Redesign the Dashboard overview and sidebar, add memory graph, globe and word-cloud views, and place the update action in the sidebar footer.
- Add the reconciliation page for summary and matter coverage, pricing gaps and batch jobs. The `runmark-backfill` Skill can compare local history and re-ingest missing sessions without triggering background agents by default.
- Reduce database work for session lists, project boards, public snapshots and ingest on large installations.
- Harden SQLite upgrades and rollback. Compatible upgrades can switch code without full database maintenance. Failures during online migration preserve the live database.
- Tighten automatic memory extraction, reserve space for global memory in the index, and protect agent run details and backfill endpoints with Dashboard authentication.

## 0.2.61 (Server) - 2026-12-01

- Publish individual project boards to Cloudflare Workers and D1. Manage the destination, credential, sync interval and status from the Dashboard.
- Limit public metrics to the selected repository, including a separate repository check for child sessions. Send anonymous workflow events and mask recognized credentials in displayed titles.
- Ship a read-only public board, a deployment guide, and a preview endpoint for aggregate usage.

## 0.2.60 (Server) - 2026-11-30

- Use a white GPT model icon on a transparent background in the Dashboard.

## 0.2.59 (Server) - 2026-11-30

- Give the GPT model icon a white background for legibility in the dark Dashboard.

## 0.2.58 (Server) - 2026-11-30

- Add opt-in repository-level live boards with Token usage, USD/CNY costs, a 42-day activity heatmap, and model totals grouped across providers.
- Track matters in four stages with conversation-based updates, manual locks, and background timeout transitions. Keep preview and share requests read-only and require authentication for board management.
- Add expiring, revocable read-only board links and public titles for cards.
- Accept Antigravity telemetry, including repeated prompts, per-request Token counts and late-arriving tool output. Add the client icon and installation help.

## 0.2.54 (Server) - 2026-11-17

- Include the monthly payload storage, updater safeguards and mobile Dashboard improvements below; keep the public DeepSeek provider and model defaults unchanged.

## 0.2.53 (Server) - 2026-11-10

- Keep dense all-time daily trends readable by reducing bar gaps and labeling months; refresh static asset cache keys.
- Fix embedded mobile navigation, duplicate horizontal padding, scrollbar spacing and dark backgrounds.

## 0.2.52 (Server) - 2026-11-10

- Store large tool/job payloads and non-session raw events in compressed, deduplicated monthly SQLite files without changing HTTP contents, search or usage accounting.
- Add resumable migration, reference/checksum verification, consistent backups with reusable immutable month snapshots, restore-to-new-directory and lossless inline rollback.
- Ship the storage CLI and update the external updater to back up storage, migrate after health checks, verify before completion and reject unsupported downgrades. Update the external updater separately; inline all references before downgrading to an older server.

## OpenCode Plugin 0.2.20 - 2026-11-17

- Replace six memory tools with one `runmark_memory` tool using read/list/refresh/write/update/forget actions; disclose detailed rules through the bundled `runmark` Skill.
- Add the Yuri session-record widget with Token/CNY usage, safe session links, retry states and request cancellation.
- Improve narrow embedded navigation and resolve TypeScript sources before generated JavaScript during GUI builds.

## 0.2.51 (Server) - 2026-11-10

- Add a Token activity matrix covering the past 12 months, with daily/weekly views, date-range tooltips and K/M/B abbreviations; retain the existing daily trend.
- Use a lightweight annual-activity endpoint with a 60-second server cache and reuse loaded data when switching views. Add calendar-boundary, weekly aggregation, formatting and cache regression tests.

## 0.2.50 (Server) - 2026-11-09

- Track successful memory body reads and automatic recall results, counting related facts separately. Exclude indexes, lists, inspection and background maintenance.
- Display recall counts and timestamps in memory lists/details, with count-based sorting and pagination. Preserve counts across revisions and forgetting; historical usage is not backfilled and returned bodies do not imply model use.

## 0.2.49 (Server) - 2026-11-09

- Add four idempotent session/time indexes and optimize last-activity lookups and bounded statistics without changing historical records, costs or usage.
- Load Dashboard modules on demand and let direct session links render without waiting for global statistics or lists; preserve background refresh and navigation behavior.
- Add query-plan, migration and page-loading regression tests, document automatic migrations, and update the bundled Runmark API contract for the new statistics and recall options.

## 0.2.48 (Server) - 2026-11-09

- Display the stored `agent` consistently across the Dashboard, with Yuri branding and no separate client-source label in session lists, details or trace rows.
- Preserve native OpenCode identity and metadata restoration for OTLP deduplication when the reported Agent is a declared client such as Yuri.
- Keep Agent statistics aggregated by `sessions.agent`; do not backfill historical attribution or change token/cost accounting. Add reporting-to-storage, statistics and plugin-reload regression tests.

## 0.2.47 (Server) - 2026-11-09

- Accept optional, validated `client_id` telemetry on messages and turns; migrate existing databases idempotently and leave historical sources unknown.
- Expose declared session client IDs and unknown-source state through the API; distinguish declared clients in user-message deduplication without changing named-Agent memory identity, usage or costs.
- Update the OpenAPI contract and add ingestion, migration, deduplication and Dashboard regression tests.

## 0.2.46 (Server) - 2026-11-05

- Redesign the memory browser as a combined card feed with scope selection, secondary filters and management actions, plus a dark detail dialog that preserves list position and keyboard focus.
- Add debounced, IME-aware search with immediate submit; pagination uses the applied query rather than pending input.
- Add a read-only `view=all` management view ordered by update time, preserving Agent isolation, pagination, filters and forgotten-body protection. Effective recall and exact-scope writes are unchanged.

## OpenCode Plugin 0.2.17 - 2026-11-09

- Report a delivered prompt's declared `metadata.client.id` as the session Agent, falling back to OpenCode when none is declared. Preserve named-Agent memory identity and the bundled `runmark` Skill.
- Keep confirmed attribution across later telemetry, child sessions and plugin reloads; record message/turn client sources without guessing mixed or unmarked inputs.
- Hide the embedded Dashboard entry when endpoint or API key options are missing.

## 0.2.45 (Server) - 2026-11-04

- Merge recognized model usage across providers in model statistics and daily trends, normalizing explicit routing prefixes, version spellings, compact snapshot dates and context markers. Keep uncertain aliases and capability variants separate; do not rewrite historical data or reprice usage.
- Reuse the compact model table with expandable original model/provider breakdowns, turn-weighted average durations and stable daily model labels.
- Add regression coverage for token/cost conservation, Beijing date boundaries, range filtering and legacy ungrouped API compatibility.

## 0.2.44 (Server) - 2026-11-04

- Support embedding the existing Dashboard in Yuri with source/origin-checked authentication and navigation messages. Keep credentials in memory and authenticate same-origin API requests via headers without third-party cookies.
- Synchronize in-plugin Back, Forward, Reload and route addresses while confining navigation to the Dashboard document. Standalone Dashboard cookie login is unchanged.

## OpenCode Plugin 0.2.14 - 2026-11-04

- Add a prebuilt GUI entry and Runmark icon for an embedded Dashboard in Yuri-compatible hosts; hide the entry on mobile and preserve the bundled `runmark` Skill.
- Allow endpoint and API key options for both reporting and the GUI, without putting credentials in iframe URLs or persistent browser storage.

## 0.2.43 (Server) - 2026-11-03

- Tighten long-term memory admission: exclude child, background, synthetic and attached context as sources; automatic writes require durable evidence and a concrete future use beyond the current task.
- Extraction reads the full applicable catalog, skips sources already handled by foreground tools, and receives forgotten-entry exclusion metadata without old bodies. Weak evidence rejects the whole batch without advancing the cursor.
- Add versioned, namespace-scoped index consolidation and related-memory reads. Original facts, sources and revisions are preserved; concurrent changes invalidate stale snapshots.
- Add index-state and semantic recall APIs. Consolidation and recall agents are independently configurable and disabled by default; upgrading does not run historical consolidation.
- Include the upstream Haiku 5.5 estimated prices and `haiku` alias; cost calculation stays on the server.
- Use npmjs download URLs in the workspace lockfile and server packaging. Limit installer Python assets to source, excluding local bytecode caches from npm archives.

## OpenCode Plugin 0.2.13 - 2026-11-03

- Keep the initial per-session, per-Agent memory index stable after writes. Background consolidation only sends a refresh hint on a new real-user turn.
- Add a cancellable, non-blocking semantic recall alternative, mutually exclusive with index injection and disabled by default.
- Foreground memory tools require an explicit real-user request and reusable long-term value. Update the bundled `runmark` Skill and API contract.

## 0.2.42 (Server) - 2026-10-31

Catch-up from 0.2.39 (includes 0.2.40 and 0.2.41).

- Layered long-term memory: global and project scopes plus optional named-Agent memories, shared across machines. Types: user preference, collaboration feedback, project constraint, reference pointer.
- Short index discovery, on-demand reads, source tracing, revisions, forget, and explicit restore. Incremental extraction with atomic cross-scope commits; the extraction agent (`agent-memory-extraction`) is off by default and only processes new content once enabled.
- Extraction requires a quote from the real user message plus retention and scope reasons, records skip reasons, and avoids promoting one-off tasks, scheduled jobs, or existing Skill procedures into long-term preferences. Memory details show the reasoning; review scripts live in `scripts/memory/`.
- Dashboard memory page with searchable project / Agent / type / status filters, cross-project browsing, paging and search.
- Server config prefers `RUNMARK_*` variables and still reads the legacy `AGENT_TRACKER_*` names; the default server log is `data/runmark.log`. Docker start-up checks and health checks accept both. Help center and copied config commands write `~/.config/runmark/env`.
- Help center Markdown tables are restyled for readability.

## Clients (npm) - 2026-10-31

- All clients read `~/.config/runmark/env` and `RUNMARK_*`; the old path and names are read-only fallbacks. Process env wins; when the new file exists the old one is not mixed in. Installers no longer create a default config that would shadow existing legacy credentials.
- OpenCode plugin 0.2.12: layered memory tools (global / project / named Agent) with per-session, per-Agent index snapshots, enabled with `options.memoryEnabled` in the `opencode.jsonc` plugin entry (plugin options beat the env file, real environment variables still win). Ingest is isolated by the real session directory, and stale repository identity is cleared for sessions without a Git remote. The bundled `runmark` Skill is registered by the plugin.
- The installer migrates the legacy OpenCode plugin entry, de-duplicates, and keeps JSONC comments, plugin options, other settings, and symlinks.
- Versions: `@runmarks/runmark` 0.1.10, cursor-hooks 0.2.8, opencode-plugin 0.2.12, codex-plugin 0.2.8, claude-compat-plugin 0.2.22, grok-plugin 0.1.4.

## Unreleased

## 0.2.39 (Server) - 2026-10-28

- OpenCode native plugin and magpie OTLP can now report the same session: native data wins. Calls are matched exactly by reproducing magpie's message-hash span identity; when an exact match is missing, the session is deduplicated as soon as a valid native call (a `turn.completed` with tokens and no error) arrives.
- Provenance and link state are persisted in `ingest_events` / `native_sessions` / `otlp_projections`, so either arrival order, retries, restarts, and late identity confirmation work. Native totals, title, and parent links are kept; suppressed OTLP events no longer trigger summaries.
- Fix OTLP span collisions across trace IDs, cross-session revision bleed, reasoning tokens counted twice, and tool bodies being stored as user/assistant messages.
- Identity matching is driven by the OTLP data actually received, so long sessions no longer build a cartesian product of match keys. Help center and `docs/otlp.md` updated.
- Scope: dedup only covers OpenCode data that can be linked; unlinkable gateway calls stay separate, and pre-upgrade rows without provenance are not cleaned up automatically. Once session-level fallback kicks in, OTLP is no longer used to fill gaps in that session.

## 0.2.38 (Server) - 2026-10-27

- Add an OTLP/HTTP JSON ingestion endpoint `/v1/traces` for magpie and other OpenTelemetry exporters: sessions, models, usage, and optional prompt/reply bodies, authenticated with the same API key. `/v1/metrics` is accepted and discarded (no metrics storage yet).
- OTLP input tokens are `input + cache_read + cache_write` on the wire; they are normalized to uncached input so cached tokens are not billed twice.
- Only `generation` spans become turns; agent root and tool spans just create the session. A revised span with the same `spanId` updates token/cost by delta when `total_tokens` grows.
- The session model list no longer includes the `unknown` placeholder.
- README and the Dashboard help center gain an OTLP / magpie setup section (`#/help/otlp`).
- Known limits: Langfuse SDK default protobuf / Basic auth is not supported, `/v1/metrics` is not stored, and body content requires the exporter to enable it.

## 0.2.37 (Server) - 2026-10-19

- Stats presets `today` / `month` / `last_month` and daily grouping follow the Beijing calendar (UTC+8) instead of UTC or the browser timezone. The dashboard sends only `range` for presets; custom dates send Beijing-time full-day bounds.
- Displayed yuan uses a live USD→CNY rate (open.er-api.com, cached 12 hours). Falls back to the last known rate, then to 7. Storage stays in USD.

## 0.2.36 (Server) - 2026-10-19

Catch-up from 0.2.27. Public installs keep DeepSeek defaults (`https://api.deepseek.com`, `deepseek-chat` / `deepseek-reasoner`) and the `@runmarks/*` packages.

- Price GPT-6, GPT-6 Astra, Sol, Luna, and GPT-6.1 Sol independently, including the above-272K context tier. An exact model id wins over a fuzzy cross-provider match.
- Reprice supports a single session, dry-run, and tiered prices. Codex `output_tokens` already include reasoning and are not charged twice.
- Stats APIs accept last month and a custom inclusive `from` / `to`. The dashboard uses a two-month calendar and shows a loading state beside the range control.
- Session traces support filters, stable deep links, and ranged shares.
- Collect `function_call` / `function_call_result`, subagent transcripts, and `reasoning` / `tool` roles (Claude-compat plugin 0.2.20).
- Send `X-API-Key` only to Astra hosts. Other OpenAI-compatible endpoints get Bearer auth only.
- Updater: reflink database snapshots with a SQLite online-backup fallback, Bun lockfile v2 installs, and no false timeout while a long update is still running.
- OpenCode plugin 0.2.8 reports billable `finish=tool-calls` steps. Client hook launchers fall back from bun to node and record git metadata with `node:child_process`.

## 0.2.35 (Server) - 2026-10-18

- Fixed GPT-6 Astra long-context pricing: when one request's input including cache exceeds 272K, the whole request uses the higher tier for Standard and Fast names.
- Bill Astra reasoning tokens separately, and skip a second reasoning charge when Codex output already includes it.
- Persist context tiers on the price table. Historical reprice supports a session filter and dry-run, and updates cost inside a transaction without resetting token or request totals.

## 0.2.34 (Server) - 2026-10-18

- Fixed a false update failure after three minutes. The dashboard keeps polling while the server reports backup, install, or health-check progress.

## 0.2.33 (Server) - 2026-10-18

- Stats APIs accept last month and a custom inclusive range via timezone-aware `from` / `to` on all four stats endpoints.
- Date filtering uses a two-month calendar and adds this year, this quarter, last quarter, and the previous three months.
- The updater can reflink a database snapshot and falls back to SQLite's online backup. Server packaging tolerates Bun lockfile v2.

## 0.2.32 (Server) - 2026-09-23

- Added Grok 4.7 / 4.6, GPT-6, Opus 5.5, and Cursor `gemini-3.8-flash` prices.
- Fixed model-id normalization so a context marker in the middle of an id (for example `grok-4.7-256k-fast`) still matches the Fast price.
- Delayed session-agent retries after `AgentRunBusyError` by 250ms instead of spinning on the ready queue.
- Server packages now generate a real `bun.lock` under Bun 1.4 (`--lockfile-only` without `--production`).

## 0.2.31 (Server) - 2026-08-20

- Unified trace filters and stable deep links for sessions and public shares.
- Added ranged shares and restored full share search resources.

## 0.2.30 (Server) - 2026-08-13

- Updated DeepSeek V4 Flash / Pro peak prices to the official 2026-08-17 peak/off-peak schedule (CNY / 7).

## 0.2.29 (Server) - 2026-08-13

- Store `function_call` / `function_call_result`, including CodeBuddy CLI and Claude tool-call cache handling.
- Support subagent sessions: SessionStart mapping, PostToolUse `call_id`, and subagent transcript dispatch.
- Session detail shows `reasoning` and `tool` roles.

## 0.2.28 (Server) - 2026-08-13

- Attach `X-API-Key` only for the Astra gateway. Standard OpenAI-compatible endpoints send Bearer only.

## 0.2.27 (Server) - 2026-08-08

- Public Session Share defaults to summary-first, with on-demand search/JSONL detail resources.
- Public share pages show summaries with progressive reading guidance for agents.
- Escaped LIKE wildcard searches and sanitized public Markdown XSS.
- Synced public API/Skill documentation.

## 0.2.26 (Server) - 2026-08-06

- Added copy-link entry in the active shares list and generated verifiable human-readable links for historical shares.
- Opening a public API URL from an Agent Prompt in a browser now redirects to the same-token read-only share page; curl keeps JSON responses.
- Share dialog expands a link input when HTTP copy is restricted, supporting manual copy.

## 0.2.25 (Server) - 2026-08-06

- Fixed copy link and Agent Prompt feedback in the share dialog: fallback completes focus and copy inside the dialog, showing a manual copy hint on failure.

## 0.2.24 (Server) - 2026-08-06

- Agent Prompt now mentions appending `-o runmark-session-context.json` to the curl command to save larger full context to a local file for analysis.

## 0.2.23 (Server) - 2026-08-06

- Public share pages gained a "Copy for Agent" action to copy a context prompt with temporary access credentials.
- Agent Prompt guides viewing the AISummary first and saving full context to a local file when responses are large.
- Added an icon to session summary actions and moved the share entry to the far right of the action area.

## 0.2.22 (Server) - 2026-08-06

- Added time-limited session sharing with 1h, 6h, 12h, 3-day, and 7-day expiration.
- Share pages reuse the full call-chain detail in read-only mode for messages, turns, and tool calls, plus a concise Agent Prompt.
- Added an active shares list with revoke support, distinguishing revoked versus expired link states.
- Share tokens are stored as random values with hashing; public session info uses a field whitelist.

## 0.2.20 (Server) - 2026-07-28

- Extended the shared pricing table with Gemini 3.6 Flash, Gemini 3.5 Flash, Claude Sonnet 5, Kimi K3, and BoxAI proxy model prices.

## 0.2.19 (Server) - 2026-07-26

- Corrected Grok 4.5 and Composer 2.5 pricing per the xAI / Cursor official API rates (including cache / reasoning).
- Added `grok-build` provider pricing entries; ingest forces server-side estimation for `grok-build` / `xai` / `grok` to avoid missing cache costs for open-grok-build.
- Added `POST /v1/pricing/reprice` and `scripts/reprice-grok.ts` to recompute historical turns from the pricing table.
- `seedPricing` stays aligned with `DEFAULT_PRICING` (upsert) at startup.

## 0.2.18 (Server) - 2026-07-23

- Dashboard supports the Grok Build client: `agent-icons/grok.svg`, help center `grok.md`, and agent tags in the session list.
- Shared pricing table now includes xAI / Grok models (`xai` / `grok` providers) for server-side estimation when no native cost exists.
- skip-tools now includes common Grok tool names (`run_terminal_command` / `search_path` / `grep_search`).

## 0.2.17 (Server) - 2026-07-18

- Matter AI search prioritizes recently updated archives and limits model calls to at most two rounds.
- Search results record the actual number of scanned items for reviewing candidate coverage and call cost.

## 0.2.16 (Server) - 2026-07-18

- Added an AI search agent for matters and session lists, with normal and AI search entries, thinking states, and semantic result display.
- Session AI search uses keyword recall, time-range recognition, and semantic ranking to bound candidate count and model calls.
- Call chains keep only tool execution summaries; tool inputs/outputs are no longer persisted and legacy tool payloads are cleaned up.
- Task retries store the minimal short query and session ID in lightweight task-level inputs.

## 0.2.15 (Server) - 2026-07-18

- Matter archive list supports searching by id, type, title, topic, summary, result, and archived body.
- Matter summary and archived lists support 50 items per page, keyword clearing, and paging.

## 0.2.13 (Server) - 2026-07-17

- Session Summary skips OpenCode / Cursor subagent sessions (`parent_session_id` or `metadata.is_subagent`) to avoid sub-agents generating their own titles and summaries.
- Filters OpenCode SmartFetch temporary sessions `smartfetch-secondary`: excluded from ingest and hidden from the Dashboard session list by default.

## 0.2.12 (Server) - 2026-07-17

- Fixed image push failure from a missing registry login in the Docker release job; the release stage now logs into the Docker registry explicitly.

## 0.2.11 (Server) - 2026-07-17

- Added a multi-stage Docker image for the Runmark Server, published via `server-vX.Y.Z`.
- The Docker runtime uses a non-root user, a persistent SQLite data volume, health checks, and enforced API key validation.
- Split the macOS release pipeline into trigger and artifact-download responsibilities.

## 0.2.10 (Server) - 2026-07-15

- The agent config Schedule input is now free-form and only validated on save.
- Added small protocol hints below the Schedule input (debounce/throttle, global/session dimensions).
- Adjusted Schedule input width and row layout so it no longer crowds the description text.

## 0.2.9 (Server) - 2026-07-15

- Session summary schedules support per-session debounce: `session:debounce:5m` (token order flexible, e.g. `debounce:session:5m`); different sessions no longer reset each other's wait window.
- Built-in defaults: Session Summary uses `session:debounce:5m`, Matter Archive uses `throttle:10m` (affects only fresh installs or unset wait durations; never rewrites existing custom intervals).

## 0.2.8 (Server) - 2026-07-14

- The updater now backs up the database via SQLite consistent snapshots, rejecting empty databases and failed snapshot integrity to avoid unrecoverable backups.
- After release, verifies database integrity and session/turn counts; validation failure automatically rolls back code and database snapshot.
- Fixed the post-update cleanup branch that could wrongly restart the service after a successful update.

## 0.2.7 (Server) - 2026-07-14

- Fixed the agent config page not reading the `schedule` string; the page now shows and edits trigger configs such as `debounce:1m` and `throttle:5m`.

## 0.2.6 (Server) - 2026-07-14

- Session summary triggers now use debounce scheduling; matter archive keeps throttle aggregation to reduce duplicate summaries during continuous conversation.
- Trigger config is unified as a `schedule` string, e.g. `debounce:1m` and `throttle:5m`.
- On startup, migrates legacy `debounce` / `throttle` config of built-in agents to `schedule`, preserving existing wait durations.

## 0.2.5 (Server) - 2026-07-10

- Added an Agent Run list and call-chain detail showing Prompt, Tool Calls, LLM output, model, tokens, cost, and related sessions.
- Automatic triggers use per-agent fixed throttle windows; long tasks use single-flight to avoid duplicate or overlapping runs.
- Hardened LLM retry and ReAct protocol recovery to reduce failures from transient network errors and incomplete model responses.
- Fixed multi-session summary interleaving, concurrent run conflicts, and missing session names in run records.
- Fixed the "Update success" button staying in the sidebar after a successful update: historical `completed` states and silent checks no longer get stuck on success.
- Automatic updates are enabled by default with a built-in manifest URL; no need to manually configure `AGENT_TRACKER_UPDATE_*`.

## 0.2.4 (Server) - 2026-07-10

- Added an Agent Run list and call-chain detail showing Prompt, Tool Calls, LLM output, model, tokens, cost, and related sessions.
- Automatic triggers use per-agent fixed throttle windows; long tasks use single-flight to avoid duplicate or overlapping runs.
- Hardened LLM retry and ReAct protocol recovery to reduce failures from transient network errors and incomplete model responses.
- Fixed multi-session summary interleaving, concurrent run conflicts, and missing session names in run records.

## 0.2.3 (Server) - 2026-07-10

- Added server-side automatic updates: release package, checksum file, update manifest, and Dashboard update banner.
- Fixed updater sync, production dependency install, and Linux systemd upgrade flow.

## Earlier releases

- 0.2.0–0.2.2: introduced built-in agents, matter archiving, session summaries, Cursor usage reconciliation, and Dashboard improvements.
- 0.2.4–0.2.10 (clients): improved collection and install experience for Cursor, Codex, Claude Code, CodeBuddy, WorkBuddy.
- 0.1.x (Runmark): released the unified client install entry `@runmarks/runmark`.
