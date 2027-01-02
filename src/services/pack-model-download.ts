import { assertModelDownloadAllowed } from "./model-download-policy.js";
import { extname } from "node:path";
import { getComfyUIBaseUrl } from "../config.js";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { ModelError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { reportDownloadProgress, type DownloadProgress } from "./download-progress.js";

/**
 * Server-side model downloads through the comfyui-mcp-panel pack.
 *
 * WHY THIS ROUTE EXISTS. A download the MCP cannot stream to a local disk (a
 * remote ComfyUI, or a loopback one whose models directory is not on this
 * machine) used to have one option: ComfyUI-Manager's install-model task. Read
 * from Manager's source, `check_whitelist_for_model` passes an install only when
 * its save path, base, filename and URL match an entry of Manager's own
 * model-list.json exactly — on released 3.x and on the v4 line from 4.4 onward
 * (4.0-4.3 accepted any URL) — and it reads neither `security_level` nor
 * `network_mode`. So an arbitrary HuggingFace, CivitAI or ModelScope link could
 * not be placed on such a host at all.
 *
 * The pack's `/comfyui_mcp_panel/models/*` routes (py/model_download.py) fetch in
 * the ComfyUI process instead. Compared with a Manager dispatch they report real
 * byte progress, can be cancelled, resume, carry a credential on the first hop,
 * refuse to overwrite a file, and check that the payload is the format its name
 * claims before giving it that name. Manager stays the fallback whenever the pack
 * is absent, too old, switched off for this connection, or cannot take the
 * request (a pickle checkpoint, a non-https URL, cloud-storage credentials).
 */

const PACK_API = 1;
/**
 * The operator's opt-in, read BY THE PACK (py/model_download.py in
 * comfyui-mcp-panel) from ComfyUI's own environment — never by this process. It
 * is declared here because this codebase's messages recommend it, and a remedy
 * that names an environment variable has to name one that something reads.
 */
export const PACK_DOWNLOAD_OPT_IN_ENV = "COMFYUI_MCP_MODEL_DOWNLOAD";
const VERSION_ROUTE = "/comfyui_mcp_panel/version";
const DOWNLOAD_ROUTE = "/comfyui_mcp_panel/models/download";
const PROBE_TIMEOUT_MS = 4_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** The pack holds the start reply until the upstream's first answer (up to ~15s). */
const START_TIMEOUT_MS = 45_000;
const POLL_MS = 1_000;
/** Consecutive unanswered polls before giving up on WATCHING (never on the fetch). */
const MAX_POLL_FAILURES = 60;

export interface PackDownloadCapability {
  api: number;
  enabled: boolean;
  /** Machine reason when `enabled` is false: "opt_in_required" | "disabled". */
  reason?: string;
  /** The pack's own sentence for a person, naming the remedy. */
  message?: string;
  extensions: string[];
  schemes: string[];
  authHeaders: string[];
}

/**
 * What asking the host about the pack route established. FOUR states, because
 * "the pack cannot do this", "the pack can but will not for this connection" and
 * "the host could not be asked" lead to three different sentences for the user,
 * and folding any two of them is how a caller ends up told to install something
 * that is already there.
 */
export type PackDownloadProbe =
  | { state: "available"; capability: PackDownloadCapability }
  | { state: "disabled"; capability: PackDownloadCapability }
  | { state: "absent" }
  | { state: "unknown" };

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase())
    : [];
}

/** Ask the connected ComfyUI whether its panel pack offers server-side downloads. */
export async function probePackModelDownload(
  base: string = getComfyUIBaseUrl(),
): Promise<PackDownloadProbe> {
  let res: Response;
  try {
    res = await comfyuiFetch(`${base}${VERSION_ROUTE}`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    return { state: "unknown" };
  }
  // No version route at all: the pack is not installed on this host.
  if (res.status === 404) return { state: "absent" };
  if (!res.ok) return { state: "unknown" };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { state: "unknown" };
  }
  const raw = (body as { model_download?: unknown } | null)?.model_download;
  // The route answered and carries no capability: a pack from before this feature.
  if (!raw || typeof raw !== "object") return { state: "absent" };
  const cap = raw as Record<string, unknown>;
  // A contract this build does not speak is treated as not offered, never guessed at.
  if (cap.api !== PACK_API) return { state: "absent" };
  const capability: PackDownloadCapability = {
    api: PACK_API,
    enabled: cap.enabled === true,
    reason: typeof cap.reason === "string" ? cap.reason : undefined,
    message: typeof cap.message === "string" ? cap.message : undefined,
    extensions: stringList(cap.extensions),
    schemes: stringList(cap.schemes),
    authHeaders: stringList(cap.auth_headers),
  };
  return capability.enabled
    ? { state: "available", capability }
    : { state: "disabled", capability };
}

