import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const SIZE = 256 * 1024;
export type ChunkFile = { bytes: number; hash: string; chunks: string[] };
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function load(dir: string, id: string) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid backup chunk ID");
  const path = join(dir, `${id}.zst`);
  if (statSync(path).size > SIZE * 2) throw new Error("Oversized backup chunk");
  const raw = zstdDecompressSync(readFileSync(path), { maxOutputLength: SIZE });
  if (hash(raw) !== id) throw new Error(`Backup chunk checksum mismatch: ${id}`);
  return raw;
}

/** 每个清单独立列出恢复完整文件所需的块，不依赖父清单。 */
export function publishChunks(dir: string, stage: string, path: string): ChunkFile {
  const fd = openSync(path, "r");
  const file = createHash("sha256"), buffer = Buffer.alloc(SIZE), chunks: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const n = readSync(fd, buffer, 0, SIZE, null);
      if (!n) break;
      const raw = buffer.subarray(0, n), id = hash(raw);
      const dest = join(dir, `${id}.zst`);
      if (!existsSync(dest)) {
        const temp = join(stage, "chunk.tmp");
        const out = openSync(temp, "wx", 0o600);
        try { writeFileSync(out, Bun.zstdCompressSync(raw)); fsyncSync(out); }
        finally { closeSync(out); }
        renameSync(temp, dest);
      }
      load(dir, id);
      file.update(raw);
      chunks.push(id);
      bytes += n;
    }
  } finally { closeSync(fd); }
  const folder = openSync(dir, "r");
  try { fsyncSync(folder); } finally { closeSync(folder); }
  return { bytes, hash: file.digest("hex"), chunks };
}

export function restoreChunks(dir: string, info: ChunkFile, path: string) {
  if (!Array.isArray(info.chunks) || !info.chunks.length || !Number.isSafeInteger(info.bytes) || info.bytes < 1) throw new Error("Invalid backup chunks");
  const file = createHash("sha256");
  const fd = openSync(path, "wx", 0o600);
  let bytes = 0;
  try {
    for (const id of info.chunks) {
      const raw = load(dir, id);
      bytes += raw.length;
      if (bytes > info.bytes) throw new Error("Backup size mismatch");
      file.update(raw);
      writeFileSync(fd, raw);
    }
    if (bytes !== info.bytes || file.digest("hex") !== info.hash) throw new Error("Backup file checksum mismatch");
  } finally { closeSync(fd); }
}
