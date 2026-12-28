import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BridgeWire } from "../packages/server/src/services/bridge-wire";
import { adoptCommonHistory } from "../packages/server/src/db/peer-store";

// 仅用于已追平的一对旧站点，先停止旧副站，旧主站安装追踪后可以继续接收采集。
const [file, dir, stream, cursor] = process.argv.slice(2);
if (!file || !dir || !existsSync(join(dir, "identity.pem")) || !/^[0-9a-f]{32}$/.test(stream) || !/^\d+$/.test(cursor))
  throw Error("bridge-upgrade.ts DB BRIDGE_DIR STREAM CURSOR");
const wire = new BridgeWire(dir, "peer");
if (!wire.pair.peer) throw Error("缺少旧版已配对身份");
const db = new Database(file, { readwrite: true });
try {
  db.exec("PRAGMA busy_timeout=10000");
  adoptCommonHistory(db, wire.publicKey, wire.pair.peer, stream, Number(cursor));
  console.log("历史游标已确认", cursor);
} finally {
  db.close();
}
