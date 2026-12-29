# Runmark Server 手动升级

**Server 1.0.4 不支持自动安装。** 旧版后台如仍显示「立即更新」，请勿点击。升级服务端不会自动转换历史数据库，旧库可以继续使用。

已开启跨机同步的部署需先暂停同步，备份各端的设备私有目录，等所有配对设备升级到 1.0.4 后再恢复。现有扫描进度会保留。 [跨机同步说明](bridge.md)

## 升级步骤

已配对的设备请先暂停同步，备份各自的设备私有目录，待所有设备升级完成后再恢复同步。

1. 从 [GitHub Release](https://github.com/yee94/runmark/releases) 下载同一版本的 `agent-tracker-server-v1.0.4.tar.gz` 和 `.sha256` 文件。Docker 部署按[镜像升级说明](docker.md#升级)操作，同时保留以下备份和验证步骤。
2. 在独立目录校验并解压安装包，确认依赖安装成功。保留原部署目录以便回退。以下命令适用于 Linux。

```sh
sha256sum -c agent-tracker-server-v1.0.4.tar.gz.sha256
mkdir runmark-v1.0.4
tar -xzf agent-tracker-server-v1.0.4.tar.gz -C runmark-v1.0.4
cd runmark-v1.0.4/agent-tracker-server
bun install --production --frozen-lockfile
```

3. 等待后台任务结束，暂停采集并停止旧服务。备份 `.env`、服务配置、数据库及同名 `-wal`、`-shm` 文件、整个 `.payloads` 目录和已配置的设备私有目录。核实实际数据库路径，尤其注意相对路径以服务工作目录为准。
4. 将服务切换到新目录下的 `packages/server`，保留原来的环境配置和数据路径。如果数据在旧部署目录内，使用完整副本或明确指定原数据的绝对路径。只启动一个使用该数据库的服务进程，启动命令为 `bun src/index.ts`。使用 systemd 时同步核对 `WorkingDirectory`、`ExecStart` 和 `EnvironmentFile`，重载配置后启动原服务。
5. 检查 `/health` 返回 `status=ok` 和 `version=1.0.4`，核对历史对话、用量与配置后再恢复采集。如验证失败，在恢复写入前停掉新服务并恢复原代码与完整备份。恢复写入后不要直接用旧快照覆盖新数据。

后续可按[分块存储与回退](packed-storage.md)单独执行存储转换。已经转换的数据库不能直接交给 0.x 版本使用。

## 版本通知

`RUNMARK_UPDATE_ENABLED` 默认开启远程版本检查，设为 `false` 可关闭检查。即使旧配置开启了更新，1.0.4 也不会调度安装脚本。默认清单地址为 `https://github.com/yee94/runmark/releases/latest/download/server-manifest.json`。

## Manifest 协议（schemaVersion 1）

版本检查读取 `RUNMARK_UPDATE_MANIFEST_URL` 指向的 JSON：

```json
{
  "schemaVersion": 1,
  "version": "1.0.4",
  "publishedAt": "2026-12-28T08:00:00.000Z",
  "manualOnly": true,
  "downloadBytes": 123456,
  "notes": "请手动升级。",
  "artifact": {
    "url": "https://github.com/yee94/runmark/releases/download/server-v1.0.4/agent-tracker-server-v1.0.4.tar.gz",
    "sha256": "abc123..."
  }
}
```

`server-v*` GitHub Actions 会生成该文件并上传到对应 Release。默认 URL：

```text
https://github.com/yee94/runmark/releases/latest/download/server-manifest.json
```

清单省略可选的 `artifact.size`。旧版后台仍能展示版本说明，旧版安装脚本会在下载前停止。
