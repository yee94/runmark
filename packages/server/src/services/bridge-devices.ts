import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../db/payloads";
import { BridgeWire } from "./bridge-wire";
import { progress, type Page } from "../db/peer-store";

type Sample = { at: number; bytes: number; sending?: number; receiving?: number };

// 每台设备保留最近一分钟的进度采样，断线、重扫或暂停后重新估速。
export class HistoryMeter {
  private samples: Sample[] = [];
  private latest?: ReturnType<typeof progress>;

  update(sent: Page, received: Page, bytes: number, at = Date.now()) {
    const state = this.latest = progress(sent, received);
    const last = this.samples.at(-1);
    if (!state.scanning || (last && (at - last.at > 30000 || at < last.at ||
        (state.sending && state.sending.done < (last.sending ?? 0)) ||
        (state.receiving && state.receiving.done < (last.receiving ?? 0))))) this.samples = [];
    if (state.scanning && (!this.samples.length || at - last!.at >= 1000)) {
      this.samples = this.samples.filter(s => s.at >= at - 60000);
      this.samples.push({ at, bytes, sending: state.sending?.done, receiving: state.receiving?.done });
    }
    return { scanning: state.scanning, remaining: state.remaining };
  }

  summary(active: boolean, bytes: number, now = Date.now()) {
    const state = this.latest;
    if (!state?.scanning || (!state.sending && !state.receiving)) return;
    if (!active) this.samples = [];
    const first = this.samples[0], last = this.samples.at(-1);
    const live = active && last && now - last.at < 30000;
    const recent = this.samples.find(s => s.at >= now - 10000);
    const speed = live && recent && now > recent.at ? Math.round(1000 * (bytes - recent.bytes) / (now - recent.at)) : 0;
    const directions = (['sending', 'receiving'] as const).flatMap(direction => {
      const scan = state[direction];
      if (!scan) return [];
      const start = first?.[direction];
      const eta = live && start !== undefined && now - first.at >= 5000 && scan.done > start && scan.total > scan.done
        ? Math.ceil((scan.total - scan.done) * (now - first.at) / (scan.done - start) / 1000) : null;
      return [{ ...scan, direction, eta }];
    });
    return { bytes, speed, directions };
  }
}

type Registration = { peer: string; name: string; enabled: boolean; endpoint?: string };
export type Device = Registration & {
  meter: HistoryMeter;
  wire: BridgeWire;
  cursor: number | null;
  lastOk: string | null;
  interval: number;
  bytes: number;
  total: number;
  error: string;
  scanning?: boolean;
  remaining?: number;
};
const deviceId = (peer: string) => digest(peer).slice(0, 24);

