#!/usr/bin/env bash
# Runmark Server Auto-Update Script
# 部署于 /opt/runmark-updater/update.sh（root 所有）
#
# 用法: update.sh --manifest-url <url> --expected-version <ver> [--state-file <path>]
#
# Phase: downloading -> verifying -> installing -> backing_up -> restarting -> health_check -> completed
#        停止服务后的失败进入 rolling_back -> rolled_back
#
# 安全: Git 工作区保护 — APP_ROOT 含 .git 直接 failed 退出（避免误操作仓库）
set -euo pipefail

# ---- helpers ----
redact_secrets() { sed -E 's/(api[_-]?[Kk]ey[=:" ]+)[^[:space:]"]+/\1[REDACTED]/gi' | sed -E 's/([Tt]oken[=:" ]+)[^[:space:]"]+/\1[REDACTED]/gi'; }
sanitize_url() { local u="$1"; echo "${u%%\?*}" | sed 's|://[^@]*@|://[REDACTED]@|g'; }
log() { local l="$1"; shift; echo "[$(date -u +%FT%TZ)] [${l}] $*" | redact_secrets | tee -a "$LOG_FILE" >&2; }

write_state() {
  local phase="${1:-}" ver="${2:-}" err="${3:-}" tmp="${STATE_FILE}.tmp.$$" completed="null"
  if [ "$phase" = "completed" ] || [ "$phase" = "rolled_back" ] || [ "$phase" = "failed" ]; then completed="\"$(date -u +%FT%TZ)\""; fi
  STATE_PHASE="$phase" STATE_VERSION="$ver" STATE_STARTED="$UPDATE_STARTED_AT" STATE_COMPLETED="$completed" STATE_ERROR="$err" STATE_TMP="$tmp" \
  "$BUN_BIN" -e 'const fs=require("fs"),s={phase:process.env.STATE_PHASE||null,version:process.env.STATE_VERSION||null,startedAt:process.env.STATE_STARTED||null,completedAt:(v=>{try{return JSON.parse(v)}catch{return null}})(process.env.STATE_COMPLETED||"null"),error:(v=>{if(!v)return null;try{return JSON.parse(v)}catch{return v}})(process.env.STATE_ERROR||"")};try{fs.writeFileSync(process.env.STATE_TMP,JSON.stringify(s,null,2),"utf-8")}catch(e){process.exit(1)}' 2>/dev/null || { rm -f "$tmp"; return 1; }
  if ! mv "$tmp" "$STATE_FILE" 2>/dev/null; then rm -f "$tmp"; return 1; fi
}

cleanup_staging() { rm -rf "$STAGING_DIR" 2>/dev/null || true; }

install_staging_dependencies() {
  local lock_version bun_version
  [ -s bun.lock ] || { log ERROR "Release is missing bun.lock; refusing unlocked install"; return 1; }
  lock_version=$(sed -n 's/.*"lockfileVersion"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' bun.lock | head -1)
  case "$lock_version" in
    1) "$BUN_BIN" install --production --frozen-lockfile ;;
    2)
      if "$BUN_BIN" -e 'const [a,b]=process.versions.bun.split(".").map(Number);process.exit(a>1||(a===1&&b>=4)?0:1)'; then
        "$BUN_BIN" install --production --frozen-lockfile
      else
        bun_version="${BUN_COMPAT_VERSION:-1.4.0}"
        [[ "$bun_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { log ERROR "Invalid BUN_COMPAT_VERSION"; return 1; }
        log INFO "Installing lockfile v2 with bun@${bun_version}"
        "$BUN_BIN" x --bun "bun@${bun_version}" install --production --frozen-lockfile
      fi ;;
    *) log ERROR "Unsupported lockfile version: ${lock_version:-missing}"; return 1 ;;
  esac
}

reflink_database() {
  local snapshot="$1" was_active=false suffix
  if systemctl is-active --quiet "$SERVICE_NAME"; then
    was_active=true
    SERVICE_WAS_STOPPED=true
    systemctl stop "$SERVICE_NAME" || return 1
  fi
  systemctl is-active --quiet "$SERVICE_NAME" && return 1
  # 停服后克隆主库及 WAL；不复制共享内存索引，由 SQLite 重建。
  cp --reflink=always --preserve=mode "$DB_FILE" "$snapshot" || return 1
  for suffix in -wal; do
    if [ -f "${DB_FILE}${suffix}" ]; then
      cp --reflink=always --preserve=mode "${DB_FILE}${suffix}" "${snapshot}${suffix}" || return 1
    fi
  done
  if [ "$was_active" = true ]; then
    systemctl start "$SERVICE_NAME" || return 1
    SERVICE_WAS_STOPPED=false
  fi
}

