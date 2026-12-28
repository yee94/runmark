/**
 * Release + Updater 测试集
 * 用法: bun test ./scripts/release/__tests__/release.test.ts
 *
 * 包含: extract/pack/manifest 测试、updater 合约、
 *       完整跨平台 smoke（fake PATH 环境，真实 spawn update.sh）
 *
 * APP_ROOT 全部用 mkdtempSync(os.tmpdir()) 生成，禁止仓库/worktree 目录。
 */
import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync, statSync, mkdirSync, cpSync, rmSync, chmodSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const ROOT_DIR = join(import.meta.dir, "../../..");
const DIST_DIR = join(ROOT_DIR, "dist");
const RELEASE_SCRIPTS = join(ROOT_DIR, "scripts/release");

function run(cmd: string) { return execSync(cmd, { encoding: "utf-8", cwd: ROOT_DIR, stdio: "pipe" }); }

const pkg = JSON.parse(readFileSync(join(ROOT_DIR, "packages/server/package.json"), "utf-8"));
const TEST_VERSION = pkg.version;
const SERVER_ARCHIVE = `agent-tracker-server-v${TEST_VERSION}.tar.gz`;
const RELEASE_SETUP_TIMEOUT_MS = 30_000;
let serverArchivePrepared = false;

function prepareServerArchive() {
  if (serverArchivePrepared) return;
  run(`bash "${join(RELEASE_SCRIPTS, "package-server.sh")}" "${TEST_VERSION}"`);
  serverArchivePrepared = true;
}

function prepareServerManifest() {
  prepareServerArchive();
  run(`bun run "${join(RELEASE_SCRIPTS, "generate-manifest.ts")}" "${TEST_VERSION}"`);
}

beforeAll(() => { mkdirSync(DIST_DIR, { recursive: true }); });
afterAll(() => {
  if (!serverArchivePrepared) return;
  for (const file of [SERVER_ARCHIVE, `${SERVER_ARCHIVE}.sha256`, "server-manifest.json"]) {
    rmSync(join(DIST_DIR, file), { force: true });
  }
});

// ============================================================
describe("extract-changelog.ts", () => {
  it("extracts notes", () => { const r = run(`bun run "${join(RELEASE_SCRIPTS,"extract-changelog.ts")}" "${TEST_VERSION}"`); expect(r.length).toBeGreaterThan(50); expect(r).not.toContain("Unreleased"); });
  it("rejects invalid semver", () => { expect(() => run(`bun run "${join(RELEASE_SCRIPTS,"extract-changelog.ts")}" "x.y.z"`)).toThrow(); });
  it("fails for missing version", () => { expect(() => run(`bun run "${join(RELEASE_SCRIPTS,"extract-changelog.ts")}" "99.99.99"`)).toThrow(); });
});

