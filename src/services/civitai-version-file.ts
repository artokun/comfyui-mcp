import { config } from "../config.js";
import { CIVITAI_HEADERS } from "./civitai-panel-session.js";
import { civitaiDisabled, CIVITAI_DISABLED_MESSAGE } from "./model-resolver.js";
import { isCivitaiHost } from "./download-token-entry.js";
import { assertHostResolvesSafe, isBlockedHost } from "./workflow-url.js";

/**
 * Fetch one small CivitAI model-version file (a workflow .json or .zip) on the user's
 * behalf, for the panel's CivitAI browser.
 *
 * WHY THIS EXISTS. CivitAI's storage does not let a web page read a file, so the browser
 * can't load even a public one. A gated one also needs a credential, and both the CivitAI
 * tab's sign-in and the token saved in the API Keys card live on THIS machine. The sign-in
 * is tried first, then the saved token: either account may be the one with early access or
 * a purchase. Last comes a request without any, which is enough for a public file.
 *
 * The file is fetched HERE, so neither credential goes to the ComfyUI host or the page.
 * Each rides only in an `Authorization` header, only to CivitAI's own site, and is
 * dropped the moment CivitAI redirects to its storage host (which carries its own
 * signature in the URL and rejects a second credential). It is never put in a URL,
 * a log line, or an error message.
 */

const DOWNLOAD_PATH = "/api/download/models/";
/** What a file's type is judged by. */
const HEAD_BYTES = 512;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 60_000;
/**
 * Workflow archives are kilobytes. The cap is what keeps this from becoming a
 * way to pull a multi-gigabyte checkpoint through the bridge as base64.
 */
export const CIVITAI_VERSION_FILE_MAX_BYTES = 32 * 1024 * 1024;
/** `type` / `format` are CivitAI's own enum-like labels ("Training Data", "Other"). */
const QUERY_VALUE_RE = /^[A-Za-z0-9 ._-]{1,40}$/;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export type CivitaiVersionFileErrorCode =
  | "bad_request"
  | "disabled"
  | "no_token"
  | "token_withheld"
  | "auth_required"
  | "signin_refused"
  | "too_large"
  | "http_error"
  | "unreachable";

/**
 * A refusal or failure the panel can branch on. `status` is the HTTP status the
 * panel should treat this as (401 for both "no credential" and "CivitAI did not
 * accept it", so its existing gated-file handling applies).
 */
export class CivitaiVersionFileError extends Error {
  constructor(
    readonly code: CivitaiVersionFileErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CivitaiVersionFileError";
  }
}

export interface CivitaiVersionFileRequest {
  versionId: number;
  type?: string;
  format?: string;
}

export interface CivitaiVersionFileDeps {
  /** The CivitAI tab's sign-in; undefined when signed out. */
  signIn?: () => Promise<string | undefined>;
  /** The saved token; read from the credential store when omitted. */
  token?: string;
  /** The page that asks may not use the saved token. */
  withholdToken?: boolean;
  fetchImpl?: typeof fetch;
  /** DNS check for a redirect target; injectable so tests need no network. */
  resolvesPublic?: (host: string) => Promise<void>;
  maxBytes?: number;
}

/** One way to ask for the file. `name` completes "CivitAI did not accept …". */
interface Credential {
  secret?: string;
  name: string;
  origin: string;
  headers: Readonly<Record<string, string>>;
}

/** CivitAI answers a gated download with a redirect to its own sign-in page. */
function isSignInRedirect(target: URL): boolean {
  return isCivitaiHost(target.hostname) &&
    (/^\/login(\/|$)/i.test(target.pathname) || target.searchParams.get("reason") === "download-auth");
}