resolve_db_path() {
  local env_file="$APP_ROOT/.env" db_path="packages/server/data/agent-tracker.db"
  # Linux Bash 的 EXIT trap 中，裸 return 会沿用退出状态；成功解析路径必须显式返回 0。
  if [ -f "$env_file" ]; then local current; current=$(grep -m1 '^RUNMARK_DB_PATH=' "$env_file" 2>/dev/null | cut -d= -f2- | tr -d ' \r' || true); [ -n "$current" ] && { [ "${current:0:1}" != "/" ] && echo "$APP_ROOT/$current" || echo "$current"; return 0; }; fi
  if [ -f "$env_file" ]; then local val; val=$(grep -m1 '^AGENT_TRACKER_DB_PATH=' "$env_file" 2>/dev/null | cut -d= -f2- | tr -d ' \r'); [ -n "$val" ] && db_path="$val"; fi
  [ "${db_path:0:1}" != "/" ] && echo "$APP_ROOT/$db_path" || echo "$db_path"
}

sqlite_with_timeout() { sqlite3 -cmd '.timeout 5000' "$@" 2>>"$LOG_FILE"; }

sync_app_files() {
  local db_file app_dir db_dir relative
  local -a excludes=(--exclude '.env' --exclude '.env.local' --exclude 'packages/server/data/' --exclude '.runmark-recovery.*/' --exclude '.git' --exclude '*.log')
  db_file=$(resolve_db_path) || return 1
  app_dir=$(cd "$APP_ROOT" && pwd -P) || return 1
  db_dir=$(cd "$(dirname "$db_file")" && pwd -P) || return 1
  db_file="$db_dir/$(basename "$db_file")"
  if [[ "$db_file" == "$app_dir/"* ]]; then
    relative="/${db_file#"$app_dir/"}"
    excludes+=(--exclude "$relative" --exclude "$relative-wal" --exclude "$relative-shm" --exclude "$relative.payloads/")
  fi
  rsync -a "${excludes[@]}" "$@"
}

can_rollback_code_only() {
  "$BUN_BIN" -e '
    const [file, current, expected] = process.argv.slice(1);
    const { version, databaseRollbackMinVersion: minimum } = require(file);
    const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
    if (version !== expected || ![current, version, minimum].every(value => typeof value === "string" && stable.test(value))) process.exit(1);
    function compare(a, b) {
      const left = a.split(".").map(BigInt), right = b.split(".").map(BigInt);
      for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
      }
      return 0;
    }
    process.exit(compare(current, minimum) >= 0 && compare(current, version) < 0 ? 0 : 1);
  ' "$STAGING_APP/packages/server/package.json" "$CURRENT_VERSION" "$EXPECTED_VERSION"
}

