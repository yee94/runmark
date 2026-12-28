import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { checkpoint, initCheckpoint, origin, removeLog } from "../db/bridge-log";
import { foreignKeySummary, shardPath, verifyPayloads } from "../db/payloads";
import { verifyEventBodies } from "../db/event-blocks";
import { verifyMessageTools } from "../db/message-tools";
import type { BridgeWire } from "./bridge-wire";

export const chunkSize = 1024 * 1024;
type FileEntry = { name: string; size: number; hash: string };
type Seed = { stream: string; cursor: number; files: FileEntry[]; foreignKeys: ReturnType<typeof foreignKeySummary> };

function inspect(root: string, name: string): FileEntry {
  const path = join(root, name),
    fd = openSync(path, "r");
  const digest = createHash("sha256"),
    buffer = Buffer.alloc(chunkSize);
  try {
    let n;
    while ((n = readSync(fd, buffer, 0, buffer.length, null))) digest.update(buffer.subarray(0, n));
    fsyncSync(fd);
    return { name, size: statSync(path).size, hash: digest.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

/** 由主站子进程建立一致性基线，避免在请求线程执行整库 VACUUM。 */
export function prepareSeed(path: string, root: string) {
  const stage = root + ".building";
  if (existsSync(root)) throw new Error("Seed already exists");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "main.db.payloads"), { recursive: true, mode: 0o700 });
  const source = new Database(path, { readonly: true });
  try {
    const main = join(stage, "main.db");
    source.query("VACUUM INTO ?").run(main);
    const db = new Database(main, { readwrite: true });
    const files: FileEntry[] = [];
    const { stream, head: cursor } = origin(db);
    const foreignKeys = foreignKeySummary(db);
    let months: string[];
    try {
      db.exec("PRAGMA secure_delete=ON");
      db.exec("DELETE FROM schema_migrations WHERE name='peer_message_origins'");
      removeLog(db);
      db.exec(`DROP TABLE IF EXISTS bridge_seen; DROP TABLE IF EXISTS bridge_receipts; DELETE FROM cursor_cookies; DELETE FROM cursor_sync_jobs; DELETE FROM cursor_usage_events;
        DELETE FROM cursor_enrich_queue; DELETE FROM project_board_publications; DELETE FROM project_board_publication_targets;
        DELETE FROM public_stats_pending; DELETE FROM public_stats_sync; DELETE FROM session_shares; DELETE FROM project_board_shares;
        UPDATE agent_providers SET api_key=NULL;`);
      initCheckpoint(db, stream, cursor);
      months = db
        .query<{ month: string }, []>("SELECT DISTINCT month FROM payload_refs ORDER BY month")
        .all()
        .map((r) => r.month);
      db.exec("VACUUM; PRAGMA journal_mode=WAL");
    } finally {
      db.close();
    }
    files.push(inspect(stage, "main.db"));
    for (const month of months) {
      const shard = new Database(shardPath(source, month), { readonly: true });
      const name = `main.db.payloads/${month}.db`;
      try {
        shard.exec("PRAGMA busy_timeout=10000");
        shard.query("VACUUM INTO ?").run(join(stage, name));
      } finally {
        shard.close();
      }
      files.push(inspect(stage, name));
    }
    writeFileSync(join(stage, "manifest.json"), JSON.stringify({ stream, cursor, files, foreignKeys } satisfies Seed), {
      mode: 0o600,
    });
    renameSync(stage, root);
  } finally {
    source.close();
  }
}

/** 基线只落到新的私有目录。分块请求绑定清单，重启时从最后一个完整块继续。 */
export async function receiveSeed(wire: BridgeWire, report: (bytes: number, total: number) => void) {
  const manifest = await wire.request({ kind: "manifest" });
  const seed: Seed = JSON.parse(manifest.toString());
  if (!seed.files?.length || seed.files[0].name !== "main.db") throw new Error("基线尚未就绪");
  const id = createHash("sha256").update(manifest).digest("hex");
  const stage = join(wire.directory, `incoming-${id}`),
    dest = join(wire.directory, "replica");
  if (existsSync(dest)) throw new Error("已存在副本，拒绝覆盖");
  mkdirSync(join(stage, "main.db.payloads"), { recursive: true, mode: 0o700 });
  const total = seed.files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  for (const [index, file] of seed.files.entries()) {
    if (
      !/^(main\.db|main\.db\.payloads\/\d{4}-\d{2}\.db)$/.test(file.name) ||
      !Number.isSafeInteger(file.size) ||
      file.size <= 0
    )
      throw new Error("无效基线文件");
    const path = join(stage, file.name);
    let offset = existsSync(path) ? statSync(path).size : 0;
    if (offset !== file.size && offset % chunkSize) {
      rmSync(path);
      offset = 0;
    }
    const fd = openSync(path, "a", 0o600);
    try {
      while (offset < file.size) {
        report(done + offset, total);
        const body = await wire.request({ kind: "chunk", id, index, offset });
        if (body.length !== Math.min(chunkSize, file.size - offset)) throw new Error("基线分块不完整");
        writeFileSync(fd, body);
        offset += body.length;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (inspect(stage, file.name).hash !== file.hash) {
      rmSync(path);
      throw new Error("基线文件校验失败");
    }
    done += offset;
  }
  report(done, total);
  const verify = Bun.spawn(
    [process.execPath, join(import.meta.dir, "bridge-seed.ts"), "verify", stage, manifest.toString()],
    { stderr: "inherit" }
  );
  if ((await verify.exited) !== 0) throw new Error("基线完整性校验失败");
  if (!wire.pair.enabled) throw new Error("同步已暂停");
  renameSync(stage, dest);
  const parent = openSync(dirname(dest), "r");
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

function verifySeed(stage: string, seed: Seed) {
  // 刚落盘的 WAL 快照尚无 shm，需要允许 SQLite 初始化侧文件。
  const db = new Database(join(stage, "main.db"), { readwrite: true });
  try {
    const pos = checkpoint(db);
    if (pos.stream !== seed.stream || pos.cursor !== seed.cursor) throw new Error("基线游标不匹配");
    verifyEventBodies(db);
    verifyMessageTools(db);
    verifyPayloads(db, seed.foreignKeys);
  } finally {
    db.close();
  }
}

if (import.meta.main && process.argv[2] === "verify") verifySeed(process.argv[3], JSON.parse(process.argv[4]));
if (import.meta.main && process.argv[2] === "prepare") prepareSeed(process.argv[3], process.argv[4]);
