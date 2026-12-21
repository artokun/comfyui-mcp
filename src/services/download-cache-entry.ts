import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const CACHE_HASH_CHARS = 32;
// The writer appends only the last extension, which may be absent (e.g. a
// Civitai model-version URL). Hidden partials, locks and sidecars never match.
const payloadPattern = new RegExp(`^[a-f0-9]{${CACHE_HASH_CHARS}}(?:\\.[^./\\\\]+)?$`);
export function isCachePayload(name: string): boolean {
  return payloadPattern.test(name);
}

// A configurable cache can contain other files, including digest-named
// models. Only opt a file into eviction when we filled this exact inode.
// The marker is an empty file, created exclusively. No caller data or URL
// is stored. A change of name, file identity, birth time or size invalidates
// it. Hardlink creation and cache touches legitimately change ctime/mtime.
function markerPath(target: string, info: BigIntStats): string | undefined {
  if (!info.isFile() || !info.ino || !info.birthtimeNs) return;
  const version = createHash("sha256")
    .update(JSON.stringify([basename(target), String(info.dev), String(info.ino), String(info.birthtimeNs), String(info.size)]))
    .digest("hex");
  return join(dirname(target), `.comfyui-mcp-${version}.lru`);
}

export async function recordCacheFill(target: string, partial: BigIntStats): Promise<void> {
  // Capture birth time *after* the rename and the first touch. An mtime
  // rounded down to milliseconds can also round down birth time on APFS.
  const current = await lstat(target, { bigint: true }).catch(() => undefined);
  if (!current || !partial.isFile() || partial.dev !== current.dev ||
      partial.ino !== current.ino || partial.size !== current.size) return;
  const marker = markerPath(target, current);
  if (marker) await writeFile(marker, "", { flag: "wx", mode: 0o600 }).catch(() => undefined);
}

export async function cacheEvictionCandidate(path: string, custom: boolean) {
  const info = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!info?.isFile() || !isCachePayload(basename(path))) return;
  const marker = custom ? markerPath(path, info) : undefined;
  if (custom) {
    const proof = marker && await lstat(marker).catch(() => undefined);
    if (!proof || !proof.isFile() || proof.size !== 0 || proof.nlink !== 1) return;
  }
  return {
    path,
    marker,
    info,
    size: Number(info.size),
    time: Math.max(Number(info.atimeMs), Number(info.mtimeMs)),
  };
}