snapshot_database() {
  local db_dir snapshot integrity probe mode
  DB_FILE=$(resolve_db_path); db_dir=$(dirname "$DB_FILE")
  [ -d "$db_dir" ] || { log ERROR "DB dir missing"; return 1; }
  [ -s "$DB_FILE" ] || { log ERROR "DB file missing or empty"; return 1; }
  command -v sqlite3 >/dev/null 2>&1 || { log ERROR "sqlite3 is required for consistent DB backups"; return 1; }

  mkdir -p "$BACKUP_PATH/data"
  snapshot="$BACKUP_PATH/data/$(basename "$DB_FILE")"
  local catalog monthly
  catalog=$(sqlite_with_timeout -readonly "$DB_FILE" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='payload_storage';") || { log ERROR "Could not read SQLite storage catalog"; return 1; }
  if [ "$catalog" = 1 ]; then
    monthly=$(sqlite_with_timeout -readonly "$DB_FILE" "SELECT (SELECT enabled FROM payload_storage WHERE id=1) + (SELECT COUNT(*) FROM payload_refs);") || { log ERROR "Could not read SQLite monthly storage state"; return 1; }
    if [ "$monthly" -gt 0 ] && [ ! -f "$STAGING_APP/scripts/sqlite-storage.ts" ]; then
      log ERROR "Target release cannot read monthly storage; run inline before downgrading"; return 1
    fi
  fi
  if [ -f "$STAGING_APP/scripts/sqlite-storage.ts" ]; then
      log INFO "Backing up storage and foreign key baseline with shared immutable objects"
      "$BUN_BIN" "$STAGING_APP/scripts/sqlite-storage.ts" backup --db "$DB_FILE" --out "$BACKUP_DIR/storage" > "$BACKUP_PATH/storage-backup.json" 2>>"$LOG_FILE" || return 1
      local object
      object=$("$BUN_BIN" -e 'const fs=require("fs"),p=require("path"),r=JSON.parse(fs.readFileSync(process.argv[1],"utf8")),m=JSON.parse(fs.readFileSync(r.manifest,"utf8"));process.stdout.write(p.join(p.dirname(p.dirname(r.manifest)),"objects",m.main.hash+".db"))' "$BACKUP_PATH/storage-backup.json") || return 1
      ln "$object" "$snapshot" 2>/dev/null || cp --reflink=auto "$object" "$snapshot" || return 1
      DB_SNAPSHOT_SESSIONS=$(sqlite_with_timeout -readonly "$snapshot" "SELECT COUNT(*) FROM sessions;") || return 1
      DB_SNAPSHOT_TURNS=$(sqlite_with_timeout -readonly "$snapshot" "SELECT COUNT(*) FROM turns;") || return 1
      return 0
  fi
  log INFO "Creating consistent DB snapshot"
  mode="${AGENT_TRACKER_BACKUP_MODE:-auto}"
  case "$mode" in auto|sqlite|reflink) ;; *) log ERROR "Invalid backup mode: $mode"; return 1 ;; esac
  probe="$BACKUP_PATH/data/.reflink-probe"
  if [ "$mode" != sqlite ] && cp --reflink=always "$DB_FILE" "$probe" 2>/dev/null; then
    rm -f "$probe"
    log INFO "Creating copy-on-write snapshot (brief service stop)"
    reflink_database "$snapshot" || { log ERROR "Reflink snapshot failed"; return 1; }
  else
    rm -f "$probe"
    [ "$mode" != reflink ] || { log ERROR "Filesystem does not support reflink"; return 1; }
    log INFO "Using portable SQLite online backup"
    sqlite_with_timeout "$DB_FILE" ".backup '$snapshot'" || { log ERROR "SQLite snapshot failed"; return 1; }
  fi
  [ -s "$snapshot" ] || { log ERROR "SQLite snapshot is empty"; return 1; }
  integrity=$(sqlite_with_timeout -readonly "$snapshot" "PRAGMA integrity_check;" || true)
  [ "$integrity" = "ok" ] || { log ERROR "SQLite snapshot integrity check failed"; return 1; }
  DB_SNAPSHOT_SESSIONS=$(sqlite_with_timeout -readonly "$snapshot" "SELECT COUNT(*) FROM sessions;" || true)
  DB_SNAPSHOT_TURNS=$(sqlite_with_timeout -readonly "$snapshot" "SELECT COUNT(*) FROM turns;" || true)
  [[ "$DB_SNAPSHOT_SESSIONS" =~ ^[0-9]+$ && "$DB_SNAPSHOT_TURNS" =~ ^[0-9]+$ ]] || { log ERROR "SQLite snapshot record count failed"; return 1; }
  log INFO "DB snapshot complete: ${snapshot}"
}

verify_database_after_update() {
  local integrity sessions turns
  if [ -f "$BACKUP_PATH/storage-backup.json" ] && [ -f "$APP_ROOT/scripts/sqlite-storage.ts" ]; then
    local baseline=()
    if [ -f "$BACKUP_PATH/storage-backup.json" ]; then
      local manifest
      manifest=$("$BUN_BIN" -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).manifest)' "$BACKUP_PATH/storage-backup.json") || return 1
      baseline=(--baseline-manifest "$manifest")
    fi
    "$BUN_BIN" "$APP_ROOT/scripts/sqlite-storage.ts" verify --db "$DB_FILE" "${baseline[@]}" >> "$LOG_FILE" 2>&1 || { log ERROR "Monthly storage verification failed"; return 1; }
  fi
  integrity=$(sqlite_with_timeout -readonly "$DB_FILE" "PRAGMA integrity_check;" || true)
  [ "$integrity" = "ok" ] || { log ERROR "Updated DB integrity check failed"; return 1; }
  sessions=$(sqlite_with_timeout -readonly "$DB_FILE" "SELECT COUNT(*) FROM sessions;" || true)
  turns=$(sqlite_with_timeout -readonly "$DB_FILE" "SELECT COUNT(*) FROM turns;" || true)
  [[ "$sessions" =~ ^[0-9]+$ && "$turns" =~ ^[0-9]+$ ]] || { log ERROR "Updated DB record count failed"; return 1; }
  [ "$sessions" -ge "$DB_SNAPSHOT_SESSIONS" ] || { log ERROR "Updated DB session count decreased"; return 1; }
  [ "$turns" -ge "$DB_SNAPSHOT_TURNS" ] || { log ERROR "Updated DB turn count decreased"; return 1; }
  log INFO "Updated DB verified: sessions=${sessions}, turns=${turns}"
}