/** Whether these first bytes begin a zip archive or a JSON document. */
function isWorkflowFile(head: Buffer): boolean {
  if (head.subarray(0, 4).equals(Buffer.from("PK\x03\x04", "latin1"))) return true;
  return /^(\xef\xbb\xbf)?[ \t\r\n]*[{[]/.test(head.toString("latin1"));
}

/** The path and query to ask for, the same on both of CivitAI's sites. */
function buildPath(req: CivitaiVersionFileRequest): string {
  if (!Number.isSafeInteger(req.versionId) || req.versionId <= 0) {
    throw new CivitaiVersionFileError(
      "bad_request",
      400,
      "a positive numeric CivitAI model-version id is required",
    );
  }
  const query = new URLSearchParams();
  for (const key of ["type", "format"] as const) {
    const value = req[key];
    if (value === undefined || value === "") continue;
    if (typeof value !== "string" || !QUERY_VALUE_RE.test(value)) {
      throw new CivitaiVersionFileError("bad_request", 400, `"${key}" is not a CivitAI file ${key}`);
    }
    query.set(key, value);
  }
  return `${DOWNLOAD_PATH}${req.versionId}${query.size ? `?${query}` : ""}`;
}

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const tooLarge = (): CivitaiVersionFileError =>
    new CivitaiVersionFileError(
      "too_large",
      413,
      `the file is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MB limit for files ` +
        `loaded through the panel; model files are downloaded with download_model instead`,
    );
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let checked = false;
  const check = (): void => {
    if (!isWorkflowFile(Buffer.concat(chunks).subarray(0, HEAD_BYTES))) {
      throw new CivitaiVersionFileError(
        "http_error",
        502,
        "CivitAI did not return a workflow file (.json or .zip)",
      );
    }
    checked = true;
  };
  // Leaving the loop with an error cancels the rest of the body.
  for await (const value of res.body ?? []) {
    total += value.byteLength;
    if (total > maxBytes) throw tooLarge();
    chunks.push(value);
    if (!checked && total >= HEAD_BYTES) check();
  }
  if (!checked) check();
  return Buffer.concat(chunks);
}

/**
 * Fetch the file. Resolves its bytes, or throws CivitaiVersionFileError — whose
 * message never contains a credential or a signed URL.
 */
export async function fetchCivitaiVersionFile(
  req: CivitaiVersionFileRequest,
  deps: CivitaiVersionFileDeps = {},
): Promise<Buffer> {
  if (civitaiDisabled()) {
    throw new CivitaiVersionFileError("disabled", 403, CIVITAI_DISABLED_MESSAGE);
  }
  const path = buildPath(req);
  let access: string | undefined;
  let unread: unknown;
  try {
    access = await deps.signIn?.();
  } catch (err) {
    unread = err; // the saved token may still do
  }
  // Captured ONCE: the getter re-reads the credential store on every access.
  const saved = (deps.token ?? config.civitaiApiToken)?.trim();
  const token = deps.withholdToken ? undefined : saved;
  const ways: Credential[] = [];
  if (access) {
    // The site the sign-in's other calls go to, asked the same way.
    ways.push({ secret: access, name: "the CivitAI sign-in", origin: "https://civitai.red", headers: CIVITAI_HEADERS });
  }
  if (token) {
    const name = access ? "the CivitAI sign-in or the saved token" : "the saved token";
    ways.push({ secret: token, name, origin: "https://civitai.com", headers: {} });
  }
  let refused: CivitaiVersionFileError | undefined;
  for (const way of ways) {
    try {
      return await fetchWith(path, deps, way);
    } catch (err) {
      if (!(err instanceof CivitaiVersionFileError) || err.code !== "auth_required") throw err;
      refused = err;
    }
  }
  try {
    return await fetchWith(path, deps, {
      name: "a request without a sign-in",
      origin: "https://civitai.red",
      headers: CIVITAI_HEADERS,
    });
  } catch (err) {
    if (!(err instanceof CivitaiVersionFileError) || err.code !== "auth_required") throw err;
    // Its own code when the saved token played no part, so nobody is sent to replace it.
    if (refused && !token) throw new CivitaiVersionFileError("signin_refused", 401, refused.message);
    if (refused) throw refused;
    if (unread) {
      throw new CivitaiVersionFileError("http_error", 500, "the CivitAI sign-in could not be read or renewed");
    }
    if (saved && !token) {
      throw new CivitaiVersionFileError(
        "token_withheld",
        401,
        "there is no CivitAI sign-in for this page, and the saved token is used only with the ComfyUI that comfyui-mcp started with",
      );
    }
    throw new CivitaiVersionFileError(
      "no_token",
      401,
      "there is no CivitAI sign-in and no saved token, so this file cannot be requested on your behalf",
    );
  }
}

async function fetchWith(path: string, deps: CivitaiVersionFileDeps, by: Credential): Promise<Buffer> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolvesPublic = deps.resolvesPublic ?? ((host: string) => assertHostResolvesSafe(host));
  const maxBytes = deps.maxBytes ?? CIVITAI_VERSION_FILE_MAX_BYTES;

  let url = by.origin + path;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    // The credential belongs to the site that issued it and to nothing else.
    const credentialed = new URL(url).origin === by.origin;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: { ...by.headers, ...(credentialed && by.secret ? { Authorization: `Bearer ${by.secret}` } : {}) },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // The cause is named by KIND only: a fetch error can quote the URL it was
      // given, and a redirect target is a signed link.
      const kind = err instanceof Error ? err.name : "Error";
      throw new CivitaiVersionFileError(
        "unreachable",
        502,
        `CivitAI could not be reached from the machine running comfyui-mcp (${kind})`,
      );
    }

    if (REDIRECTS.has(res.status)) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new CivitaiVersionFileError("http_error", 502, "CivitAI sent a redirect with no Location");
      }
      let target: URL;
      try {
        target = new URL(location, url);
      } catch {
        throw new CivitaiVersionFileError("http_error", 502, "CivitAI sent a redirect that is not a URL");
      }
      if (isSignInRedirect(target)) {
        throw new CivitaiVersionFileError(
          "auth_required",
          401,
          `CivitAI did not accept ${by.name} for this file: it is invalid or expired, or ` +
            "this file needs early access or a purchase on that account",
        );
      }
      if (target.protocol !== "https:" || isBlockedHost(target.hostname.toLowerCase())) {
        throw new CivitaiVersionFileError(
          "http_error",
          502,
          "CivitAI redirected the download to an address that will not be followed",
        );
      }
      try {
        await resolvesPublic(target.hostname);
      } catch {
        throw new CivitaiVersionFileError(
          "http_error",
          502,
          "CivitAI redirected the download to an address that will not be followed",
        );
      }
      url = target.toString();
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      throw new CivitaiVersionFileError(
        "auth_required",
        res.status,
        `CivitAI answered ${res.status} for this file with ${by.name}: it is invalid ` +
          `or expired, or the file needs early access or a purchase on that account`,
      );
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      throw new CivitaiVersionFileError(
        "http_error",
        res.status === 404 ? 404 : 502,
        `CivitAI answered HTTP ${res.status} instead of the file`,
      );
    }
    // A 200 that is a web page is the rendered sign-in page, not a file.
    if ((res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html")) {
      await res.body?.cancel().catch(() => undefined);
      throw new CivitaiVersionFileError(
        "auth_required",
        401,
        `CivitAI returned its sign-in page instead of the file: it did not accept ${by.name}`,
      );
    }
    return await readCapped(res, maxBytes);
  }
  throw new CivitaiVersionFileError("http_error", 502, "CivitAI redirected the download too many times");
}

