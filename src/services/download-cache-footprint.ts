import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { isCachePayload } from "./download-cache-entry.js";

// An unfiltered listing can run while the cache is busy or on a slow volume.
// Bound the work, include unrelated directory entries in the bound, and never
// pile more scans onto a hung filesystem call.
const MAX_ENTRIES = 2048;
const SCAN_MS = 250;
let scanning = false;

function bucket(name: string): "retained" | "partial" | "scratch" | undefined {
  if (isCachePayload(name)) return "retained";
  if (!name.startsWith(".")) return;
  for (const suffix of [".partial.seg", ".partial"]) {
    if (name.endsWith(suffix) && isCachePayload(name.slice(1, -suffix.length))) {
      return suffix === ".partial" ? "partial" : "scratch";
    }
  }
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = Math.min(4, Math.floor(Math.log2(bytes) / 10));
  return `${+(bytes / 1024 ** unit).toFixed(2)} ${["B", "KiB", "MiB", "GiB", "TiB"][unit]}`;
}

/** Sum file lengths only. A partial can still be growing, a segmented scratch
 * file can have holes, and a retained inode may also be the installed model.
 * No file contents, names or operator-supplied paths belong in a tool reply. */
export async function cacheFootprintNote(
  dir: string,
  custom: boolean,
  limitBytes: number,
): Promise<string> {
  const root = custom ? "COMFYUI_DOWNLOAD_CACHE_DIR" : "~/.comfyui-mcp/cache";
  const prefix = `\n\n### Download cache\n\n\`${root}\` — `;
  const unknown = `${prefix}size unknown. The directory could not be fully inspected.`;
  if (scanning) return `${prefix}size unknown while a scan is in progress.`;
  scanning = true;
  let expired = false;
  const scan = async (): Promise<string> => {
    let opened = false;
    try {
      if (!(await lstat(dir)).isDirectory()) return unknown;
      if (expired) return unknown;
      const entries = await opendir(dir);
      opened = true;
      const totals = {
        retained: { count: 0, bytes: 0 },
        partial: { count: 0, bytes: 0 },
        scratch: { count: 0, bytes: 0 },
      };
      let seen = 0;
      let shared = 0;
      let incomplete = false;
      // Leaving the async iterator also closes the directory on break/throw.
      for await (const entry of entries) {
        if (expired || ++seen > MAX_ENTRIES) {
          incomplete = true;
          break;
        }
        const kind = bucket(entry.name);
        if (!kind || !entry.isFile()) continue;
        try {
          const info = await lstat(join(dir, entry.name));
          if (!info.isFile()) continue;
          totals[kind].count++;
          totals[kind].bytes += info.size;
          if (kind === "retained" && info.nlink > 1) shared += info.size;
        } catch {
          // Entries can move while we enumerate. Do not certify a total.
          incomplete = true;
        }
      }
      const parts: string[] = [];
      const { retained, partial, scratch } = totals;
      const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
      if (retained.count) parts.push(`${size(retained.bytes)} retained (${files(retained.count)})`);
      if (partial.count) parts.push(`${size(partial.bytes)} staged partials (${files(partial.count)})`);
      if (scratch.count) parts.push(`${size(scratch.bytes)} segmented scratch (${files(scratch.count)})`);
      if (!parts.length) return incomplete ? unknown : "";
      const notes = [
        parts.join(", ") + ".",
        "These file lengths do not measure reclaimable space or download progress.",
      ];
      if (incomplete) notes.push("Scan incomplete. The total is unknown.");
      if (shared) notes.push(`Other hard links share ${size(shared)} of the retained data.`);
      if (scratch.count) notes.push("Segmented scratch may contain unwritten ranges.");
      if (custom) notes.push("Matching names in a custom directory can include unrelated files.");
      notes.push(limitBytes > 0
        ? `The LRU limit for eligible entries is ${size(limitBytes)}.`
        : "No LRU limit is set (COMFYUI_LRU_CACHE_SIZE_GB).");
      return prefix + notes.join(" ");
    } catch (err) {
      if (!opened && (err as NodeJS.ErrnoException)?.code === "ENOENT") return "";
      return unknown;
    } finally {
      scanning = false;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => { expired = true; resolve(unknown); }, SCAN_MS);
  });
  try {
    return await Promise.race([scan(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