migrate_database_after_update() {
  [ -f "$APP_ROOT/scripts/sqlite-storage.ts" ] || return 0
  if [ -f "$APP_ROOT/.env" ] && grep -qE '^RUNMARK_PAYLOAD_SHARDING="?false"?[[:space:]]*$' "$APP_ROOT/.env"; then
    log INFO "Monthly migration explicitly disabled in environment"
    return 0
  fi
  log INFO "Migrating historical payloads online (completed migrations are skipped)"
  "$BUN_BIN" "$APP_ROOT/scripts/sqlite-storage.ts" upgrade --db "$DB_FILE" --batch-size 100 >> "$LOG_FILE" 2>&1 || { log ERROR "Monthly storage migration failed"; return 1; }
}

# ---- rollback ----
restore_database() {
  local db_file recovery ready manifest suffix
  local -a preserved=()
  db_file=$(resolve_db_path) || return 1
  recovery=$(mktemp -d "$(dirname "$db_file")/.runmark-recovery.XXXXXX") || return 1
  ready="$recovery/ready"
  log INFO "Preparing database recovery in ${recovery}"
  if [ -f "$BACKUP_PATH/storage-backup.json" ]; then
    manifest=$("$BUN_BIN" -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).manifest)' "$BACKUP_PATH/storage-backup.json") || return 1
    "$BUN_BIN" "$STAGING_APP/scripts/sqlite-storage.ts" restore --manifest "$manifest" --out "$ready" >> "$LOG_FILE" 2>&1 || return 1
  else
    local snapshot="$BACKUP_PATH/data/$(basename "$db_file")"
    mkdir "$ready" && cp "$snapshot" "$ready/main.db" || return 1
    if [ -f "${snapshot}-wal" ]; then cp "${snapshot}-wal" "$ready/main.db-wal" || return 1; fi
  fi
  [ -s "$ready/main.db" ] || return 1

  for suffix in '' -wal -shm .payloads; do
    if [ "$suffix" = .payloads ] && [ ! -f "$BACKUP_PATH/storage-backup.json" ]; then continue; fi
    if [ -e "${db_file}${suffix}" ]; then
      if ! mv "${db_file}${suffix}" "$recovery/original.db${suffix}"; then
        for suffix in "${preserved[@]}"; do mv "$recovery/original.db${suffix}" "${db_file}${suffix}" || true; done
        return 1
      fi
      preserved+=("$suffix")
    fi
  done
  local -a installed=()
  for suffix in '' -wal .payloads; do
    [ -e "$ready/main.db${suffix}" ] || continue
    if ! mv "$ready/main.db${suffix}" "${db_file}${suffix}"; then
      for suffix in "${installed[@]}"; do mv "${db_file}${suffix}" "$ready/main.db${suffix}" || true; done
      for suffix in "${preserved[@]}"; do mv "$recovery/original.db${suffix}" "${db_file}${suffix}" || true; done
      return 1
    fi
    installed+=("$suffix")
  done
  log INFO "Previous database files preserved in ${recovery}"
}

perform_rollback() {
  if [ "${CURRENT_PHASE:-}" = "rolling_back" ] || [ "${CURRENT_PHASE:-}" = "rolled_back" ]; then return 0; fi
  CURRENT_PHASE="rolling_back"; log WARN "=== ROLLBACK ==="; write_state "rolling_back" "$EXPECTED_VERSION" "Rolling back from ${EXPECTED_VERSION}"
  if systemctl stop "$SERVICE_NAME" && ! systemctl is-active --quiet "$SERVICE_NAME" &&
     [ -d "$BACKUP_PATH/code" ] && { [ "${CODE_ONLY:-false}" = true ] || restore_database; }; then
    log INFO "Restoring code"
    if sync_app_files --checksum --delete "$BACKUP_PATH/code/" "$APP_ROOT/" 2>>"$LOG_FILE" &&
       systemctl start "$SERVICE_NAME" && wait_for_health "${CURRENT_VERSION:-}"; then
      CURRENT_PHASE="rolled_back"; write_state "rolled_back" "$EXPECTED_VERSION" "Rolled back from ${EXPECTED_VERSION}" || log ERROR "state write failed"; log ERROR "=== ROLLBACK COMPLETE ==="; return 0
    fi
  fi
  write_state "failed" "$EXPECTED_VERSION" "Rollback failed; see update.log" || true
  log ERROR "=== ROLLBACK FAILED ==="
  return 1
}