/**
 * Which server-side route a download takes, decided ONCE per job.
 *
 * `packNote` on the Manager arm says why the pack route was not taken, in a form
 * that is only worth showing if Manager then fails: it is the remedy for the
 * failure the reader is looking at. Empty when there is nothing useful to say.
 */
export type ServerSideRoute =
  | { via: "pack"; base: string }
  | { via: "manager"; packNote: string };

export interface ServerSideRequest {
  /** The URL that would actually be requested (HF_ENDPOINT and query auth applied). */
  requestUrl: string;
  /** The filename the file will be saved under. */
  filename: string;
  /** Request headers the transfer needs (a HuggingFace/CivitAI token, an API key). */
  headers: Record<string, string>;
  /** Cloud-storage credentials (S3 SigV4): only the local streamer can sign those. */
  cloudAuth: boolean;
}

const PACK_PITCH =
  "The comfyui-mcp-panel pack can download a model from any https URL directly on the " +
  "ComfyUI host, with no ComfyUI-Manager model list involved";

function whyPackCannotTake(
  cap: PackDownloadCapability,
  req: ServerSideRequest,
): string | undefined {
  if (req.cloudAuth) return "cloud-storage credentials cannot be handed to it";
  let scheme = "";
  try {
    scheme = new URL(req.requestUrl).protocol.replace(/:$/, "").toLowerCase();
  } catch {
    return "the URL could not be parsed";
  }
  if (!cap.schemes.includes(scheme)) {
    return `it only fetches ${cap.schemes.join("/") || "https"} URLs and this one is ${scheme || "not a URL"}`;
  }
  const ext = extname(req.filename).toLowerCase();
  if (!cap.extensions.includes(ext)) {
    return (
      `it only saves ${cap.extensions.join(", ")} files and this one is "${ext || req.filename}" ` +
      `(pickle formats run code when loaded, so it refuses them on purpose)`
    );
  }
  const refused = Object.keys(req.headers).find(
    (name) => !cap.authHeaders.includes(name.toLowerCase()),
  );
  if (refused) return `it does not forward a "${refused}" request header`;
  return undefined;
}

/**
 * Pack or Manager, for a download that cannot be streamed locally.
 *
 * Never throws and never blocks a download: anything short of a clear "yes, the
 * pack will take this" resolves to the Manager route that existed before.
 */
export async function chooseServerSideRoute(
  req: ServerSideRequest,
  base: string = getComfyUIBaseUrl(),
): Promise<ServerSideRoute> {
  const probe = await probePackModelDownload(base).catch(
    (): PackDownloadProbe => ({ state: "unknown" }),
  );
  switch (probe.state) {
    case "available": {
      const why = whyPackCannotTake(probe.capability, req);
      if (!why) return { via: "pack", base };
      return {
        via: "manager",
        packNote: `${PACK_PITCH}, but it could not take this request: ${why}.`,
      };
    }
    case "disabled":
      return {
        via: "manager",
        packNote:
          `${PACK_PITCH}, and it is installed there, but that route is off for this connection. ` +
          (probe.capability.message ??
            `Set ${PACK_DOWNLOAD_OPT_IN_ENV}=1 in the environment ComfyUI starts with and restart it.`) +
          " Then re-issue this download.",
      };
    case "absent":
      return {
        via: "manager",
        packNote:
          `${PACK_PITCH}, but it is not installed on this host or is older than the release ` +
          `that added that. Install or update comfyui-mcp-panel there, restart ComfyUI, then ` +
          `re-issue this download.`,
      };
    default:
      // Could not ask. Saying anything about the pack here would be a guess.
      return { via: "manager", packNote: "" };
  }
}

