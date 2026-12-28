# Runmark 分块存储与回退

`pack` 从指定数据库生成独立的 `main.db` 和 `main.db.payloads/YYYY-MM.db`。原库继续可读写。生成结果只包含开始复制主库时已经提交的数据。**不要把在线生成的副本直接替换为生产库**，复制期间新增的事件不会自动追平。正式切换前需要冻结写入并重新生成最终副本，或者另行实现和验证增量追平。

## 数据布局

| 位置 | 存储方式 | 保留的能力 |
|---|---|---|
| `ingest_events` | 以来源、事件键、原文 SHA-256 去重。小事件分块保存，主表保留匹配所用字段 | 原始 ID、OTLP 修订、原生优先、会话元数据、事件原文 |
| `messages` | 正文留在主表。同会话的工具快照按时间聚合压缩，每块至多 2 MiB，过大的单条独占一块 | 原消息接口、记忆提取、顺序和原始字节 |
| 月库 | 保留北京时间分月和月内哈希去重。Zstd 块至多 1 MiB，过大记录独占一块。工具参数、输出及 metadata 从 1024 字节起外置，其余沿用 4096 字节 | 迟到写入、旧 Deflate、原文摘要校验、跨月读取 |
| 搜索 | 对消息、标题和摘要建立字符组合位图，候选行仍由 SQLite LIKE 判断。新增和修改的行直接参与查询 | 子会话归属、转义、大小写、短词和分页 |

启用前在目标机器确认 Bun 具备 `Bun.zstdCompressSync`、`Bun.zstdDecompressSync` 和 `node:zlib` 的 `zstdDecompressSync`。迁移期间需要同时容纳原库、目标副本、索引重建及数据库日志。优先在隔离目录演练并测量峰值。备份与副本包含全部历史原文和配置，应限制目录权限。

## 在独立目录验证

```sh
umask 077
bun scripts/sqlite-storage.ts pack --db "$SOURCE" --out "$NEW"
bun scripts/compare-storage.ts "$SOURCE" "$NEW/main.db"
bun scripts/sqlite-storage.ts verify --db "$NEW/main.db"
```

`SOURCE` 用冻结的文件副本。`NEW` 必须不存在。任何校验失败都应保留原库并停止切换。旧库已有外键异常时，`pack` 以复制时的违规集合作为基线。单独 `verify` 时可用 `--baseline-manifest` 传入同一原库的可信备份清单。禁止用新库自身的清单掩盖新增异常。

`compare-storage.ts` 统计两个目录中主库、分片及 WAL 的实际文件长度。它核对关键表行数、Token 和费用总和，比较全部消息和工具调用，检查事件身份、压缩块及外键，并对相同查询预热后各跑五次取中位数。可在两个路径后传入自选搜索词。输出只含统计信息和查询序号。时间不包含网络和渲染。

## 持续写入与维护

月库新写入按批次和月份合并，先提交月库再提交主库引用。新消息工具列表和小事件可先内联。下列命令在明确指定的库上执行写事务，适合在低峰期运行。

```sh
bun scripts/sqlite-storage.ts compact-tail --db "$NEW/main.db"
bun scripts/sqlite-storage.ts index-search --db "$NEW/main.db"
```

`compact-tail` 按上次行号处理追加数据。历史行原地更新或行号复用时，内容仍然可读，下一次完整 `pack` 才会重新评估这些行。`index-search` 重建检索位图并清空变动行清单，也可以独立用于旧格式。两项维护均未默认加入启动过程。

## 备份和兼容性

```sh
bun scripts/sqlite-storage.ts backup-delta --db "$NEW/main.db" --out "$BACKUPS"
bun scripts/sqlite-storage.ts restore --manifest "$MANIFEST" --out "$RESTORED"
bun scripts/sqlite-storage.ts unpack --db "$RESTORED/main.db" --out "$LEGACY"
```

`backup` 保留 v1 整文件对象格式。可选的 `backup-delta` 生成 v2 清单，主库和月库按 256 KiB 分块，复用已有内容。清单完整列出每个文件的块，恢复不依赖上一份清单。异地复制需要清单和它引用的全部 `chunks/*.zst`。仅在确认没有任何保留清单引用时才能清理块。增量节省的是新增存储和传输量，仍需要生成并校验快照。新清单会记录主库是否使用 WAL，恢复时沿用原有模式。

v1 清单也可能包含新版数据库。旧服务不能直接打开分块库。降级前用新工具对最新冻结的库执行 `unpack`，还原消息工具快照、事件 JSON 和 Deflate 月库，保留升级后的新增记录和事件哈希索引。`inline` 仅用于月库字段内联，不能代替 `unpack`。Server 1.0.0 仅支持[手动升级](deployment.md)，不能只回退代码到 0.x。
