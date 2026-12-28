import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { initializePayloadStorage, verifyPayloads } from "../packages/server/src/db/payloads";
import { migratePayloads, inlinePayloads } from "../packages/server/src/db/storage-maintenance";
import { backupStorage, restoreStorage } from "../packages/server/src/db/storage-backup";
import { convertStorage, refreshPackedStorage } from "../packages/server/src/db/storage-conversion";
import { buildMessageSearch } from "../packages/server/src/db/message-search";
import { verifyMessageTools } from "../packages/server/src/db/message-tools";
import { verifyEventBodies } from "../packages/server/src/db/event-blocks";

function main() {
  const [command, ...args] = process.argv.slice(2);
  const commands = ["enable", "upgrade", "migrate", "inline", "verify", "backup", "backup-delta", "pack", "unpack", "compact-tail", "index-search"];
  if (command === "--help" || command === "help") {
    return { usage: `bun scripts/sqlite-storage.ts <${commands.join("|")}> --db PATH [--batch-size N] [--max-batches N] [--out NEW_DIRECTORY]; restore --manifest PATH --out NEW_DIRECTORY` };
  }
  if (command !== "restore" && !commands.includes(command)) throw new Error(`Unknown storage command: ${command}`);
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!["--db", "--out", "--manifest", "--baseline-manifest", "--batch-size", "--max-batches"].includes(key) || !value || value.startsWith("--") || options.has(key)) throw new Error(`Invalid or duplicate option: ${key}`);
    options.set(key, value);
  }
  const required = (name: string) => {
    const value = options.get(name);
    if (!value) throw new Error(`${command} requires ${name}`);
    return value;
  };
  const positive = (name: string, fallback: number) => {
    if (!options.has(name)) return fallback;
    const value = Number(options.get(name));
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
    return value;
  };
  if (command === "restore") return restoreStorage(required("--manifest"), required("--out"));
  const path = required("--db");
  if (!existsSync(path)) throw new Error("An existing --db path is required");
  const readOnly = ["verify", "backup", "backup-delta", "pack", "unpack"].includes(command);
  let db = new Database(path, readOnly ? { readonly: true } : { readwrite: true });
  if (readOnly) {
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    } catch (error) {
      db.close();
      if ((error as { code?: string }).code !== "SQLITE_CANTOPEN") throw error;
      // WAL 数据库没有侧文件时，部分 SQLite 只读连接无法建立共享内存。
      db = new Database(path, { readwrite: true });
      try {
        db.exec("PRAGMA busy_timeout=5000");
        db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
      } catch (retryError) { db.close(); throw retryError; }
    }
  }
  try {
    if (!readOnly) db.exec("PRAGMA busy_timeout=5000");
    const batchSize = positive("--batch-size", 500);
    switch (command) {
      case "compact-tail": return refreshPackedStorage(db);
      case "index-search": return buildMessageSearch(db);
      case "pack":
      case "unpack": return convertStorage(db, required("--out"), command === "pack");
      case "enable":
        db.transaction(() => initializePayloadStorage(db, true)).immediate();
        return { enabled: true };
      case "verify": {
        const baselinePath = options.get("--baseline-manifest");
        let baseline: { count: number; hash: string } | undefined;
        if (baselinePath) {
          const manifest = JSON.parse(readFileSync(baselinePath, "utf8"));
          baseline = manifest.foreignKeys;
          if (![1, 2].includes(manifest.version) || !baseline || !Number.isSafeInteger(baseline.count) || baseline.count < 0 || !/^[a-f0-9]{64}$/.test(baseline.hash)) throw new Error("Invalid foreign key baseline manifest");
        }
        return db.transaction(() => {
          verifyMessageTools(db);
          verifyEventBodies(db);
          return verifyPayloads(db, baseline);
        })();
      }
      case "migrate": return migratePayloads(db, batchSize, positive("--max-batches", Infinity));
      case "upgrade": return migratePayloads(db, batchSize, positive("--max-batches", Infinity), true);
      case "inline": return inlinePayloads(db, batchSize);
      case "backup": return backupStorage(db, required("--out"));
      case "backup-delta": return backupStorage(db, required("--out"), true);
    }
  } finally { db.close(); }
}

try { console.log(JSON.stringify(main())); }
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
