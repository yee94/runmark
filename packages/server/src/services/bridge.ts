import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { extractApiKey, isRequestAuthenticated } from "../auth";
import { checkpoint, installConflicts, installLog, origin, readDelta } from "../db/bridge-log";
import { installOutbox, nextPush, pending, receivePage, staged } from "../db/bridge-outbox";
import { mergePush } from "./bridge-merge";
import type { IngestEvent } from "@agent-tracker/shared";
import { databasePath, digest } from "../db/payloads";
import { BridgeWire, type Role } from "./bridge-wire";
import { chunkSize, receiveSeed } from "./bridge-seed";
import { Devices, joinPrimary, type Device } from "./bridge-devices";
import { PeerStore } from "../db/peer-store";
import { hostname } from "node:os";
const peerFormat = 3;

export type BridgeConfig = { directory: string; role: Role; startup?: boolean };
type Dispatch = (path: string, init: RequestInit) => Response | Promise<Response>;
const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
const safeError = (error: unknown) =>
  error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message)
    ? error.message
    : "同步中断，请检查连接、配对和数据版本";

function allowed(path: string, method: string) {
  if (!path.startsWith("/v1/") || path.includes("\\") || path.includes("#")) return false;
  const url = new URL(path, "http://localhost");
  if (url.pathname + url.search !== path) return false;
  const name = url.pathname;
  if (
    method === "GET" &&
    /^\/v1\/memories\/[^/]+$/.test(name) &&
    !["projects", "scopes", "index", "index-state"].includes(name.split("/").at(-1)!) &&
    url.searchParams.get("usage") !== "inspect"
  )
    return true;
  if (
    method === "POST" &&
    /^\/v1\/(ingest|traces|metrics|memories|memories\/recall|matters\/[^/]+\/(archive|resummarize)|matters\/resummarize|project-boards\/[^/]+\/matters)$/.test(
      name
    )
  )
    return true;
  if (method === "PATCH" && /^\/v1\/project-boards\/[^/]+\/matters\/[^/]+$/.test(name)) return true;
  return ["PATCH", "DELETE"].includes(method) && /^\/v1\/memories\/[^/]+$/.test(name);
}