wait_for_health() {
  local expected="$1" port="3456" configured response remaining request_timeout
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  if [ -f "$APP_ROOT/.env" ]; then
    configured=$(sed -nE "s/^RUNMARK_PORT=[[:space:]\"']*([0-9]+)[[:space:]\"']*$/\1/p" "$APP_ROOT/.env" | head -1)
    if [ -z "$configured" ]; then configured=$(sed -nE "s/^AGENT_TRACKER_PORT=[[:space:]\"']*([0-9]+)[[:space:]\"']*$/\1/p" "$APP_ROOT/.env" | head -1); fi
    port="${configured:-$port}"
  fi
  log INFO "Health check :${port} (timeout ${HEALTH_TIMEOUT}s)"
  while (( (remaining = deadline - SECONDS) > 0 )); do
    request_timeout=$((remaining < 5 ? remaining : 5))
    if response=$(curl -fsS --max-time "$request_timeout" "http://localhost:${port}/health" 2>/dev/null) &&
       "$BUN_BIN" -e 'try { const h=JSON.parse(require("fs").readFileSync(0,"utf8")); process.exit(h.status==="ok" && (!process.argv[1] || h.version===process.argv[1]) ? 0 : 1); } catch { process.exit(1); }' "$expected" <<< "$response"; then
      log INFO "Health OK: ${expected:-unknown}"
      return 0
    fi
    remaining=$((deadline - SECONDS))
    if (( remaining <= 0 )); then break; fi
    sleep "$((remaining < HEALTH_POLL_INTERVAL ? remaining : HEALTH_POLL_INTERVAL))"
  done
  log ERROR "Health check timed out after ${HEALTH_TIMEOUT}s"
  return 1
}

# ---- traps ----
on_exit() {
  local ec=$?
  trap - EXIT INT TERM
  if [ "$ROLLBACK_NEEDED" = true ]; then
    perform_rollback || true
  elif [ "$SERVICE_WAS_STOPPED" = true ] && [ "$CURRENT_PHASE" != completed ]; then
    log WARN "Restarting original service"
    systemctl start "$SERVICE_NAME" 2>/dev/null || true
  fi
  cleanup_staging
  exit "$ec"
}
on_signal() { log ERROR "Signal received"; CURRENT_PHASE="failed"; exit 1; }

# ---- config ----
MANIFEST_URL=""; EXPECTED_VERSION=""; STATE_FILE=""
APP_ROOT="${APP_ROOT:-/opt/agent-tracker}"; SERVICE_NAME="${SERVICE_NAME:-agent-tracker}"
UPDATER_ROOT="${UPDATER_ROOT:-/opt/runmark-updater}"
STAGING_DIR="${UPDATER_ROOT}/staging"; BACKUP_DIR="${UPDATER_ROOT}/backups"; LOG_FILE="${UPDATER_ROOT}/update.log"; LOCK_FILE="${UPDATER_ROOT}/update.lock"
MAX_DOWNLOAD_SIZE=$((200*1024*1024)); MAX_MANIFEST_SIZE=$((64*1024)); KEEP_BACKUPS=5
HEALTH_TIMEOUT="${AGENT_TRACKER_UPDATE_HEALTH_TIMEOUT:-180}"; HEALTH_POLL_INTERVAL="${AGENT_TRACKER_UPDATE_HEALTH_POLL_INTERVAL:-2}"
BUN_BIN="${BUN_BIN:-/root/.bun/bin/bun}"

while [ $# -gt 0 ]; do case "$1" in
  --manifest-url) MANIFEST_URL="$2"; shift 2 ;; --expected-version) EXPECTED_VERSION="$2"; shift 2 ;;
  --state-file) STATE_FILE="$2"; shift 2 ;; --app-root) APP_ROOT="$2"; shift 2 ;; --service-name) SERVICE_NAME="$2"; shift 2 ;;
  --help|-h) echo "Usage: $0 --manifest-url <url> --expected-version <ver> [options]"; exit 0 ;; *) log ERROR "Unknown: $1"; exit 1 ;;
esac; done

[ -z "$MANIFEST_URL" ] && { log ERROR "Missing --manifest-url"; exit 1; }
[ -z "$EXPECTED_VERSION" ] && { log ERROR "Missing --expected-version"; exit 1; }
[[ "$HEALTH_TIMEOUT" =~ ^[1-9][0-9]{0,5}$ && "$HEALTH_POLL_INTERVAL" =~ ^[1-9][0-9]{0,5}$ ]] || { echo "Invalid update health timeout or poll interval" >&2; exit 1; }
echo "$EXPECTED_VERSION" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || { log ERROR "Invalid semver: ${EXPECTED_VERSION}"; exit 1; }
[ -z "$STATE_FILE" ] && STATE_FILE="${UPDATER_ROOT}/update-state.json"
mkdir -p "$(dirname "$STATE_FILE")" "$UPDATER_ROOT" "$BACKUP_DIR" "$(dirname "$LOG_FILE")"
chmod 755 "$(dirname "$STATE_FILE")" "$UPDATER_ROOT" "$BACKUP_DIR" 2>/dev/null || true