/** 只持久化已配对的身份。接收进度由每个副站从自己的已提交游标重新报告。 */
export class Devices {
  private readonly entries = new Map<string, Device>();
  private readonly invites = new Map<string, number>();
  private readonly path: string;
  constructor(private readonly owner: BridgeWire) {
    this.path = join(owner.directory, "devices.json");
    if (existsSync(this.path)) {
      for (const row of JSON.parse(readFileSync(this.path, "utf8"))) this.add(row);
    } else if (owner.pair.peer) {
      this.add({ peer: owner.pair.peer, name: "已配对设备", enabled: true, endpoint: owner.pair.endpoint });
      this.save();
    }
  }
  private add(row: Registration) {
    const device: Device = {
      ...row,
      meter: new HistoryMeter(),
      wire: this.owner.channel(row.peer, row.endpoint),
      cursor: null,
      lastOk: null,
      interval: 5,
      bytes: 0,
      total: 0,
      error: "",
    };
    this.entries.set(deviceId(row.peer), device);
    return device;
  }
  private save() {
    const rows = [...this.entries.values()].map(({ peer, name, enabled, endpoint }) => ({
      peer,
      name,
      enabled,
      endpoint,
    }));
    writeFileSync(this.path + ".tmp", JSON.stringify(rows), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
  }
  get(peer: string) {
    const device = this.entries.get(deviceId(peer));
    return device?.enabled && device.peer === peer ? device : undefined;
  }
  outgoing() {
    return [...this.entries.values()].filter((d) => d.enabled && d.endpoint);
  }
  async join(code: string) {
    const [endpoint, peer, secret] = parseCode(code, "rm2.");
    if (!this.owner.pair.enabled && this.entries.size) throw Error("请先恢复同步");
    if (this.entries.has(deviceId(peer))) throw Error("设备已配对");
    const channel = this.owner.channel(peer, endpoint);
    const reply = await channel.request({ kind: "join", secret, protocol: 2 }, true);
    if (!this.owner.pair.enabled && !this.entries.size) this.owner.configure({ ...this.owner.pair, enabled: true });
    this.add({ peer, endpoint, enabled: true, name: reply.toString().slice(0, 128) || "已配对设备" });
    try {
      this.save();
    } catch (e) {
      this.entries.delete(deviceId(peer));
      throw e;
    }
  }
  clearInvites() {
    this.invites.clear();
  }
  rename(device: Device, name: unknown) {
    if (typeof name === "string" && name && device.name !== name && name.length <= 128) {
      device.name = name;
      this.save();
    }
  }
  confirmed() {
    const cursors = [...this.entries.values()].map((row) => row.cursor ?? -1);
    return cursors.length ? Math.min(...cursors) : -1;
  }
  list(head: number) {
    return [...this.entries].map(([id, d]) => {
      const connected = d.lastOk && Date.now() - Date.parse(d.lastOk) < Math.max(60000, 3000 * d.interval);
      const phase =
        !d.enabled || !this.owner.pair.enabled
          ? "已暂停"
          : d.error || (!connected && d.lastOk)
          ? "等待重试"
          : !connected
          ? "等待连接"
          : d.scanning
          ? "合并历史"
          : d.total
          ? "接收基线"
          : (this.owner.role === "peer" ? d.remaining === 0 : d.cursor === head)
          ? "已追平"
          : "同步中";
      return {
        id,
        name: d.name,
        enabled: d.enabled,
        lastOk: d.lastOk,
        cursor: d.cursor ?? 0,
        head,
        phase,
        bytes: d.bytes,
        total: d.total,
        error: d.error,
        scanning: d.scanning,
        history: d.meter.summary(phase === '合并历史', d.wire.transferred),
        remaining: d.remaining,
      };
    });
  }
  change(id: string, action: string) {
    const device = this.entries.get(id);
    if (!device || !["pause", "resume", "remove"].includes(action)) throw new Error("设备或操作不存在");
    const previous = device.enabled;
    if (action === "remove") this.entries.delete(id);
    else device.enabled = action === "resume";
    try {
      this.save();
    } catch (error) {
      device.enabled = previous;
      this.entries.set(id, device);
      throw error;
    }
    device.wire.disconnect();
    if (device.enabled && action !== "remove") device.wire = this.owner.channel(device.peer, device.endpoint);
  }
  invite(endpoint: string) {
    if (!this.owner.pair.enabled && this.entries.size) throw new Error("请先恢复同步");
    if (!this.owner.pair.enabled) this.owner.configure({ ...this.owner.pair, enabled: true });
    const secret = randomBytes(32).toString("base64url");
    const expiry = Date.now() + 600000;
    for (const [key, time] of this.invites) if (time <= Date.now()) this.invites.delete(key);
    this.invites.set(digest(secret), expiry);
    const payload = JSON.stringify([endpoint, this.owner.publicKey, secret]);
    return {
      code: (this.owner.role === "peer" ? "rm2." : "rm1.") + Buffer.from(payload).toString("base64url"),
      expiresAt: new Date(expiry).toISOString(),
    };
  }
  accept(peer: string, packet: Buffer) {
    if (!this.owner.pair.enabled || !this.invites.size || packet.length > 4096) throw new Error("没有有效配对码");
    const wire = this.owner.channel(peer);
    const { request, id } = wire.accept(packet);
    if (request.kind !== "join" || typeof request.secret !== "string") throw new Error("配对请求无效");
    const hash = digest(request.secret);
    const expiry = this.invites.get(hash);
    if (!expiry || expiry <= Date.now() || this.entries.has(deviceId(peer))) throw new Error("配对码失效或设备已配对");
    if ((this.owner.role === "peer") !== (request.protocol === 2)) throw Error("配对协议版本不同");
    this.add({ peer, name: String(request.name || "设备").slice(0, 128), enabled: true });
    try {
      this.save();
    } catch (error) {
      this.entries.delete(deviceId(peer));
      throw error;
    }
    this.invites.delete(hash);
    return wire.seal(Buffer.concat([Buffer.from([1]), Buffer.from(hostname())]), "response:" + id);
  }
}

export async function joinPrimary(wire: BridgeWire, code: string) {
  if (wire.role !== "replica" || wire.pair.peer) throw new Error("本机已配对或不支持加入");
  const [endpoint, peer, secret] = parseCode(code, "rm1.");
  const channel = wire.channel(peer, endpoint);
  await channel.request({ kind: "join", secret }, true);
  wire.configure({ ...wire.pair, peer, endpoint, enabled: true });
}

function parseCode(code: string, prefix: string): [string, string, string] {
  if (typeof code !== "string" || code.length > 2048 || !code.trim().startsWith(prefix)) throw Error("配对码格式错误");
  const [endpoint, peer, secret] = JSON.parse(Buffer.from(code.trim().slice(4), "base64url").toString());
  if (
    typeof endpoint !== "string" ||
    !endpoint ||
    typeof peer !== "string" ||
    typeof secret !== "string" ||
    secret.length !== 43
  )
    throw Error("配对码格式错误");
  return [endpoint, peer, secret];
}