/** One download as the pack reports it. */
interface PackJobView {
  id: string;
  status: "queued" | "downloading" | "done" | "error" | "cancelled";
  path: string;
  registered: boolean;
  downloaded: number;
  total: number;
  bytes_per_sec: number;
  resumed_from: number;
  error?: string | null;
  code?: string | null;
}

function asJobView(body: unknown): PackJobView | undefined {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object" || typeof b.id !== "string" || typeof b.status !== "string") {
    return undefined;
  }
  const num = (k: string): number => (typeof b[k] === "number" ? (b[k] as number) : 0);
  return {
    id: b.id,
    status: b.status as PackJobView["status"],
    path: typeof b.path === "string" ? b.path : "",
    registered: b.registered !== false,
    downloaded: num("downloaded"),
    total: num("total"),
    bytes_per_sec: num("bytes_per_sec"),
    resumed_from: num("resumed_from"),
    error: typeof b.error === "string" ? b.error : undefined,
    code: typeof b.code === "string" ? b.code : undefined,
  };
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/** The host's sentence, ended as one — its refusals do not all carry a full stop, and
 *  ours follows straight on. */
function sentence(text: string): string {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

function aborted(): DOMException {
  return new DOMException("The download was cancelled.", "AbortError");
}

/** Wait `ms`, or reject at once when the download is cancelled. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface PackDownloadResult {
  /** Absolute path of the finished file ON THE COMFYUI HOST. */
  path: string;
  bytes: number;
  /** False when ComfyUI has no model folder of that name, so its lists will not show the file. */
  registered: boolean;
  /** Bytes a kept partial already held when this transfer started (0 = from the beginning). */
  resumedFrom: number;
  /** True when the host had ALREADY finished this exact download (same URL, same
   *  destination) before this request and simply reported it again. Nothing was
   *  fetched by this call — and a listing that showed the file beforehand was
   *  showing this one, not an older namesake. */
  replayed: boolean;
}

export interface PackDownloadOptions {
  /** The ComfyUI this download was routed to; pinned for the whole operation. */
  base: string;
  requestUrl: string;
  headers: Record<string, string>;
  /** e.g. "loras" or "loras/style": the first segment is the ComfyUI model folder. */
  targetSubfolder: string;
  filename: string;
  /** The same tray identity the local streamer writes. */
  progress: Pick<DownloadProgress, "id" | "name" | "attempt" | "destinationId">;
  signal?: AbortSignal;
  /** The host's own byte counts, each time they are read. The tray row carries the
   *  same numbers, but only exists under the panel orchestrator; this is what lets
   *  `action:"status"` show progress in a plain MCP session too. */
  onProgress?: (bytes: { downloaded: number; total: number }) => void;
  pollMs?: number;
}

/**
 * Tell the host to stop. Best-effort by design: a cancel that cannot be delivered
 * must not turn the user's cancellation into an error, and the host's partial is
 * resumable either way.
 */