# ---- runtime state ----
ROLLBACK_NEEDED=false; SERVICE_WAS_STOPPED=false; CURRENT_PHASE="downloading"; UPDATE_STARTED_AT=""; BACKUP_PATH=""; CURRENT_VERSION=""; DB_FILE=""; DB_SNAPSHOT_SESSIONS=""; DB_SNAPSHOT_TURNS=""
CODE_ONLY=false; BACKUP_PREFIX=backup

# ---- Git worktree protection ----
if [ -d "$APP_ROOT/.git" ] || [ -f "$APP_ROOT/.git" ]; then
  log ERROR "APP_ROOT contains .git — refusing to operate on a git worktree/production checkout. Use /opt/agent-tracker deployed copy."
  write_state "failed" "$EXPECTED_VERSION" "APP_ROOT is a git repository"
  exit 1
fi

# ---- 1. flock (fail-closed) ----
exec 200>"$LOCK_FILE"
if ! command -v flock >/dev/null 2>&1; then log ERROR "flock not available — production requires lock"; write_state "failed" "$EXPECTED_VERSION" "flock missing"; exit 1; fi
flock -n 200 || { log ERROR "Lock held: ${LOCK_FILE}"; exit 1; }

trap 'on_exit' EXIT; trap 'on_signal' INT TERM
UPDATE_STARTED_AT="$(date -u +%FT%TZ)"; log INFO "Update: expected=${EXPECTED_VERSION}"; write_state "downloading" "$EXPECTED_VERSION"

# ---- 2. version check ----
[ -f "$APP_ROOT/packages/server/package.json" ] && CURRENT_VERSION=$("$BUN_BIN" -e "try{process.stdout.write(require('${APP_ROOT}/packages/server/package.json').version||'')}catch(e){process.stdout.write('')}" 2>/dev/null || echo "")
[ "$CURRENT_VERSION" = "$EXPECTED_VERSION" ] && { log INFO "Already ${EXPECTED_VERSION}"; write_state "completed" "$EXPECTED_VERSION"; exit 0; }
log INFO "Current: ${CURRENT_VERSION:-unknown} -> ${EXPECTED_VERSION}"

# ---- 3. download manifest ----
mkdir -p "$STAGING_DIR"; TMP_MANIFEST="${STAGING_DIR}/_manifest.$$.json"
HTTP_CODE=$(curl -fsSL -w "%{http_code}" -o "$TMP_MANIFEST" --max-time 30 --max-filesize "$MAX_MANIFEST_SIZE" "$MANIFEST_URL" 2>/dev/null || echo "000")
[ "$HTTP_CODE" != "200" ] && { log ERROR "Manifest HTTP ${HTTP_CODE}"; write_state "failed" "$EXPECTED_VERSION" "Manifest HTTP ${HTTP_CODE}"; exit 1; }
MANIFEST_SIZE=$(wc -c < "$TMP_MANIFEST" 2>/dev/null | tr -d ' ')
[ "$MANIFEST_SIZE" -gt "$MAX_MANIFEST_SIZE" ] && { log ERROR "Manifest too large"; write_state "failed" "$EXPECTED_VERSION" "Manifest too large"; exit 1; }

# ---- 4. verify manifest ----
write_state "verifying" "$EXPECTED_VERSION"
if "$BUN_BIN" -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(m.manualOnly===true?0:1)' "$TMP_MANIFEST"; then
  message='此版本仅支持手动升级，请先备份数据和配置。'
  log ERROR "$message"
  write_state "failed" "$EXPECTED_VERSION" "$message"
  rm -f "$TMP_MANIFEST"
  exit 1
fi
MANIFEST_VALIDATED=$("$BUN_BIN" -e "const fs=require('fs'),raw=fs.readFileSync('${TMP_MANIFEST}','utf-8');let m;try{m=JSON.parse(raw)}catch(e){process.exit(1)};if(m.schemaVersion!==1||!m.version||!m.artifact||!m.artifact.url||!m.artifact.sha256||typeof m.artifact.size!=='number')process.exit(1);if(!/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?\$/.test(m.version))process.exit(1);if(m.version!=='${EXPECTED_VERSION}')process.exit(1);if(!/^[a-f0-9]{64}\$/.test(m.artifact.sha256))process.exit(1);if(!Number.isSafeInteger(m.artifact.size)||m.artifact.size<=0||m.artifact.size>${MAX_DOWNLOAD_SIZE})process.exit(1);let u;try{u=new URL(m.artifact.url)}catch(e){process.exit(1)};if(u.protocol!=='http:'&&u.protocol!=='https:')process.exit(1);if(u.username||u.password)process.exit(1);process.stdout.write(JSON.stringify(m));" 2>&1) || { log ERROR "Manifest validation failed"; write_state "failed" "$EXPECTED_VERSION" "Manifest validation failed"; exit 1; }

