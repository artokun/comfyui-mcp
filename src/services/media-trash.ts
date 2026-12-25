import { getComfyUIBaseUrl, getComfyuiTargetGeneration } from "../config.js";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { ComfyUIError, ValidationError } from "../utils/errors.js";
import { updateInManager } from "./panel-version-step.js";

/**
 * Trash / restore ComfyUI outputs through the comfyui-mcp-panel pack's Media
 * Manager routes (py/media_routes.py in comfyui-mcp-panel).
 *
 * WHY THROUGH THE PACK. ComfyUI core has no HTTP route that removes an output
 * file: `DELETE /api/assets/{id}` only hides the database record and the file
 * stays on disk. The pack's routes run in the ComfyUI process, so they work on
 * a remote box exactly as on this machine, and they never delete: a "trashed"
 * file is MOVED to `<folder>/.cmcp-trash/<stamp>/<relative path>`, from where
 * restore puts it back. Emptying the trash is deliberately not reachable from
 * here — the pack refuses that route to any request without a browser Origin,
 * and this module has no call for it.
 *
 * DRY RUN BY DEFAULT. `trashOutputs` asks the pack to validate each file and
 * report what WOULD move; nothing moves unless the caller passes
 * `confirm: true`.
 */

export const MEDIA_ROUTE = "/comfyui_mcp_panel/media";
const VERSION_ROUTE = "/comfyui_mcp_panel/version";
/** The first panel release that ships the Media Manager routes. */
export const MEDIA_MIN_PANEL_VERSION = "0.15.189";
/** The pack refuses a larger batch; a single tool call stays within one. */
export const MEDIA_MAX_BATCH = 1000;
const LIST_PAGE = 5000;
const REQUEST_TIMEOUT_MS = 60_000;

export type MediaRoot = "output" | "input" | "temp";
export type MediaKind = "image" | "video" | "other";

export interface MediaItem {
  id: string;
  root: MediaRoot;
  path: string;
  name: string;
  subfolder: string;
  size: number;
  mtime: number;
  kind: MediaKind;
  stamp?: string;
  trashed_at?: number | null;
}

export interface MediaFileResult {
  root: string | null;
  path: string | null;
  stamp?: string | null;
  status: string;
  code?: string;
  reason?: string;
  size?: number;
  trash_id?: string;
}

export interface MediaFilter {
  /** Case-insensitive substring of the relative path. */
  pattern?: string;
  /** A folder and everything under it; "" = the top level only. */
  subfolder?: string;
  kind?: MediaKind;
  /** Epoch seconds. */
  since?: number;
  until?: number;
}

/** The pack answered 404 for a Media route: decide which sentence the user gets. */
async function missingRoutesError(base: string): Promise<ComfyUIError> {
  let detail = "";
  try {
    const res = await comfyuiFetch(`${base}${VERSION_ROUTE}`, { signal: AbortSignal.timeout(4_000), redirect: "error" });
    if (res.status === 404) {
      detail = "The comfyui-mcp-panel pack is not installed on this ComfyUI. ";
    } else if (res.ok) {
      // unknown-ok: an unreadable version body only drops the "runs panel X" clause
      // from an error message that names the remedy either way.
      const body = (await res.json().catch(() => null)) as { version?: unknown } | null;
      if (body && typeof body.version === "string") {
        detail = `This ComfyUI reports comfyui-mcp-panel ${body.version}. `;
      }
    }
  } catch {
    // Could not ask; the generic sentence below still names the remedy.
  }
  return new ComfyUIError(
    `${detail}This operation needs the comfyui-mcp-panel Media Manager routes. Check the ComfyUI URL and ` +
      `${updateInManager(MEDIA_MIN_PANEL_VERSION)}. Or, if you use git, run git pull in the panel's folder in ` +
      `custom_nodes. Then restart ComfyUI.`,
    "MEDIA_ROUTES_MISSING",
  );
}

async function call<T>(path: string, init: RequestInit = {}, base = getComfyUIBaseUrl()): Promise<T> {
  const res = await comfyuiFetch(`${base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  // A 404 the pack did not author means the route is not there at all.
  if (res.status === 404 && !(body && body.source === "comfyui-mcp-panel")) {
    throw await missingRoutesError(base);
  }
  if (!res.ok || !body || body.ok === false) {
    const msg = body && typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
    throw new ComfyUIError(`The panel's Media Manager refused the request: ${msg}`, "MEDIA_REQUEST_FAILED");
  }
  return body as T;
}

