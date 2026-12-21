/**
 * A model can be much larger than the free space on the home drive (#1477).
 * Keep cache hits and existing resumable transfers where they already live.
 * For a new cross-volume transfer, stage beside the destination and install
 * with one rename. Never move or evict an existing cache entry here.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ModelError } from "../utils/errors.js";
import { normalizeInstallPathEnv } from "../utils/install-path-env.js";

export function configuredCacheDir(): string | undefined {
  return normalizeInstallPathEnv(process.env.COMFYUI_DOWNLOAD_CACHE_DIR, {
    varName: "COMFYUI_DOWNLOAD_CACHE_DIR",
  }).path || undefined;
}

// Device identity follows a junction or mounted model directory. Path prefixes
// alone would miss those, including a relocated home cache.
export async function volumeDevice(path: string): Promise<number | undefined> {
  let current = resolve(path);
  for (;;) {
    try {
      const info = await stat(current);
      return Number.isSafeInteger(info.dev) ? info.dev : undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
      const parent = dirname(current);
      if (parent === current) return;
      current = parent;
    }
  }
}

export const stagingVolumes = { device: volumeDevice };

export function destinationPartialPath(cacheKey: string, targetPath: string): string {
  // Per-destination because a rename consumes the completed partial. Two
  // different destinations must never coalesce onto a single such writer.
  const key = createHash("sha256").update(cacheKey).update("\n").update(resolve(targetPath)).digest("hex");
  return join(dirname(targetPath), ".comfyui-mcp-staging", `.${key}.partial`);
}

async function hasPayload(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

export async function destinationStagingFor(
  cache: { cacheKey: string; cachePath: string; partialPath: string },
  targetPath: string,
): Promise<string | undefined> {
  if (configuredCacheDir()) return;
  const [home, dest] = await Promise.all([
    stagingVolumes.device(dirname(cache.cachePath)),
    stagingVolumes.device(dirname(targetPath)),
  ]);
  if (home === undefined || dest === undefined || home === dest) return;
  const local = destinationPartialPath(cache.cacheKey, targetPath);
  if (await hasPayload(local)) return local;
  if (await hasPayload(cache.cachePath) || await hasPayload(cache.partialPath)) return;
  return local;
}

/** Keep staged files out of the model list and reject redirected scratch paths. */
export async function prepareDestinationStaging(partial: string): Promise<void> {
  const dir = dirname(partial);
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const [info, parent] = await Promise.all([lstat(dir), stat(dirname(dir))]);
  if (
    !info.isDirectory() || info.isSymbolicLink() || info.dev !== parent.dev ||
    (process.platform !== "win32" &&
      ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())))
  ) {
    throw new ModelError(`Refusing a redirected or shared download staging directory at ${dir}. Choose a private COMFYUI_DOWNLOAD_CACHE_DIR.`);
  }
  // A previous session can leave a real partial and sidecars. Never follow
  // symlinks or hardlinks into an unrelated file when resuming or truncating.
  for (const suffix of ["", ".etag", ".rejected", ".seg", ".lock"]) {
    let entry;
    try {
      entry = await lstat(partial + suffix);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (!entry.isFile() || entry.nlink !== 1 || entry.isSymbolicLink()) {
      throw new ModelError(`Refusing an unexpected staged download entry at ${partial + suffix}.`);
    }
  }
}
