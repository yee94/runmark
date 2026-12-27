---
name: runmark-backfill
description: >-
  用本机 OpenCode / Claude 系（含 TClaude/CodeBuddy/WorkBuddy）/ CodeBuddy IDE / Cursor / Codex / Grok Build / Antigravity 存储对账并补偿 Runmark 服务端丢失的会话。
  触发词：数据丢失、补偿、对账、runmark 数据修复、开发库修复、session 补偿、check runmark、
  中途接入补账、初始化补账、历史会话补全、backfill。
---

# Runmark 本机历史会话对账与补报

服务端 `sessions.id` 等于客户端原生会话 ID。ingest 对 turn/message 按 ID `INSERT OR IGNORE`，`started_at` 仅在更早时回拨，session 聚合单调不倒退，因此可以从本地重建事件并幂等重跑。补报默认向服务端传 `skip_agents: true`，避免一次性灌入历史会话触发实时 Agent / Cursor 调度风暴，后续再通过 `#/reconcile` 对账中心按批触发摘要与事项补账。

脚本目录：`skills/runmark-backfill/scripts/`。零 npm 依赖，`node` 直接跑。

## 使用时机

- 服务端 SQLite 被误删或少了一段时间的会话，本机 Agent 仍有全量 transcript / opencode.db
- **中途接入 Runmark**：之前没用过，本机攒了几个月历史会话，想一次性补进来让 dashboard 完整
- 补偿后要复核 missing 是否下降

日常实时上报不用这个 skill。

## 前置条件

`~/.config/runmark/env`（若不存在则只读兼容 `~/.config/agent-tracker/env`，进程环境变量优先）：

```bash
endpoint=http://localhost:3456
apiKey="你的 key"
```

`endpoint` 可省略，默认 `http://localhost:3456`。`apiKey` 必须有。没有 key 时 check 会直接退出并提示写哪一个文件。

## 步骤

```bash
# 1. 对账（默认 deep：远端有 ID 的会话再比 turn/message）
node skills/runmark-backfill/scripts/check.mjs \
  --source opencode --start-date 2026-09-10 --out /tmp/check-report.json

# 2. 看报告里的 missing_ids、partial_details 再决定补哪些

# 3. 补偿（先 dry-run；默认带 skip_agents=true 不触发实时 Agent）
node skills/runmark-backfill/scripts/compensate.mjs --report /tmp/check-report.json --dry-run --session <id>
node skills/runmark-backfill/scripts/compensate.mjs --report /tmp/check-report.json
```

补完用同样参数重跑 check，确认 missing / partial 下降。

状态在 `~/.config/runmark/compensate/state.json`。已成功的会话下次跳过；失败记在 `failed`，下次自动重试。`--force-session <id>` 或 `--force-all` 可重做。

## 多设备

每台机器各跑一遍即可：ID 全局唯一，重复 POST 不会插出第二份。如果本地库已拷到目标机，可用 `--db` / `--roots` 指定路径直接扫描。

## 支持的产品

| 产品 | 本地存储 | 说明 |
| --- | --- | --- |
| OpenCode | `~/.local/share/opencode/opencode.db` | 两代存储自动路由（`session_v2`+`session_message` / 旧 `message`+`part`）|
| Claude Code / TClaude | `~/.claude/projects/*.jsonl`、`~/.tclaude/projects/*.jsonl` | 按 `message.id` 去重，每响应一个 turn，按模型推断 provider |
| CodeBuddy | `~/.codebuddy/projects/*.jsonl` | 同上；支持 rawUsage、providerData.usage 与 IDE `extra.lastStep*` |
| WorkBuddy | `~/.workbuddy/projects/*.jsonl` | 支持 assistant / function_call 行的 rawUsage、providerData.usage |
| CodeBuddy IDE | `~/Library/Application Support/CodeBuddyExtension/Data/*/CodeBuddyIDE/**/history/<hash>/` | `--source codebuddy-ext`；按 conversations / requests.usage 重建 |
| Cursor | `~/.cursor/projects/**/*.jsonl` | 仅补远端完全缺失（`missing`）的会话结构与消息（避免与实时 `generation_id` 不一致导致重复 0-token turn）；token/费用由 `/v1/cursor/*` 账单对账 |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl` | 与 `plugin-codex` 对齐：含用户/助手消息、`-fast` 档位规范化、按 turn 增量 token、按模型推断 provider 与 `session.idle` |
| Grok Build | `~/.grok/sessions/<encoded-cwd>/<sessionId>/` | 与 `plugin-grok` 对齐：解析 `summary.json`、`chat_history.jsonl`、`updates.jsonl`（含原生 `costUsdTicks`） |
| Antigravity | `~/.gemini/{antigravity-cli,antigravity,antigravity-ide}/brain/<uuid>/.system_generated/logs/transcript*.jsonl` | 与 `plugin-antigravity` 对齐：`antigravity:<uuid>` 会话、步骤级消息与 turn |

## 参数速查

| 脚本 | 参数 |
| --- | --- |
| check | `--source opencode\|claude\|cursor\|codex\|codebuddy-ext\|grok\|antigravity\|all` `--start-date` `--end-date` `--db` `--roots` `--out` `--no-deep` `--dry-run` `--session` |
| compensate | `--report` `--dry-run` `--session` `--force-session` `--force-all` `--all-local` `--trigger-agents` 以及与 check 相同的本地源参数 |

`--no-deep` 只列远端完全没有的 ID。默认会拉详情；旧服务端没有 turns/messages 字段时，退化为比较 `request_count`。

## 常见问题

**database is locked / 读到旧页。** check 会把 db 和 `-wal` 拷到临时目录再只读打开，不要自己停 opencode。

**服务端是旧版本 / 接口返回 404。** 先检查 `GET /health` 版本号；历史时间回填与 `skip_agents` 需要包含本改动的服务端版本。