function postJson<T>(path: string, payload: unknown, base?: string): Promise<T> {
  return call<T>(
    path,
    {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    base,
  );
}

interface ListPage {
  total: number;
  items: MediaItem[];
  total_bytes: number;
}

/** New panels measure the staging folder directly. Older Media Manager
 * versions ignore stage_usage and report total_bytes before pagination.
 * A missing route or non-conforming response is never an empty folder. */
export async function inputSubfolderBytes(subfolder: string, base: string): Promise<number> {
  const query = new URLSearchParams({ dir: "input", subfolder, limit: "1", stage_usage: "1" });
  const page = await call<ListPage & { ok: boolean; dir: string; api: number }>(
    `${MEDIA_ROUTE}/list?${query}`, { redirect: "error" }, base,
  );
  if (page.ok !== true || page.api !== 1 || page.dir !== "input" ||
      !Number.isSafeInteger(page.total_bytes) || page.total_bytes < 0) {
    throw new Error("The remote panel did not report a valid input folder size.");
  }
  return page.total_bytes;
}

/** Every item in `dir` matching `filter`, newest first, up to `max`. */
export async function listMedia(
  dir: "output" | "input" | "trash",
  filter: MediaFilter = {},
  max = MEDIA_MAX_BATCH,
  base?: string,
): Promise<{ items: MediaItem[]; total: number }> {
  const items: MediaItem[] = [];
  let total = Infinity;
  let offset = 0;
  while (offset < total && items.length < max) {
    const q = new URLSearchParams({
      dir,
      offset: String(offset),
      limit: String(Math.min(LIST_PAGE, max - items.length)),
    });
    if (filter.pattern) q.set("q", filter.pattern);
    if (filter.subfolder !== undefined) q.set("subfolder", filter.subfolder);
    if (filter.kind) q.set("kind", filter.kind);
    if (filter.since !== undefined) q.set("since", String(filter.since));
    if (filter.until !== undefined) q.set("until", String(filter.until));
    const page = await call<ListPage>(`${MEDIA_ROUTE}/list?${q.toString()}`, {}, base);
    total = Number(page.total) || 0;
    const got = Array.isArray(page.items) ? page.items : [];
    items.push(...got);
    offset += got.length;
    if (!got.length) break;
  }
  return { items, total: Number.isFinite(total) ? total : items.length };
}

function checkRelativePath(path: string): void {
  if (typeof path !== "string" || !path ||
      /[\\:\0*?]|\[[^\]]+\]|\{[^}]*,[^}]*\}/.test(path) ||
      path.split("/").some(p => !p || p !== p.trim() || p === "." || p === ".." || p.endsWith("."))) {
    throw new ValidationError(
      'trash_outputs requires exact, non-empty relative paths with forward slashes. ' +
      "Check for absolute paths, blank components, padding, traversal or globs.",
    );
  }
}

/** Never strip an absolute prefix, trim a name into a different file, or
 * let a relative prefix override an explicitly selected folder (#2945). */
export function joinOutputPath(filename: string, subfolder?: string): string {
  checkRelativePath(filename);
  if (subfolder === undefined) return filename;
  const folder = subfolder.replace(/\/$/, "");
  if (subfolder !== "") checkRelativePath(folder);
  if (!filename.includes("/")) return folder ? folder + "/" + filename : filename;
  if (filename.slice(0, filename.lastIndexOf("/")) !== folder) {
    throw new ValidationError("trash_outputs received a filename whose parent does not match subfolder.");
  }
  return filename;
}

export interface TrashOptions extends MediaFilter {
  root?: "output" | "input";
  filenames?: string[];
  confirm?: boolean;
}

export interface TrashOutcome {
  dry_run: boolean;
  /** Files that moved (confirm) or would move (dry run). */
  selected: MediaFileResult[];
  missing: MediaFileResult[];
  refused: MediaFileResult[];
  total_bytes: number;
  assets?: unknown;
  /** How many listed files the filter matched beyond the one-call cap. */
  truncated?: number;
}

/**
 * Validate (dry run) or move (confirm) a set of outputs to the trash.
 * Selection is EITHER explicit `filenames` OR a filter; at least one is needed,
 * so a bare call can never select "everything".
 */