// ============================================================
describe("package-server.sh", () => {
  beforeAll(prepareServerArchive, RELEASE_SETUP_TIMEOUT_MS);
  it("creates recursive tar.gz", () => {
    const ap = join(DIST_DIR,SERVER_ARCHIVE); expect(existsSync(ap)).toBe(true); expect(statSync(ap).size).toBeGreaterThan(1000);
    const list = run(`tar -tzf "${ap}"`);
    ["package.json","bun.lock","packages/shared/src/index.ts","packages/server/src/index.ts","packages/server/src/routes/ingest.ts","packages/server/public/index.html","packages/server/public/modules/"].forEach(f => expect(list).toContain(f));
    ["node_modules","__tests__","data/","dist/",".log",".db"].forEach(f => expect(list).not.toContain(f));
  });
  it("valid sha256", () => { expect(readFileSync(join(DIST_DIR,`${SERVER_ARCHIVE}.sha256`),"utf-8").trim()).toMatch(/^[a-f0-9]{64}\s+agent-tracker-server/); });
  it("supports frozen production install", () => {
    const temp = mkdtempSync(join(tmpdir(), "runmark-release-install-"));
    try {
      run(`tar -xzf "${join(DIST_DIR,SERVER_ARCHIVE)}" -C "${temp}"`);
      const result = spawnSync("bun", ["install", "--production", "--frozen-lockfile"], { cwd: join(temp, "agent-tracker-server"), encoding: "utf-8" });
      expect(result.status).toBe(0);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, RELEASE_SETUP_TIMEOUT_MS);
});

// ============================================================
describe("generate-manifest.ts (schemaVersion 1)", () => {
  beforeAll(prepareServerArchive, RELEASE_SETUP_TIMEOUT_MS);
  it("schemaVersion=1, artifact.url", () => {
    run(`bun run "${join(RELEASE_SCRIPTS,"generate-manifest.ts")}" "${TEST_VERSION}"`);
    const m = JSON.parse(readFileSync(join(DIST_DIR,"server-manifest.json"),"utf-8"));
    expect(m.schemaVersion).toBe(1); expect(m.version).toBe(TEST_VERSION);
    expect(m.artifact.url).toMatch(/^https:\/\/.+\/releases\/.+\/agent-tracker-server-v.+\.tar\.gz$/);
    expect(m.artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(m.manualOnly).toBe(true);
    expect(m.downloadBytes).toBe(statSync(join(DIST_DIR, SERVER_ARCHIVE)).size);
    expect(m.artifact.size).toBeUndefined();
    expect(m.notes.length).toBeGreaterThan(10);
    expect(new TextEncoder().encode(m.notes).byteLength).toBeLessThanOrEqual(65536);
    expect(m.archive).toBeUndefined();
  });
  it("ARTIFACT_BASE_URL override", () => { run(`ARTIFACT_BASE_URL=https://test.example.com bun run "${join(RELEASE_SCRIPTS,"generate-manifest.ts")}" "${TEST_VERSION}"`); expect(JSON.parse(readFileSync(join(DIST_DIR,"server-manifest.json"),"utf-8")).artifact.url).toContain("test.example.com"); });
  it("rejects build metadata", () => { expect(() => run(`bun run "${join(RELEASE_SCRIPTS,"generate-manifest.ts")}" "1.2.3+build"`)).toThrow(); });
  it("ARTIFACT_BASE_URL must be https", () => { const r = spawnSync("bun",["run",join(RELEASE_SCRIPTS,"generate-manifest.ts"),TEST_VERSION],{env:{...process.env,ARTIFACT_BASE_URL:"http://bad.example.com"},encoding:"utf-8",cwd:ROOT_DIR}); expect(r.status).not.toBe(0); });
});

// ============================================================
// ============================================================
describe("create-release-notes.sh", () => {
  beforeAll(prepareServerManifest, RELEASE_SETUP_TIMEOUT_MS);
  afterAll(() => { try{unlinkSync(join(DIST_DIR,"release-body.md"))}catch{} });
  it("generates release-body.md",()=>{run(`bash "${join(RELEASE_SCRIPTS,"create-release-notes.sh")}" "${TEST_VERSION}"`);expect(readFileSync(join(DIST_DIR,"release-body.md"),"utf-8").length).toBeGreaterThan(10);});
});

describe("Runmark Server Docker artifact", () => {
  it("defines an unprivileged runtime image with persistent data and health checks", () => {
    const dockerfile = readFileSync(join(ROOT_DIR, "Dockerfile"), "utf-8");
    expect(dockerfile).toContain("FROM oven/bun:1.3.14-alpine AS builder");
    expect(dockerfile).toContain("USER bun");
    expect(dockerfile).toContain('VOLUME ["/app/data"]');
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain("AGENT_TRACKER_UPDATE_ENABLED=false");
    expect(dockerfile).toContain("AGENT_TRACKER_UPDATE_STATE_PATH=/app/data/update-state.json");
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/runmark-entrypoint"]');
    const entrypoint = readFileSync(join(ROOT_DIR, "docker-entrypoint.sh"), "utf-8");
    expect(entrypoint).toContain('""|dev-key-change-me)');
    const rejected = spawnSync("sh", [join(ROOT_DIR, "docker-entrypoint.sh"), "true"], { cwd: ROOT_DIR, env: { ...process.env, AGENT_TRACKER_API_KEY: "dev-key-change-me" }, encoding: "utf-8" });
    expect(rejected.status).not.toBe(0);
    const accepted = spawnSync("sh", [join(ROOT_DIR, "docker-entrypoint.sh"), "true"], { cwd: ROOT_DIR, env: { ...process.env, AGENT_TRACKER_API_KEY: "strong-test-key" }, encoding: "utf-8" });
    expect(accepted.status).toBe(0);
    const canonical = spawnSync("sh", [join(ROOT_DIR, "docker-entrypoint.sh"), "true"], { cwd: ROOT_DIR, env: { ...process.env, RUNMARK_API_KEY: "strong-test-key", AGENT_TRACKER_API_KEY: "dev-key-change-me" }, encoding: "utf-8" });
    expect(canonical.status).toBe(0);
    const emptyCanonical = spawnSync("sh", [join(ROOT_DIR, "docker-entrypoint.sh"), "true"], { cwd: ROOT_DIR, env: { ...process.env, RUNMARK_API_KEY: "", AGENT_TRACKER_API_KEY: "strong-test-key" }, encoding: "utf-8" });
    expect(emptyCanonical.status).not.toBe(0);
    expect(dockerfile).toContain("process.env.RUNMARK_PORT??process.env.AGENT_TRACKER_PORT");
  });

});

// ============================================================
describe("updater parameter & contract tests", () => {
  const updaterScript = join(ROOT_DIR, "deploy/runmark-update.sh");
  it("bash -n syntax check", () => { run(`bash -n "${updaterScript}"`); });
  it("git worktree protection", () => { const s=readFileSync(updaterScript,"utf-8"); expect(s).toContain(".git'"); expect(s).toContain("APP_ROOT is a git repository"); });
  it("flock fail-closed", () => { const s=readFileSync(updaterScript,"utf-8"); expect(s).toContain("flock not available"); expect(s).not.toContain("skipping lock"); });
  it("rollback exclusions", () => { const s=readFileSync(updaterScript,"utf-8"); expect(s).toContain("packages/server/data/"); expect(s).toContain("*.log"); });
  it("HEALTH_TIMEOUT env-overridable", () => { expect(readFileSync(updaterScript,"utf-8")).toContain("AGENT_TRACKER_UPDATE_HEALTH_TIMEOUT"); });
  it("backup before stop", () => { const s=readFileSync(updaterScript,"utf-8"); expect(s.indexOf("pre-stop")).toBeGreaterThan(0); expect(s.indexOf("Stopping ${SERVICE_NAME}")).toBeGreaterThan(s.indexOf("pre-stop")); });
  it("creates a validated SQLite snapshot before stopping the service", () => { const s=readFileSync(updaterScript,"utf-8"); expect(s).toContain(".backup '$snapshot'"); expect(s).toContain('PRAGMA integrity_check;'); expect(s.indexOf("snapshot_database ||")).toBeLessThan(s.indexOf("Stopping ${SERVICE_NAME}")); expect(s).toContain("verify_database_after_update ||"); expect(s).toContain("Updated DB session count decreased"); });
});

// ============================================================
// 完整跨平台 smoke 测试
// ============================================================
describe("updater full smoke (fake PATH, real spawn)", () => {
  const updaterScript = join(ROOT_DIR, "deploy/runmark-update.sh");

  // Real bun binary path
  const realBun = process.execPath;

  // ---------- fixture helpers ----------

  /** Create fake bin directory with flock, sleep, rsync, systemctl, curl */
  function createFakeBin(binDir: string) {
    mkdirSync(binDir, { recursive: true });

    // flock: succeed
    writeFileSync(join(binDir, "flock"), '#!/bin/bash\nexit 0\n');
    // sleep: no-op
    writeFileSync(join(binDir, "sleep"), '#!/bin/bash\nexit 0\n');
    // sqlite3: emulate consistent .backup snapshots and integrity checks
    writeFileSync(join(binDir, "sqlite3"), `#!/bin/bash
if [ -n "$MOCK_SQLITE_CALLS" ]; then echo "$*" >> "$MOCK_SQLITE_CALLS"; fi
[ "$1" = "-cmd" ] && shift 2
[ "$1" = "-readonly" ] && shift
source="$1"; command="$2"
if [[ "$command" == .backup* ]]; then
  target="\${command#.backup }"
  target=$(printf '%s' "$target" | tr -d "'")
  cp "$source" "$target"
elif [ "$command" = "PRAGMA integrity_check;" ]; then
  if [ "$source" = "$MOCK_VERIFY_FAILURE_DB" ]; then echo 'Error: database is locked' >&2; exit 1; fi
  [ -s "$source" ] && echo ok || exit 1
elif [[ "$command" == "SELECT COUNT(*) FROM "* ]]; then
  echo 1
fi
`);
    // rsync: copy fixture trees while preserving updater exclusions
    writeFileSync(join(binDir, "rsync"), `#!/bin/bash
set -e
prev=""; last=""; delete=false
for arg in "$@"; do
  [ "$arg" = "--delete" ] && delete=true
  prev="$last"; last="$arg"
done
src="$prev"; dst="$last"
keep="$(mktemp -d)"
[ -f "$dst/.env" ] && cp "$dst/.env" "$keep/.env"
[ -f "$dst/.env.local" ] && cp "$dst/.env.local" "$keep/.env.local"
if [ -d "$dst/packages/server/data" ]; then
  mkdir -p "$keep/data"
  cp -R "$dst/packages/server/data/." "$keep/data/"
fi
if [ "$delete" = "true" ]; then rm -rf "$dst"; fi
mkdir -p "$dst"
cp -R "$src/." "$dst/"
rm -rf "$dst/packages/server/data" "$dst/.env" "$dst/.env.local"
[ -f "$keep/.env" ] && cp "$keep/.env" "$dst/.env"
[ -f "$keep/.env.local" ] && cp "$keep/.env.local" "$dst/.env.local"
if [ -d "$keep/data" ]; then
  mkdir -p "$dst/packages/server/data"
  cp -R "$keep/data/." "$dst/packages/server/data/"
fi
rm -rf "$keep"
`);

    for (const f of ["flock", "sleep", "sqlite3", "rsync"]) chmodSync(join(binDir, f), 0o755);
  }

  /** Create systemctl with state tracking */
  function createFakeSystemctl(binDir: string, statePath: string, logPath: string) {
    writeFileSync(join(binDir, "systemctl"), `#!/bin/bash
LOG="${logPath}"; STATE="${statePath}"
echo "$(date +%s) $*" >> "$LOG"
case "$1" in
  is-active) [ -f "$STATE" ] && exit 0 || exit 1 ;;
  stop) rm -f "$STATE"; exit 0 ;;
  start)
    touch "$STATE"
    if [ -n "$MOCK_LIVE_DB" ] && [ "$(grep -c ' start ' "$LOG")" = 1 ]; then
      echo 'new live writes' >> "$MOCK_LIVE_DB"
    fi
    exit 0 ;;
  enable) exit 0 ;;
  daemon-reload) exit 0 ;;
  restart) rm -f "$STATE"; touch "$STATE"; exit 0 ;;
  status) exit 0 ;;
  *) exit 0 ;;
esac`);
    chmodSync(join(binDir, "systemctl"), 0o755);
    // Start active
    writeFileSync(statePath, "");
  }

  /** Create fake curl that serves manifest, archive, and health */
  function createFakeCurl(binDir: string, manifestPath: string, archivePath: string, healthVersion: string, unavailableHealthPolls = 0) {
    writeFileSync(join(binDir, "curl"), `#!/bin/bash
url=""; outfile=""; hasOut=false
while [ $# -gt 0 ]; do
  case "$1" in
    -o) outfile="$2"; hasOut=true; shift 2 ;;
    -w) shift 2 ;;
    -f|-s|-S|-L) shift ;;
    --max-time) shift 2 ;;
    --max-filesize) shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  */server-manifest.json)
    [ "$hasOut" = "true" ] && cp "${manifestPath}" "$outfile"
    echo 200 ;;
  */archive.tar.gz)
    [ "$hasOut" = "true" ] && cp "${archivePath}" "$outfile"
    echo 200 ;;
  *health*)
    count_file="${join(binDir, "_health_polls")}"
    count=0
    if [ -f "$count_file" ]; then read -r count < "$count_file"; fi
    echo "$((count + 1))" > "$count_file"
    if [ "$count" -lt ${unavailableHealthPolls} ]; then exit 7; fi
    if [ "$hasOut" = "true" ]; then
      echo '{"status":"ok","version":"${healthVersion}"}' > "$outfile"
      echo 200
    else
      echo '{"status":"ok","version":"${healthVersion}"}'
    fi
    ;;
  *) echo 000 ;;
esac`);
    chmodSync(join(binDir, "curl"), 0o755);
  }

  /** Create fake BUN_BIN: install → 0, else delegate to real bun */
  function createFakeBun(binDir: string) {
    writeFileSync(join(binDir, "bun"), `#!/bin/bash
if [ "$1" = "install" ]; then exit 0; fi
exec "${realBun}" "$@"`);
    chmodSync(join(binDir, "bun"), 0o755);
  }

  /** Build minimal old app at appDir */
  function buildOldApp(appDir: string) {
    mkdirSync(join(appDir, "packages/server/src"), { recursive: true });
    mkdirSync(join(appDir, "packages/server/public"), { recursive: true });
    mkdirSync(join(appDir, "packages/server/data"), { recursive: true });
    mkdirSync(join(appDir, "packages/shared/src"), { recursive: true });

    writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "test", type: "module", workspaces: ["packages/*"] }));
    writeFileSync(join(appDir, "bun.lock"), '{"lockfileVersion":1}');
    writeFileSync(join(appDir, "tsconfig.json"), "{}");
    writeFileSync(join(appDir, "packages/shared/package.json"), JSON.stringify({ name: "@agent-tracker/shared", version: "1.1.0", main: "./src/index.ts" }));
    writeFileSync(join(appDir, "packages/shared/src/index.ts"), "export const v=1;");
    writeFileSync(join(appDir, "packages/server/package.json"), JSON.stringify({ name: "@agent-tracker/server", version: "1.0.0", type: "module" }));
    writeFileSync(join(appDir, "packages/server/src/index.ts"), "// placeholder");
    writeFileSync(join(appDir, "packages/server/public/index.html"), "<html></html>");
    writeFileSync(join(appDir, ".env"), "AGENT_TRACKER_PORT=19999\nAGENT_TRACKER_DB_PATH=packages/server/data/test.db\n");
    writeFileSync(join(appDir, "packages/server/data/test.db"), "old-db-content-v1.0.0");
  }

  /** Build target tar.gz (version 1.1.0) and return { archivePath, sha256, size } */
  function buildTargetArchive(appDir: string, workDir: string, databaseRollbackMinVersion?: string) {
    // Update server package to 1.1.0 for tar
    writeFileSync(join(appDir, "packages/server/package.json"), JSON.stringify({ name: "@agent-tracker/server", version: "1.1.0", type: "module", databaseRollbackMinVersion }));

    const staging = join(workDir, "_staging");
    mkdirSync(join(staging, "agent-tracker-server/packages/shared/src"), { recursive: true });
    mkdirSync(join(staging, "agent-tracker-server/packages/server/src"), { recursive: true });
    mkdirSync(join(staging, "agent-tracker-server/packages/server/public"), { recursive: true });

    for (const f of ["package.json", "bun.lock", "tsconfig.json"])
      cpSync(join(appDir, f), join(staging, "agent-tracker-server", f));
    cpSync(join(appDir, "packages/shared/package.json"), join(staging, "agent-tracker-server/packages/shared/package.json"));
    cpSync(join(appDir, "packages/shared/src/index.ts"), join(staging, "agent-tracker-server/packages/shared/src/index.ts"));
    cpSync(join(appDir, "packages/server/package.json"), join(staging, "agent-tracker-server/packages/server/package.json"));
    cpSync(join(appDir, "packages/server/src/index.ts"), join(staging, "agent-tracker-server/packages/server/src/index.ts"));
    cpSync(join(appDir, "packages/server/public/index.html"), join(staging, "agent-tracker-server/packages/server/public/index.html"));

    const archive = join(workDir, "_archive.tar.gz");
    execSync(`tar -czf "${archive}" -C "${staging}" agent-tracker-server`, { encoding: "utf-8" });
    rmSync(staging, { recursive: true, force: true });

    // Restore old version in app
    writeFileSync(join(appDir, "packages/server/package.json"), JSON.stringify({ name: "@agent-tracker/server", version: "1.0.0", type: "module" }));

    const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
    const sz = statSync(archive).size;
    return { archivePath: archive, sha256: sha, size: sz };
  }

  /** Build manifest JSON file */
  function buildManifest(version: string, sha256: string, size: number, workDir: string) {
    const p = join(workDir, "_manifest.json");
    writeFileSync(p, JSON.stringify({
      schemaVersion: 1, version, publishedAt: new Date().toISOString(), notes: "smoke test",
      artifact: { url: "http://fake/archive.tar.gz", sha256, size },
    }));
    return p;
  }

  // ===== SUCCESS TEST =====
  it.each(["verified", "locked", "compatible"])("slow startup preserves the DB (%s)", (scenario) => {
    // All roots from system tmp
    const appDir = mkdtempSync(join(tmpdir(), "updt-smoke-app-"));
    const updDir = mkdtempSync(join(tmpdir(), "updt-smoke-upd-"));
    try {
      // Guard: realpath must be in system tmp
      for (const d of [appDir, updDir]) {
        const rp = realpathSync(d);
        expect(rp.startsWith(realpathSync(tmpdir()))).toBe(true);
      }

      // Build fixtures
      buildOldApp(appDir);
      const { archivePath, sha256, size } = buildTargetArchive(appDir, updDir, scenario === "compatible" ? "1.0.0" : undefined);
      const archivedPkg = JSON.parse(execSync(`tar -xOf "${archivePath}" agent-tracker-server/packages/server/package.json`, { encoding: "utf-8" }));
      expect(archivedPkg.version).toBe("1.1.0");
      const manifestPath = buildManifest("1.1.0", sha256, size, updDir);

      // Fake PATH
      createFakeBin(updDir);
      const svcState = join(updDir, "_svc_state");
      const svcLog = join(updDir, "_svc_log");
      createFakeSystemctl(updDir, svcState, svcLog);
      createFakeCurl(updDir, manifestPath, archivePath, "1.1.0", 16);
      createFakeBun(updDir);

      // State file
      const stateFile = join(updDir, "update-state.json");
      writeFileSync(stateFile, JSON.stringify({ phase: "idle", version: null, startedAt: null, completedAt: null, error: null }));

      // Run updater
      const result = spawnSync("bash", [updaterScript,
        "--manifest-url", "http://localhost:1/server-manifest.json",
        "--expected-version", "1.1.0",
        "--state-file", stateFile,
        "--app-root", appDir,
        "--service-name", "agent-tracker",
      ], {
        env: {
          ...process.env,
          BUN_BIN: join(updDir, "bun"),
          UPDATER_ROOT: updDir,
          HOME: process.env.HOME,
          PATH: `${updDir}:${process.env.PATH}`,
          AGENT_TRACKER_UPDATE_HEALTH_TIMEOUT: "",
          AGENT_TRACKER_UPDATE_HEALTH_POLL_INTERVAL: "",
          MOCK_VERIFY_FAILURE_DB: scenario !== "verified" ? join(appDir, "packages/server/data/test.db") : "",
          MOCK_SQLITE_CALLS: join(updDir, "sqlite-calls"),
        },
        cwd: ROOT_DIR,
        timeout: 30_000,
      });

      const appPkg = JSON.parse(readFileSync(join(appDir, "packages/server/package.json"), "utf-8"));
      const verificationFails = scenario === "locked";
      if (result.status !== (verificationFails ? 1 : 0) || appPkg.version !== "1.1.0") {
        console.error("STDOUT:", result.stdout?.toString().slice(0, 2000));
        console.error("STDERR:", result.stderr?.toString().slice(0, 2000));
        console.error("UPDATE LOG:", readFileSync(join(updDir, "update.log"), "utf-8").slice(0, 4000));
      }

      // Assertions
      expect(result.status).toBe(verificationFails ? 1 : 0);

      // App version updated
      expect(appPkg.version).toBe("1.1.0");

      // DB preserved (data dir excluded from rsync --delete)
      expect(existsSync(join(appDir, "packages/server/data/test.db"))).toBe(true);
      expect(readFileSync(join(appDir, "packages/server/data/test.db"), "utf-8")).toBe("old-db-content-v1.0.0");

      // State completed
      const state = JSON.parse(readFileSync(stateFile, "utf-8"));
      expect(state.phase).toBe(verificationFails ? "failed" : "completed");
      expect(state.version).toBe("1.1.0");
      if (verificationFails) expect(state.error).toContain("Service is running");
      expect(existsSync(join(updDir, "sqlite-calls"))).toBe(scenario !== "compatible");

      // systemctl logged stop then start
      const svcLogContent = readFileSync(svcLog, "utf-8");
      expect(svcLogContent).toContain("stop");
      expect(svcLogContent).toContain("start");
      expect(svcLogContent.match(/ stop /g)).toHaveLength(1);

    } finally {
      rmSync(appDir, { recursive: true, force: true });
      rmSync(updDir, { recursive: true, force: true });
    }
  }, 15_000);

  // ===== ROLLBACK TEST =====
  it.each(["snapshot", "compatible"])("failed startup rolls back using %s mode", (mode) => {
    const appDir = mkdtempSync(join(tmpdir(), "updt-roll-app-"));
    const updDir = mkdtempSync(join(tmpdir(), "updt-roll-upd-"));
    try {
      for (const d of [appDir, updDir]) {
        expect(realpathSync(d).startsWith(realpathSync(tmpdir()))).toBe(true);
      }

      // Build old app with DB + wal + shm
      buildOldApp(appDir);
      // Add wal/shm files that new deploy might leave behind
      writeFileSync(join(appDir, "packages/server/data/test.db-wal"), "old-wal-content");
      writeFileSync(join(appDir, "packages/server/data/test.db-shm"), "old-shm-content");

      const { archivePath, sha256, size } = buildTargetArchive(appDir, updDir, mode === "compatible" ? "1.0.0" : "1.0.1");
      const manifestPath = buildManifest("1.1.0", sha256, size, updDir);

      // Fake PATH — curl always returns version 1.0.0 for health
      createFakeBin(updDir);
      const svcState = join(updDir, "_svc_state");
      const svcLog = join(updDir, "_svc_log");
      createFakeSystemctl(updDir, svcState, svcLog);
      // curl returns OLD version, so updater never sees 1.1.0 → triggers rollback
      createFakeCurl(updDir, manifestPath, archivePath, "1.0.0");
      createFakeBun(updDir);

      const stateFile = join(updDir, "update-state.json");
      writeFileSync(stateFile, JSON.stringify({ phase: "idle", version: null, startedAt: null, completedAt: null, error: null }));

      const result = spawnSync("bash", [updaterScript,
        "--manifest-url", "http://localhost:1/server-manifest.json",
        "--expected-version", "1.1.0",
        "--state-file", stateFile,
        "--app-root", appDir,
        "--service-name", "agent-tracker",
      ], {
        env: {
          ...process.env,
          BUN_BIN: join(updDir, "bun"),
          UPDATER_ROOT: updDir,
          AGENT_TRACKER_BACKUP_MODE: "sqlite",
          HOME: process.env.HOME,
          PATH: `${updDir}:${process.env.PATH}`,
          AGENT_TRACKER_UPDATE_HEALTH_TIMEOUT: "2",
          AGENT_TRACKER_UPDATE_HEALTH_POLL_INTERVAL: "1",
          MOCK_LIVE_DB: join(appDir, "packages/server/data/test.db"),
          MOCK_SQLITE_CALLS: join(updDir, "sqlite-calls"),
        },
        cwd: ROOT_DIR,
        timeout: 30_000,
      });

      if (result.status === 0) {
        console.error("Expected non-zero but got 0. STDOUT:", result.stdout?.toString().slice(0, 2000));
      }

      // Should be non-zero (health check failed after timeout)
      expect(result.status).not.toBe(0);

      // App version restored to 1.0.0
      const appPkg = JSON.parse(readFileSync(join(appDir, "packages/server/package.json"), "utf-8"));
      expect(appPkg.version).toBe("1.0.0");

      // DB restored to old content
      const dbPath = join(appDir, "packages/server/data/test.db");
      expect(existsSync(dbPath)).toBe(true);
      expect(readFileSync(dbPath, "utf-8")).toBe(mode === "compatible" ? "old-db-content-v1.0.0new live writes\n" : "old-db-content-v1.0.0");

      // The consistent snapshot contains committed WAL data in the main DB.
      expect(existsSync(dbPath + "-wal")).toBe(mode === "compatible");
      expect(existsSync(dbPath + "-shm")).toBe(mode === "compatible");
      expect(existsSync(join(updDir, "sqlite-calls"))).toBe(mode !== "compatible");

      // State reflects rollback
      const state = JSON.parse(readFileSync(stateFile, "utf-8"));
      expect(state.phase).toBe("rolled_back");

    } finally {
      rmSync(appDir, { recursive: true, force: true });
      rmSync(updDir, { recursive: true, force: true });
    }
  }, 15_000);
});