/** The reply frame for one `civitai_file` request from the panel. (A type alias,
 *  not an interface, so it is assignable to the bridge's open frame record.) */
export type CivitaiFileReply = {
  type: "civitai_file_result";
  cid?: string;
  ok: boolean;
  data_base64?: string;
  bytes?: number;
  status?: number;
  code?: CivitaiVersionFileErrorCode;
  error?: string;
};

/**
 * The receipt for a `civitai_file` frame, pushed BEFORE the fetch starts.
 *
 * An orchestrator older than this feature drops the frame without a word, so a
 * panel that only waited for the result could not tell "still downloading" from
 * "will never answer". The receipt is that difference: a panel that gets none
 * within a few seconds knows this orchestrator cannot do it and says so, instead
 * of holding the user for the whole download timeout.
 */
export function civitaiFileAck(frame: { cid?: unknown }): Record<string, unknown> {
  return {
    type: "civitai_file_ack",
    ...(typeof frame.cid === "string" ? { cid: frame.cid } : {}),
  };
}

/**
 * Answer a panel `civitai_file` frame: `{cid, version_id, file_type?, format?}`.
 * Never throws; every outcome is a reply the panel can show.
 */
export async function answerCivitaiFileFrame(
  frame: { cid?: unknown; version_id?: unknown; file_type?: unknown; format?: unknown },
  deps: CivitaiVersionFileDeps = {},
): Promise<CivitaiFileReply> {
  const cid = typeof frame.cid === "string" ? frame.cid : undefined;
  const base = { type: "civitai_file_result" as const, ...(cid ? { cid } : {}) };
  try {
    const data = await fetchCivitaiVersionFile(
      {
        versionId: typeof frame.version_id === "number" ? frame.version_id : Number.NaN,
        type: typeof frame.file_type === "string" ? frame.file_type : undefined,
        format: typeof frame.format === "string" ? frame.format : undefined,
      },
      deps,
    );
    return { ...base, ok: true, data_base64: data.toString("base64"), bytes: data.byteLength };
  } catch (err) {
    if (err instanceof CivitaiVersionFileError) {
      return { ...base, ok: false, status: err.status, code: err.code, error: err.message };
    }
    // Anything unexpected is reported by kind only, for the same reason as above.
    return {
      ...base,
      ok: false,
      status: 500,
      code: "http_error",
      error: `the file could not be fetched (${err instanceof Error ? err.name : "Error"})`,
    };
  }
}