export async function trashOutputs(opts: TrashOptions, base?: string): Promise<TrashOutcome> {
  const root = opts.root ?? "output";
  const names = opts.filenames;
  const hasFilter = !!opts.pattern?.trim() || !!opts.kind || opts.since !== undefined || opts.until !== undefined;
  if (names !== undefined && (!names.length || hasFilter)) {
    throw new ValidationError(
      "trash_outputs requires a non-empty list of exact filenames, optionally with subfolder. Omit filenames to select by filter.",
    );
  }
  if (names === undefined && !hasFilter && !opts.subfolder) {
    throw new ValidationError(
      'get_image action:"trash_outputs" needs `filenames` or a filter (`pattern`, `subfolder`, `kind`, `since`, `until`) — ' +
        "it never selects a whole folder by default.",
    );
  }
  let items: Array<{ root: string; path: string }>;
  let truncated = 0;
  if (names !== undefined) {
    if (names.length > MEDIA_MAX_BATCH) {
      throw new ValidationError(
        `get_image action:"trash_outputs" takes at most ${MEDIA_MAX_BATCH} files per call (got ${names.length}); split the list.`,
      );
    }
    items = names.map(f => ({ root, path: joinOutputPath(f, opts.subfolder) }));
  } else {
    if (opts.subfolder) checkRelativePath(opts.subfolder);
    if (opts.pattern !== undefined && !opts.pattern.trim()) {
      throw new ValidationError("trash_outputs cannot select files with a blank pattern.");
    }
    const generation = getComfyuiTargetGeneration();
    const listed = await listMedia(root, opts, MEDIA_MAX_BATCH, base);
    if (base === undefined && generation !== getComfyuiTargetGeneration()) {
      throw new ValidationError("The ComfyUI target changed while listing outputs. Nothing was moved. Review the new target first.");
    }
    // A filter over output/ lists temp/ videos too; trash only the asked-for root.
    items = listed.items.filter((i) => i.root === root).map((i) => ({ root: i.root, path: i.path }));
    truncated = Math.max(0, listed.total - listed.items.length);
  }
  if (!items.length) {
    return { dry_run: opts.confirm !== true, selected: [], missing: [], refused: [], total_bytes: 0 };
  }
  const dryRun = opts.confirm !== true;
  const res = await postJson<{ dry_run: boolean; results: MediaFileResult[]; assets?: unknown }>(
    `${MEDIA_ROUTE}/trash`,
    { items, dry_run: dryRun },
    base,
  );
  const results = Array.isArray(res.results) ? res.results : [];
  // A truncated or unrelated receipt cannot prove that zero files moved.
  if (res.dry_run !== dryRun || results.length !== items.length || results.some((r, i) =>
    r?.root !== root || r.path !== items[i].path ||
    !(r.status === "missing" || r.status === "refused" ||
      (dryRun ? r.status === "would_move" :
        r.status === "moved" && !!r.stamp && r.trash_id === `${root}:${r.stamp}/${r.path}`))
  )) {
    throw new ComfyUIError(
      'The panel did not confirm every requested output. Check get_image action:"list_trash" and the original paths before retrying.',
      "MEDIA_RECEIPT_MISMATCH",
    );
  }
  const selected = results.filter((r) => r.status === (dryRun ? "would_move" : "moved"));
  return {
    dry_run: dryRun,
    selected,
    missing: results.filter((r) => r.status === "missing"),
    refused: results.filter((r) => r.status === "refused"),
    total_bytes: selected.reduce((a, r) => a + (Number(r.size) || 0), 0),
    ...(dryRun ? {} : { assets: res.assets }),
    ...(truncated ? { truncated } : {}),
  };
}

/** Move trashed files back to where they came from. Never overwrites. */
export async function restoreOutputs(trashIds: string[], base?: string): Promise<MediaFileResult[]> {
  const ids = trashIds.filter((t) => typeof t === "string" && t.trim() !== "");
  if (!ids.length) {
    throw new ValidationError(
      'get_image action:"restore_outputs" requires `trash_ids` — the ids action:"list_trash" or action:"trash_outputs" returned.',
    );
  }
  if (ids.length > MEDIA_MAX_BATCH) {
    throw new ValidationError(
      `get_image action:"restore_outputs" takes at most ${MEDIA_MAX_BATCH} ids per call (got ${ids.length}).`,
    );
  }
  const res = await postJson<{ results: MediaFileResult[] }>(`${MEDIA_ROUTE}/restore`, { items: ids }, base);
  return Array.isArray(res.results) ? res.results : [];
}