export class Bridge {
  onIngested?: (events: IngestEvent[]) => void;
  readonly wire: BridgeWire;
  readonly devices?: Devices;
  readonly peers?: PeerStore;
  private joining = false;
  private active?: Promise<void>;
  private preparing = false;
  private stopped = false;
  private lastOk: string | null = null;
  private error = "";
  private progress = { bytes: 0, total: 0 };
  private remote = 0;
  private next = 0;
  private timer?: ReturnType<typeof setInterval>;
  private dispatch!: Dispatch;
  private get seed() {
    return join(this.wire.directory, "seed");
  }
  constructor(readonly db: Database, readonly config: BridgeConfig, private readonly onReady?: () => void) {
    this.wire = new BridgeWire(config.directory, config.role);
    if (config.role === "peer") {
      this.devices = new Devices(this.wire);
      this.peers = new PeerStore(db, digest(this.wire.publicKey));
      this.peers.retireLegacyLog();
    } else if (config.role === "primary") {
      this.devices = new Devices(this.wire);
      installLog(db);
      db.exec("CREATE TABLE IF NOT EXISTS bridge_seen(nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
      db.exec(
        "CREATE TABLE IF NOT EXISTS bridge_receipts(id TEXT PRIMARY KEY,hash TEXT NOT NULL,head INTEGER NOT NULL)"
      );
    } else if (!config.startup) {
      installConflicts(db);
      installOutbox(db);
    }
  }
  status() {
    const primary = this.config.role === "primary";
    const local = this.peers
      ? this.peers.head()
      : primary
      ? origin(this.db).head
      : this.config.startup
      ? 0
      : checkpoint(this.db).cursor;
    const devices = this.devices?.list(local) ?? [];
    let phase = this.lastOk ? "已连接" : "等待连接";
    if (primary && devices.length && !devices.some((d) => ["接收基线", "同步中", "已追平"].includes(d.phase)))
      phase = "等待连接";
    if (this.active) phase = "同步中";
    if (this.config.startup)
      phase = this.progress.total && this.progress.bytes === this.progress.total ? "校验基线" : "接收基线";
    if (this.error) phase = "等待重试";
    if (this.preparing || this.error === "主站正在生成基线") phase = "生成基线";
    if (!this.wire.pair.enabled) phase = "已暂停";
    if (!primary && !this.peers && !this.wire.pair.peer) phase = "待配对";
    if (this.peers) {
      if (!devices.length) phase = "待配对";
      else if (this.wire.pair.enabled)
        phase = devices.some((d) => d.error)
          ? "等待重试"
          : devices.some((d) => d.phase === "合并历史")
          ? "合并历史"
          : devices.some((d) => d.phase === "同步中")
          ? "同步中"
          : devices.some((d) => d.phase === "已追平")
          ? "已连接"
          : "等待连接";
    }
    const { enabled, limitKiB, seconds, peer } = this.wire.pair;
    return {
      enabled,
      limitKiB,
      seconds,
      paired: this.devices ? !!devices.length : !!peer,
      devices,
      pending: this.devices || this.config.startup ? 0 : pending(this.db),
      conflicts: this.config.startup
        ? 0
        : (this.db.query("SELECT count(*) n FROM bridge_conflicts").get() as { n: number }).n,
      role: this.config.role,
      head: this.devices ? local : this.remote,
      cursor: primary ? Math.max(0, this.devices!.confirmed()) : local,
      lastOk: this.lastOk,
      error: this.error,
      ...this.progress,
      phase,
    };
  }
  start() {
    if (this.timer || this.config.role === "primary") return;
    this.timer = setInterval(() => {
      if (Date.now() >= this.next) void this.sync().catch(() => {});
    }, 1000);
    this.timer.unref();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  async sync() {
    if (this.stopped || !this.wire.pair.enabled || this.config.role === "primary") return;
    if (this.active) return this.active;
    if (this.peers) {
      const peers = this.devices!.outgoing();
      this.active = Promise.all(
        peers.map(async (d) => {
          try {
            await this.exchange(d);
          } catch (err) {
            d.error = safeError(err);
          }
        })
      )
        .then(() => {})
        .finally(() => {
          this.active = undefined;
          this.next = peers.some((d) => !d.error && (d.scanning || d.remaining))
            ? 0
            : Date.now() + 1000 * this.wire.pair.seconds;
        });
      return this.active;
    }
    this.error = "";
    this.active = this.pull()
      .then(() => {
        this.lastOk = new Date().toISOString();
        this.error = "";
      })
      .catch((err) => {
        this.error = safeError(err);
        if (this.error !== err?.message)
          console.error(
            "[bridge] pull failed",
            err?.code,
            err?.stack
              ?.split("\n")
              .filter((line: string) => line.trim().startsWith("at "))
              .slice(0, 3)
          );
        throw err;
      })
      .finally(() => {
        const backlog =
          !this.config.startup && !this.error && (pending(this.db) > 0 || checkpoint(this.db).cursor < this.remote);
        this.next = backlog ? 0 : Date.now() + 1000 * this.wire.pair.seconds;
        this.active = undefined;
      });
    return this.active;
  }
  private async exchange(device: Device) {
    const store = this.peers!,
      wire = device.wire;
    const hello = JSON.parse(
      (
        await wire.request({ kind: "hello", format: peerFormat, stream: store.stream, seconds: this.wire.pair.seconds })
      ).toString()
    );
    if (hello.format !== peerFormat) throw Error("请先升级另一台设备的同步版本");
    this.devices!.rename(device, hello.name);
    let want = hello.want;
    for (let i = 0; i < 32 && !this.stopped && this.wire.pair.enabled && wire.pair.enabled; i++) {
      const offer = store.page(device.peer, want);
      const reply = JSON.parse(
        (
          await wire.request({
            kind: "exchange",
            format: peerFormat,
            offer,
            want: store.position(device.peer, hello.stream),
          })
        ).toString()
      );
      if (!wire.pair.enabled || !this.wire.pair.enabled || this.stopped) return;
      if (reply.from.stream !== hello.stream) throw Error("设备数据来源已变化");
      store.receive(device.peer, reply);
      Object.assign(device, device.meter.update(offer, reply, wire.transferred), { error: "", lastOk: new Date().toISOString() });
      this.lastOk = device.lastOk;
      want = offer.to;
      if (!device.scanning && !device.remaining) break;
    }
  }
  private async pull() {
    if (this.config.startup) {
      await receiveSeed(this.wire, (bytes, total) => {
        this.progress = { bytes, total };
        this.lastOk = new Date().toISOString();
      });
      this.stop();
      this.onReady?.();
      return;
    }
    for (let i = 0; i < 32 && this.wire.pair.enabled; i++) {
      const { stream, cursor } = checkpoint(this.db);
      const push = nextPush(this.db);
      if (push) {
        const { head } = JSON.parse((await this.wire.request({ kind: "push", stream, ...push })).toString());
        if (!Number.isSafeInteger(head) || head < cursor) throw new Error("主站确认位置无效");
        this.db.query("UPDATE bridge_outbox SET ack=? WHERE id=?").run(head, push.id);
        continue;
      }
      const delta = JSON.parse(
        (
          await this.wire.request({
            kind: "delta",
            stream,
            cursor: staged(this.db),
            committed: cursor,
            seconds: this.wire.pair.seconds,
          })
        ).toString()
      );
      if (!this.wire.pair.enabled) return;
      receivePage(this.db, delta);
      this.remote = delta.head;
      if (delta.to === delta.head) return;
    }
  }

  private async serve(request: any, id: string, device: Device) {
    if (this.peers) {
      if (request.format !== peerFormat) throw Error("请先升级另一台设备的同步版本");
      if (request.kind === "hello") {
        if (Number.isInteger(request.seconds) && request.seconds > 0 && request.seconds <= 3600)
          device.interval = request.seconds;
        return encode({
          format: peerFormat,
          name: hostname(),
          stream: this.peers.stream,
          want: this.peers.position(device.peer, request.stream),
        });
      }
      if (request.kind !== "exchange") throw Error("需要双方使用对等同步协议");
      this.peers.receive(device.peer, request.offer);
      const reply = this.peers.page(device.peer, request.want);
      Object.assign(device, device.meter.update(reply, request.offer, device.wire.transferred));
      return encode(reply);
    }
    if (request.kind === "push") return encode(mergePush(this.db, device.peer, request, this.onIngested));
    if (request.kind === "delta") {
      const delta = readDelta(this.db, request.stream, request.cursor);
      const committed = request.committed ?? request.cursor;
      if (!Number.isSafeInteger(committed) || committed < 0 || committed > request.cursor)
        throw Error("Invalid checkpoint");
      device.cursor = committed;
      if (Number.isInteger(request.seconds) && request.seconds >= 1 && request.seconds <= 3600)
        device.interval = request.seconds;
      device.bytes = device.total = 0;
      const confirmed = this.devices!.confirmed();
      if (existsSync(join(this.seed, "manifest.json"))) {
        const saved = JSON.parse(readFileSync(join(this.seed, "manifest.json"), "utf8"));
        if (saved.stream === request.stream && confirmed >= saved.cursor)
          rmSync(this.seed, { recursive: true, force: true });
      }
      // 只回收接收方已经落盘确认的日志，并保留最近一段供短期回退。
      if (confirmed - origin(this.db).floor > 12000) {
        this.db.query("DELETE FROM bridge_log WHERE seq<=?").run(confirmed - 10000);
      }
      return encode(delta);
    }
    if (request.kind === "write" && allowed(request.path, request.method)) {
      this.db.query("DELETE FROM bridge_seen WHERE expires<?").run(Date.now());
      if (!this.db.query("INSERT OR IGNORE INTO bridge_seen VALUES(?,?)").run(id, request.at + 300000).changes)
        throw new Error("重复的写请求");
      const result = await this.dispatch(request.path, { method: request.method, body: request.body });
      return encode({ status: result.status, text: await result.text() });
    }
    const manifest = join(this.seed, "manifest.json");
    if (request.kind === "manifest") {
      if (existsSync(manifest)) return readFileSync(manifest);
      if (!this.preparing) {
        this.preparing = true;
        const child = Bun.spawn(
          [process.execPath, join(import.meta.dir, "bridge-seed.ts"), "prepare", databasePath(this.db), this.seed],
          { stderr: "inherit" }
        );
        void child.exited.then((code) => {
          this.preparing = false;
          if (code) this.error = "基线生成失败";
        });
      }
      throw new Error("主站正在生成基线");
    }
    if (request.kind === "chunk") {
      const raw = readFileSync(manifest);
      if (
        digest(raw) !== request.id ||
        !Number.isSafeInteger(request.index) ||
        !Number.isSafeInteger(request.offset) ||
        request.offset < 0 ||
        request.offset % chunkSize !== 0
      )
        throw new Error("基线不匹配");
      const files = JSON.parse(raw.toString()).files as { name: string; size: number }[];
      const file = files[request.index];
      if (!file || request.offset >= file.size) throw new Error("分块位置无效");
      device.bytes = files.slice(0, request.index).reduce((s, f) => s + f.size, request.offset);
      device.total = files.reduce((s, f) => s + f.size, 0);
      return Buffer.from(
        await Bun.file(join(this.seed, file.name))
          .slice(request.offset, request.offset + chunkSize)
          .arrayBuffer()
      );
    }
    throw new Error("不支持的同步操作");
  }

  mount(app: Hono, apiKey: string, validKeys: Set<string>) {
    this.dispatch = (path, init) =>
      app.request(path, { ...init, headers: { "Content-Type": "application/json", "X-API-Key": apiKey } });
    app.post("/v1/bridge/pair", async (c) => {
      if (!this.devices) return c.body(null, 403);
      try {
        const reader = c.req.raw.body?.getReader();
        if (!reader) return c.body(null, 400);
        const parts: Uint8Array[] = [];
        let length = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > 4096) {
            await reader.cancel();
            return c.body(null, 413);
          }
          parts.push(value);
        }
        const data = this.devices.accept(c.req.header("x-runmark-node") ?? "", Buffer.concat(parts));
        return new Response(data, { headers: { "Cache-Control": "no-store" } });
      } catch {
        return c.body(null, 403);
      }
    });
    app.post("/v1/bridge/exchange", async (c) => {
      if (!this.devices || !this.wire.pair.enabled) return c.body(null, 403);
      const device = this.devices?.get(c.req.header("x-runmark-node") ?? this.wire.pair.peer);
      if (!device) return c.body(null, 403);
      const channel = device.wire;
      try {
        const { request, id } = channel.accept(Buffer.from(await c.req.arrayBuffer()));
        this.devices!.rename(device, request.name);
        if (!Number.isInteger(request.limitKiB) || request.limitKiB < 64 || request.limitKiB > 16384)
          return c.body(null, 400);
        let result: Buffer;
        try {
          result = Buffer.concat([Buffer.from([1]), await this.serve(request, id, device)]);
          device.lastOk = this.lastOk = new Date().toISOString();
          device.error = this.error = "";
        } catch (error) {
          device.error = safeError(error);
          result = Buffer.concat([Buffer.from([0]), Buffer.from(device.error)]);
        }
        if (!this.wire.pair.enabled || !channel.pair.enabled) return c.body(null, 403);
        return new Response(channel.transfer(channel.seal(result, "response:" + id), request.limitKiB), {
          headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" },
        });
      } catch {
        return c.body(null, 403);
      }
    });
    const admin = new Set([apiKey]);
    app.use("/v1/bridge/*", async (c, next) => {
      if (!isRequestAuthenticated(c, admin, false)) return c.body(null, 401);
      c.header("Cache-Control", "no-store");
      if (
        c.req.method !== "GET" &&
        (c.req.header("x-runmark-admin") !== "bridge" ||
          (c.req.header("origin") && c.req.header("origin") !== new URL(c.req.url).origin))
      )
        return c.body(null, 403);
      return next();
    });
    app.get("/v1/bridge/status", (c) => c.json(this.status()));
    app.get("/v1/bridge/conflicts", (c) =>
      c.json(
        this.config.startup
          ? []
          : this.db
              .query("SELECT * FROM bridge_conflicts ORDER BY created_at DESC LIMIT 100 OFFSET ?")
              .all(Math.max(0, Number.parseInt(c.req.query("offset") ?? "0") || 0))
      )
    );
    app.post("/v1/bridge/invite", (c) => {
      if (!this.devices) return c.body(null, 403);
      try {
        return c.json(this.devices.invite(new URL(c.req.url).origin));
      } catch (error) {
        return c.json({ error: safeError(error) }, 400);
      }
    });
    app.post("/v1/bridge/join", async (c) => {
      if ((!this.peers && !this.config.startup) || this.joining)
        return c.json({ error: "当前设备无法加入或正在配对" }, 409);
      this.joining = true;
      try {
        const { code } = await c.req.json();
        if (this.peers) await this.devices!.join(code);
        else await joinPrimary(this.wire, code);
        this.next = 0;
        return c.json(this.status());
      } catch {
        return c.json({ error: "无法配对，请检查设备连接、协议版本或重新生成配对码" }, 400);
      } finally {
        this.joining = false;
      }
    });
    app.post("/v1/bridge/device", async (c) => {
      if (!this.devices) return c.body(null, 403);
      try {
        const { id, action } = await c.req.json();
        this.devices.change(id, action);
        return c.json(this.status());
      } catch {
        return c.json({ error: "更新设备失败" }, 400);
      }
    });
    app.post("/v1/bridge/settings", async (c) => {
      try {
        const { limitKiB, seconds, enabled } = await c.req.json();
        this.wire.configure({ ...this.wire.pair, limitKiB, seconds, enabled });
        if (!enabled) this.devices?.clearInvites();
        this.next = 0;
        this.error = "";
        return c.json(this.status());
      } catch (err) {
        return c.json({ error: safeError(err) }, 400);
      }
    });
    app.post("/v1/bridge/sync", (c) => {
      this.next = 0;
      void this.sync().catch(() => {});
      return c.json(this.status());
    });
    if (this.config.role === "replica")
      app.use("/v1/*", async (c, next) => {
        const url = new URL(c.req.url),
          path = url.pathname + url.search;
        if (c.req.method === "HEAD" || (c.req.method === "GET" && !allowed(path, "GET"))) return next();
        const collector = /^\/v1\/(ingest|traces|metrics)$/.test(url.pathname);
        if (collector ? !validKeys.has(extractApiKey(c) ?? "") : !isRequestAuthenticated(c, validKeys, false))
          return c.body(null, 401);
        if (!allowed(path, c.req.method)) return c.json({ error: "请在主站管理此配置" }, 403);
        if (
          !this.config.startup &&
          (c.req.method === "GET" ||
            /^\/v1\/(ingest|traces|metrics|memories)$/.test(url.pathname) ||
            (["PATCH", "DELETE"].includes(c.req.method) && url.pathname.startsWith("/v1/memories/")) ||
            url.pathname.startsWith("/v1/project-boards/"))
        ) {
          await next();
          this.next = 0;
          if (c.res.ok) c.header("X-Runmark-Sync", pending(this.db) ? "pending" : "synced");
          return;
        }
        if (!this.wire.pair.enabled || this.config.startup)
          return c.req.method === "GET" ? next() : c.json({ error: "同步尚未就绪" }, 503);
        try {
          const response = JSON.parse(
            (
              await this.wire.request({
                kind: "write",
                path,
                method: c.req.method,
                body: c.req.method === "GET" ? undefined : await c.req.text(),
              })
            ).toString()
          );
          this.next = 0;
          return new Response([204, 205, 304].includes(response.status) ? null : response.text, {
            status: response.status,
            headers: { "Content-Type": "application/json" },
          });
        } catch {
          if (c.req.method === "GET") return next();
          return c.json({ error: "未收到主站确认，请用相同操作 ID 重试" }, 503);
        }
      });
  }
}