async function cancelOnHost(base: string, id: string): Promise<void> {
  try {
    await comfyuiFetch(`${base}${DOWNLOAD_ROUTE}/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    logger.warn("Could not deliver a download cancel to the ComfyUI host", {
      id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Download one model file onto the ComfyUI host through the panel pack, reporting
 * byte progress to the tray, and resolve only when the host says the file landed.
 *
 * Throws ModelError with the host's own reason on a refusal or a failed transfer,
 * and an AbortError when cancelled (after telling the host to stop).
 */
export async function downloadModelViaPack(
  opts: PackDownloadOptions,
): Promise<PackDownloadResult> {
  const { base, signal } = opts;
  if (signal?.aborted) throw aborted();
  assertModelDownloadAllowed(opts.requestUrl);
  const segments = opts.targetSubfolder.split(/[/\\]+/).filter(Boolean);
  const [folder, ...rest] = segments;
  const row = { ...opts.progress, downloaded: 0, total: 0, bytes_per_sec: 0 };

  let res: Response;
  try {
    res = await comfyuiFetch(`${base}${DOWNLOAD_ROUTE}`, {
      method: "POST",
      // The pack refuses a POST that does not declare JSON (its CSRF gate).
      headers: { "Content-Type": "application/json" },
      // Credentials travel in the body to the ComfyUI the user connected to, and
      // nowhere else: they are never logged here and the pack never echoes them.
      body: JSON.stringify({
        url: opts.requestUrl,
        folder,
        subfolder: rest.join("/"),
        filename: opts.filename,
        ...(Object.keys(opts.headers).length > 0 ? { headers: opts.headers } : {}),
      }),
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    });
  } catch (err) {
    if (signal?.aborted) throw aborted();
    throw new ModelError(
      `Could not reach the ComfyUI host's download route to start "${opts.filename}": ` +
        `${err instanceof Error ? err.message : String(err)}. Whether the host began fetching ` +
        `is NOT known. Re-issuing this same download is safe on this route: the host adopts a ` +
        `fetch it already has running for the same URL and destination instead of starting a second.`,
    );
  }
  const startBody = await readJson(res);
  let view = asJobView(startBody);
  if (!res.ok || !view) {
    const said = (startBody as { error?: unknown } | undefined)?.error;
    const code = (startBody as { code?: unknown } | undefined)?.code;
    throw new ModelError(
      typeof said === "string"
        ? `The ComfyUI host refused to download "${opts.filename}": ${sentence(said)} NOTHING was downloaded.`
        : `The ComfyUI host's download route answered HTTP ${res.status} without a usable reply; ` +
          `nothing is known to have been downloaded.`,
      { code: typeof code === "string" ? code : undefined, status: res.status },
    );
  }

  const jobId = view.id;
  const replayed = view.status === "done";
  const pollMs = opts.pollMs ?? POLL_MS;
  let failures = 0;
  for (;;) {
    if (view.status === "done") {
      reportDownloadProgress(
        { ...row, downloaded: view.total, total: view.total, status: "done" },
        true,
      );
      return {
        path: view.path,
        bytes: view.total,
        registered: view.registered,
        resumedFrom: view.resumed_from,
        replayed,
      };
    }
    if (view.status === "error" || view.status === "cancelled") {
      reportDownloadProgress({ ...row, status: "error" }, true);
      throw new ModelError(
        view.status === "cancelled"
          ? `The download of "${opts.filename}" was cancelled on the ComfyUI host (not by this ` +
            `session). Nothing was saved under that name; any partial file was kept there, so ` +
            `re-issuing resumes it.`
          : `The ComfyUI host could not download "${opts.filename}": ${sentence(view.error ?? "no reason was given")}`,
        { code: view.code ?? undefined },
      );
    }
    reportDownloadProgress({
      ...row,
      downloaded: view.downloaded,
      total: view.total,
      bytes_per_sec: view.bytes_per_sec,
      status: "downloading",
    });
    opts.onProgress?.({ downloaded: view.downloaded, total: view.total });

    try {
      await pause(pollMs, signal);
    } catch (err) {
      await cancelOnHost(base, jobId);
      throw err;
    }

    let next: PackJobView | undefined;
    let forgotten = false;
    try {
      const poll = await comfyuiFetch(`${base}${DOWNLOAD_ROUTE}/${encodeURIComponent(jobId)}`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (poll.status === 404) forgotten = true;
      else if (poll.ok) next = asJobView(await readJson(poll));
    } catch {
      // The host is briefly unreachable (a network blip, a busy server). Keep watching.
    }
    if (signal?.aborted) {
      await cancelOnHost(base, jobId);
      throw aborted();
    }
    if (forgotten) {
      reportDownloadProgress({ ...row, status: "error" }, true);
      throw new ModelError(
        `The ComfyUI host no longer knows this download of "${opts.filename}": ComfyUI was ` +
          `restarted while it was fetching, which stops the transfer. Its partial file is kept ` +
          `on the host, so re-issuing this same download resumes it where the source allows.`,
      );
    }
    if (next) {
      view = next;
      failures = 0;
      continue;
    }
    failures += 1;
    if (failures >= MAX_POLL_FAILURES) {
      reportDownloadProgress({ ...row, status: "error" }, true);
      throw new ModelError(
        `Lost contact with the ComfyUI host while it was downloading "${opts.filename}" ` +
          `(${failures} status checks in a row went unanswered). The outcome is NOT known: the ` +
          `host may still be fetching, or may have finished. Check list_local_models once the ` +
          `host is reachable. Re-issuing this same download is safe on this route: the host ` +
          `adopts its running fetch, resumes its partial, or reports the file it already finished.`,
      );
    }
  }
}