ARTIFACT_URL=$("$BUN_BIN" -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/dev/stdin','utf-8')).artifact.url)" <<< "$MANIFEST_VALIDATED")
ARTIFACT_SHA256=$("$BUN_BIN" -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/dev/stdin','utf-8')).artifact.sha256)" <<< "$MANIFEST_VALIDATED")
ARTIFACT_SIZE=$("$BUN_BIN" -e "process.stdout.write(String(JSON.parse(require('fs').readFileSync('/dev/stdin','utf-8')).artifact.size))" <<< "$MANIFEST_VALIDATED")
log INFO "Manifest valid: artifact=$(sanitize_url "$ARTIFACT_URL") size=${ARTIFACT_SIZE}"; rm -f "$TMP_MANIFEST"

# ---- 5. download artifact ----
TMP_ARCHIVE="$UPDATER_ROOT/_archive.$$.tar.gz"; rm -f "$TMP_ARCHIVE"
HTTP_CODE=$(curl -fsSL -w "%{http_code}" -o "$TMP_ARCHIVE" --max-time 120 --max-filesize "$MAX_DOWNLOAD_SIZE" "$ARTIFACT_URL" 2>/dev/null || echo "000")
[ "$HTTP_CODE" != "200" ] && { log ERROR "Artifact HTTP ${HTTP_CODE}"; write_state "failed" "$EXPECTED_VERSION" "Artifact HTTP ${HTTP_CODE}"; exit 1; }
DOWNLOAD_SIZE=$(wc -c < "$TMP_ARCHIVE" 2>/dev/null | tr -d ' ')
[ "$DOWNLOAD_SIZE" -ne "$ARTIFACT_SIZE" ] && { log ERROR "Size mismatch: ${DOWNLOAD_SIZE} != ${ARTIFACT_SIZE}"; write_state "failed" "$EXPECTED_VERSION" "Size mismatch"; exit 1; }
COMPUTED_SHA256=""; command -v sha256sum >/dev/null 2>&1 && COMPUTED_SHA256=$(sha256sum "$TMP_ARCHIVE" | awk '{print $1}')
[ -z "$COMPUTED_SHA256" ] && COMPUTED_SHA256=$(shasum -a 256 "$TMP_ARCHIVE" 2>/dev/null | awk '{print $1}')
[ "$COMPUTED_SHA256" != "$ARTIFACT_SHA256" ] && { log ERROR "SHA256 mismatch"; write_state "failed" "$EXPECTED_VERSION" "SHA256 mismatch"; exit 1; }
log INFO "Artifact verified: ${DOWNLOAD_SIZE} bytes"

# ---- 6. staging extract + install ----
write_state "installing" "$EXPECTED_VERSION"
TAR_LIST=$(tar -tzf "$TMP_ARCHIVE")
while IFS= read -r entry; do
  bad=false; [ "${entry:0:1}" = "/" ] && bad=true
  OLDIFS=$IFS; IFS='/'; set -- $entry; IFS=$OLDIFS; for p; do [ "$p" = ".." ] && bad=true; done
  [ "$bad" = "true" ] && { log ERROR "Dangerous tar entry: ${entry}"; rm -f "$TMP_ARCHIVE"; write_state "failed" "$EXPECTED_VERSION" "Dangerous tar entry"; exit 1; }
done <<< "$TAR_LIST"
tar -tvf "$TMP_ARCHIVE" 2>/dev/null | grep -qE '^[lh]' && { log ERROR "Archive contains links"; rm -f "$TMP_ARCHIVE"; write_state "failed" "$EXPECTED_VERSION" "Archive contains links"; exit 1; }
cleanup_staging; mkdir -p "$STAGING_DIR"; tar -xzf "$TMP_ARCHIVE" -C "$STAGING_DIR"; rm -f "$TMP_ARCHIVE"
STAGING_APP=""; for d in "$STAGING_DIR"/*; do [ -d "$d" ] && [ -f "$d/package.json" ] && { STAGING_APP="$d"; break; }; done
[ -z "$STAGING_APP" ] && { log ERROR "No app in archive"; write_state "failed" "$EXPECTED_VERSION" "No app in archive"; exit 1; }
log INFO "Installing deps in staging"; cd "$STAGING_APP"
install_staging_dependencies 2>&1 | redact_secrets >> "$LOG_FILE" || { log ERROR "bun install failed (see update.log for lockfile/runtime details)"; write_state "failed" "$EXPECTED_VERSION" "bun install failed (see update.log for lockfile/runtime details)"; exit 1; }
log INFO "Staging ready"

if can_rollback_code_only; then
  CODE_ONLY=true; BACKUP_PREFIX=code
  log INFO "Compatible database: backing up code only; no storage maintenance in update"
fi

# ---- 7. backup code (pre-stop) ----
write_state "backing_up" "$EXPECTED_VERSION"
BACKUP_TIMESTAMP="$(date +%Y%m%d_%H%M%S)"; BACKUP_PATH="$BACKUP_DIR/${BACKUP_PREFIX}-${BACKUP_TIMESTAMP}"; mkdir -p "$BACKUP_PATH"
log INFO "Backing up code (pre-stop)"
[ ! -d "$APP_ROOT" ] && { log ERROR "APP_ROOT missing: ${APP_ROOT}"; write_state "failed" "$EXPECTED_VERSION" "APP_ROOT missing"; exit 1; }
mkdir -p "$BACKUP_PATH/code"; sync_app_files "$APP_ROOT/" "$BACKUP_PATH/code/" 2>>"$LOG_FILE" || { log ERROR "Code backup failed"; write_state "failed" "$EXPECTED_VERSION" "Code backup failed"; exit 1; }
if [ "$CODE_ONLY" = false ]; then
  snapshot_database || { write_state "failed" "$EXPECTED_VERSION" "DB snapshot failed"; exit 1; }
else
  DB_FILE=$(resolve_db_path)
  [ -s "$DB_FILE" ] || { log ERROR "DB file missing or empty"; write_state "failed" "$EXPECTED_VERSION" "DB file missing or empty"; exit 1; }
fi

# ---- 8. stop service ----
log INFO "Stopping ${SERVICE_NAME}"
if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
  SERVICE_WAS_STOPPED=true
  systemctl stop "$SERVICE_NAME"
  systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null && { log ERROR "Stop failed"; write_state "failed" "$EXPECTED_VERSION" "Stop failed"; systemctl start "$SERVICE_NAME" 2>/dev/null || true; exit 1; }
fi
log INFO "Service stopped"

# ---- 9. deploy ----
ROLLBACK_NEEDED=true; log INFO "Deploying"
sync_app_files --checksum --delete "$STAGING_APP/" "$APP_ROOT/" 2>&1 | redact_secrets >> "$LOG_FILE" || { log ERROR "rsync deploy failed"; write_state "failed" "$EXPECTED_VERSION" "rsync failed"; exit 1; }
log INFO "Deploy done"

# ---- 10. start + health ----
write_state "restarting" "$EXPECTED_VERSION"; log INFO "Starting ${SERVICE_NAME}"; systemctl start "$SERVICE_NAME"
write_state "health_check" "$EXPECTED_VERSION"
wait_for_health "$EXPECTED_VERSION" || exit 1
# 服务已开始接受新写入，在线检查失败不能自动用旧快照覆盖当前库。
ROLLBACK_NEEDED=false; SERVICE_WAS_STOPPED=false
if [ "$CODE_ONLY" = false ]; then
  migrate_database_after_update || { write_state "failed" "$EXPECTED_VERSION" "Service is running; online database migration failed. See update.log."; exit 1; }
  verify_database_after_update || { write_state "failed" "$EXPECTED_VERSION" "Service is running; online database verification failed. See update.log."; exit 1; }
fi

# ---- 11. completed ----
CURRENT_PHASE="completed"; ROLLBACK_NEEDED=false; write_state "completed" "$EXPECTED_VERSION"
log INFO "Update done: ${CURRENT_VERSION:-none} -> ${EXPECTED_VERSION}"
BACKUP_COUNT=$(find "$BACKUP_DIR" -maxdepth 1 -type d -name "${BACKUP_PREFIX}-*" | wc -l | tr -d ' ')
[ "$BACKUP_COUNT" -gt "$KEEP_BACKUPS" ] && find "$BACKUP_DIR" -maxdepth 1 -type d -name "${BACKUP_PREFIX}-*" | sort | head -n $((BACKUP_COUNT - KEEP_BACKUPS)) | while read -r old; do log INFO "Removing old backup: $(basename "$old")"; rm -rf "$old"; done
cleanup_staging; exit 0
