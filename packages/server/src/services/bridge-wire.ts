import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { zstdDecompressSync } from "node:zlib";

export type Pair = { enabled: boolean; peer: string; endpoint: string; limitKiB: number; seconds: number };
export type Role = "peer" | "primary" | "replica";
const defaults: Pair = { enabled: false, peer: "", endpoint: "", limitKiB: 512, seconds: 5 };

/** 单个调度队列供所有请求共享。每次最多发 32 KiB，连接重试也不能绕过限速。 */
export class Bandwidth {
  private next = 0;
  stream(data: Buffer, limit: () => number, onChunk?: (size: number) => void) {
    let position = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const rate = limit();
        if (!rate) return controller.error(new Error("同步暂停"));
        const chunk = data.subarray(position, position + Math.min(32768, rate * 128));
        const now = performance.now();
        this.next = Math.max(this.next, now) + (chunk.length * 1000) / (rate * 1024);
        await Bun.sleep(Math.ceil(this.next - now));
        if (!limit()) return controller.error(new Error("同步暂停"));
        controller.enqueue(chunk);
        onChunk?.(chunk.length);
        position += chunk.length;
        if (position === data.length) controller.close();
      },
    });
  }
}

/** 每端持有独立的 X25519 身份，首次配对后固定对方公钥。私钥与数据库、备份隔离。 */
export class BridgeWire {
  transferred = 0;
  readonly publicKey: string;
  readonly role: Role;
  readonly directory: string;
  private readonly privateKey: ReturnType<typeof createPrivateKey>;
  private readonly bandwidth: Bandwidth;
  private readonly used = new Map<string, number>();
  private settings: Pair = defaults;
  get pair(): Readonly<Pair> {
    return this.settings;
  }

  constructor(directory: string, role: Role, private readonly parent?: BridgeWire) {
    this.bandwidth = parent?.bandwidth ?? new Bandwidth();
    this.directory = directory;
    this.role = role;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, "identity.pem");
    if (!existsSync(file))
      writeFileSync(file, generateKeyPairSync("x25519").privateKey.export({ format: "pem", type: "pkcs8" }), {
        flag: "wx",
        mode: 0o600,
      });
    this.privateKey = parent?.privateKey ?? createPrivateKey(readFileSync(file));
    this.publicKey = createPublicKey(this.privateKey).export({ type: "spki", format: "der" }).toString("base64url");
    const config = join(directory, "pair.json");
    if (!parent && existsSync(config)) this.settings = this.validate(JSON.parse(readFileSync(config, "utf8")));
  }

  channel(peer: string, endpoint = "") {
    const wire = new BridgeWire(this.directory, this.role, this);
    wire.settings = wire.validate({ ...this.pair, peer, endpoint, enabled: true });
    return wire;
  }

  disconnect() {
    if (!this.parent) throw new Error("只能断开设备连接");
    this.settings = { ...this.settings, enabled: false };
  }

  private validate(value: Pair) {
    const { enabled, peer, endpoint, limitKiB, seconds } = value;
    if (
      typeof enabled !== "boolean" ||
      typeof peer !== "string" ||
      typeof endpoint !== "string" ||
      !Number.isInteger(limitKiB) ||
      limitKiB < 64 ||
      limitKiB > 16384 ||
      !Number.isInteger(seconds) ||
      seconds < 1 ||
      seconds > 3600
    )
      throw new Error("限速范围 64–16384 KiB/s，间隔 1–3600 秒");
    if (peer || (enabled && this.role === "replica")) this.key(peer, "request");
    if (endpoint || (this.role === "replica" && enabled)) {
      const url = new URL(endpoint);
      if (!["http:", "https:"].includes(url.protocol) || url.origin !== endpoint)
        throw new Error("地址仅填写协议、主机和端口");
    }
    return { enabled, peer, endpoint, limitKiB, seconds };
  }

  configure(input: Pair) {
    if (this.parent) throw new Error("临时连接不能保存配置");
    const pair = this.validate(input);
    if (this.settings.enabled && pair.peer !== this.settings.peer) throw new Error("请先暂停同步再更换配对");
    const path = join(this.directory, "pair.json");
    writeFileSync(path + ".tmp", JSON.stringify(pair), { mode: 0o600 });
    renameSync(path + ".tmp", path);
    this.settings = pair;
  }

  private key(peer: string, direction: string) {
    if (peer === this.publicKey || !/^[\w-]{59}$/.test(peer)) throw new Error("无效的对端公钥");
    const publicKey = createPublicKey({ key: Buffer.from(peer, "base64url"), format: "der", type: "spki" });
    if (
      publicKey.asymmetricKeyType !== "x25519" ||
      publicKey.export({ format: "der", type: "spki" }).toString("base64url") !== peer
    )
      throw new Error("无效的对端公钥");
    const secret = diffieHellman({ privateKey: this.privateKey, publicKey });
    return Buffer.from(hkdfSync("sha256", secret, "runmark-bridge-v1", direction, 32));
  }

  seal(body: Buffer, direction = "request") {
    if (!this.settings.enabled) throw new Error("同步已暂停");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(this.settings.peer, direction), iv);
    const data = Buffer.concat([cipher.update(Bun.zstdCompressSync(body)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }

  open(data: Buffer, direction = "request") {
    if (!this.settings.enabled || data.length < 29) throw new Error("未配对");
    const decipher = createDecipheriv("aes-256-gcm", this.key(this.settings.peer, direction), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    const raw = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
    this.transferred += data.length;
    return zstdDecompressSync(raw, { maxOutputLength: 128 * 1024 * 1024 });
  }

  accept(data: Buffer) {
    const request = JSON.parse(this.open(data).toString());
    const id = data.subarray(0, 12).toString("hex");
    const now = Date.now();
    for (const [nonce, expires] of this.used) if (expires < now) this.used.delete(nonce);
    if (!Number.isSafeInteger(request.at) || Math.abs(now - request.at) > 300000 || this.used.has(id))
      throw new Error("请求过期或重复");
    this.used.set(id, request.at + 300000);
    return { request, id };
  }

  transfer(data: Buffer, peerRate = 16384, pairing = false) {
    const peer = this.settings.peer;
    return this.bandwidth.stream(data, () =>
      this.settings.enabled && peer === this.settings.peer && (!this.parent || this.parent.pair.enabled || pairing)
        ? Math.min(this.parent?.pair.limitKiB ?? this.settings.limitKiB, peerRate)
        : 0,
      size => { this.transferred += size; }
    );
  }

  async request(payload: object, pairing = false) {
    const data = this.seal(
      Buffer.from(
        JSON.stringify({ ...payload, name: hostname(), at: Date.now(), limitKiB: (this.parent ?? this).pair.limitKiB })
      )
    );
    const id = data.subarray(0, 12).toString("hex");
    const res = await fetch(this.settings.endpoint + "/v1/bridge/" + (pairing ? "pair" : "exchange"), {
      method: "POST",
      headers: { "X-Runmark-Node": this.publicKey },
      body: this.transfer(data, 16384, pairing),
      // A paused peer may reject before consuming the stream. Isolate each upload from the next request.
      keepalive: false,
      redirect: "error",
      signal: AbortSignal.timeout(pairing ? 15000 : 240000),
    });
    if (!res.ok) throw new Error(`配对或传输失败 HTTP ${res.status}`);
    const result = this.open(Buffer.from(await res.arrayBuffer()), "response:" + id);
    if (result[0] !== 1) throw new Error(result.subarray(1).toString());
    return result.subarray(1);
  }
}
