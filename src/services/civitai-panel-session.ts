import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../utils/logger.js";
import { DownloadGrantStore, type Grant } from "./civitai-download-store.js";
import { CALLBACK_PATH, CivitaiReturnListener, HOST } from "./civitai-return.js";

/**
 * The CivitAI sign-in of the panel's CivitAI tab: one per user account on this computer.
 *
 * It is separate from the downloader's sign-in (civitai-download-oauth.ts), which has
 * its own client and may only read models. Tokens, codes, the PKCE verifier and the
 * state stay in this process and its store. Nothing here logs an address or a reply.
 */

const CLIENT_ID = "1913e640-a9f7-4a4e-ae14-844d3b347555"; // public native client, no secret
// UserRead 1 | MediaRead 32 | CollectionsRead 131072 | CollectionsWrite 262144 | SocialWrite 524288
const SCOPE = "917537";
const HUB = "https://auth.civitai.com/api/auth/oauth";

/** CivitAI answers its site's own calls only to a request that looks like its site's. */
export const CIVITAI_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  Referer: "https://civitai.red/",
};

const ATTEMPT_MS = 600_000;
const TOKEN_TIMEOUT_MS = 20_000;
/** Longer than the request it covers, so nobody takes over a renewal that still runs. */
const PENDING_MS = TOKEN_TIMEOUT_MS + 12_000;
const RENEW_BEFORE_MS = 60_000;

export type CivitaiRequestCode =
  | "bad_request"
  | "disabled"
  | "not_signed_in"
  | "not_confirmed"
  | "unreachable"
  | "redirected"
  | "too_large"
  | "wrong_address"
  | "signin_failed"
  | "no_callback"
  | "storage";

export class CivitaiRefusal extends Error {
  constructor(readonly code: CivitaiRequestCode) {
    super(code);
  }
}

export interface CivitaiSessionDeps {
  fetch?: typeof fetch;
  now?: () => number;
  home?: string;
}

interface Attempt {
  id: string;
  state: string;
  verifier: string;
  stay: boolean;
  redirect: string;
  expires: number;
  timer: NodeJS.Timeout;
  redeeming?: Promise<void>;
}

/** Tells grants apart without keeping their credentials. */
const mark = (secret: string): string => createHash("sha256").update(secret).digest("hex");
const same = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(mark(a)), Buffer.from(mark(b)));

/** The body, or undefined when it is larger than `max`. Never a cut one. */
export async function readBounded(res: Response, max: number): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body ?? []) {
    total += chunk.byteLength;
    if (total > max) return undefined; // leaving the loop cancels the rest
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,8192}$/.test(value);
}

function grantFrom(raw: unknown, now: number): Grant | undefined {
  const { access_token: access, refresh_token: refresh, expires_in: lifetime = 3600 } =
    (raw ?? {}) as Record<string, unknown>;
  const seconds = Math.trunc(Number(lifetime));
  if (!isToken(access) || !(seconds > 0)) return undefined;
  return {
    access,
    ...(isToken(refresh) ? { refresh } : {}),
    expires: now + Math.min(seconds, 86_400) * 1000,
  };
}

function openStore(home: string): DownloadGrantStore {
  // Other parts of comfyui-mcp create this folder with the user's default mode, which on
  // some Linux systems lets the user's group write. The store refuses such a folder.
  const parent = join(home, ".comfyui-mcp");
  const st = lstatSync(parent, { throwIfNoEntry: false });
  if (process.platform !== "win32" && st?.isDirectory() && st.uid === process.getuid!() && st.mode & 0o022) {
    chmodSync(parent, st.mode & 0o755);
  }
  return new DownloadGrantStore(home, CLIENT_ID, "panel", "civitai-panel");
}

export class CivitaiPanelSession {
  private store?: DownloadGrantStore;
  private readonly listener = new CivitaiReturnListener(ATTEMPT_MS);
  private attempt?: Attempt;
  /** The grant a write was refused with, until the next status looks into it. */
  private suspect?: string;
  /** The last renewal, so a request refused with the old token may use the new one. */
  private rotated?: { from: string; to: string };

  constructor(private readonly deps: CivitaiSessionDeps = {}) {}

  now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  fetch(url: string, init: RequestInit): Promise<Response> {
    return (this.deps.fetch ?? fetch)(url, { redirect: "manual", ...init });
  }

  private async stored<T>(run: (store: DownloadGrantStore) => Promise<T>): Promise<T> {
    try {
      this.store ??= openStore(this.deps.home ?? homedir());
      return await run(this.store);
    } catch {
      throw new CivitaiRefusal("storage");
    }
  }

  /** One request to the issuer. Status 0 means it gave no usable answer. */
  private async token(params: Record<string, string>): Promise<{ status: number; grant?: Grant }> {
    try {
      const res = await this.fetch(`${HUB}/token`, {
        method: "POST",
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: CLIENT_ID, ...params }).toString(),
      });
      if (res.status !== 200) {
        await discard(res);
        return { status: res.status };
      }
      const body = await readBounded(res, 64 * 1024);
      return { status: 200, grant: body && grantFrom(JSON.parse(body.toString("utf8")), this.now()) };
    } catch {
      return { status: 0 };
    }
  }

  // ---- signing in ----------------------------------------------------------

  private active(attempt: Attempt): boolean {
    return this.attempt === attempt && this.now() < attempt.expires;
  }

  isPending(id: string): boolean {
    return this.attempt !== undefined && this.attempt.id === id && this.active(this.attempt);
  }

  /** Begin a sign-in. It ends one that was still open. */
  async start(stay: boolean): Promise<{ attempt: string; authorize_url: string }> {
    this.cancel();
    const id = randomBytes(16).toString("base64url");
    const attempt: Attempt = {
      id,
      state: randomBytes(32).toString("base64url"),
      verifier: randomBytes(48).toString("base64url"),
      stay,
      redirect: "",
      expires: this.now() + ATTEMPT_MS,
      timer: setTimeout(() => this.cancel(id), ATTEMPT_MS),
    };
    attempt.timer.unref();
    this.attempt = attempt;
    try {
      // Open the store first: no use in a consent that could not be saved.
      await this.stored(async () => undefined);
      const port = await this.listen(id);
      if (!port || !this.active(attempt)) throw new CivitaiRefusal("no_callback");
      attempt.redirect = `http://${HOST}:${port}${CALLBACK_PATH}`;
    } catch (err) {
      this.cancel(id);
      throw err;
    }
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: attempt.redirect,
      scope: SCOPE + (stay ? " offline_access" : ""),
      state: attempt.state,
      code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    return { attempt: id, authorize_url: `${HUB}/authorize?${query}` };
  }

  /** Wait for the browser on a free local port, or undefined when none could be opened. */
  private async listen(id: string): Promise<number | undefined> {
    let port: number | undefined;
    await this.listener.open(id, (frame) => {
      if (frame.type === "civitai_return_ready") {
        if (frame.ok) port = frame.port as number;
        return;
      }
      void this.complete(id, frame.address).then(
        () => logger.info("[civitai-panel] sign-in return → ok"),
        (err) => logger.info(`[civitai-panel] sign-in return → ${err instanceof CivitaiRefusal ? err.code : "error"}`),
      );
    });
    return port;
  }

  /** Finish a sign-in from its return address, received here or pasted by the user. */
  async complete(id: unknown, address: unknown): Promise<void> {
    const attempt = this.attempt;
    if (!attempt || attempt.id !== id || !this.active(attempt)) throw new CivitaiRefusal("signin_failed");
    const query = returnQuery(attempt, address);
    if (!query) throw new CivitaiRefusal("wrong_address");
    // The browser's return and a pasted copy can both arrive. The code works once.
    attempt.redeeming ??= this.redeem(attempt, query).finally(() => this.cancel(attempt.id));
    return attempt.redeeming;
  }

  private async redeem(attempt: Attempt, query: URLSearchParams): Promise<void> {
    const codes = query.getAll("code");
    if (query.has("error") || codes.length !== 1 || !codes[0]) throw new CivitaiRefusal("signin_failed");
    const { grant } = await this.token({
      grant_type: "authorization_code",
      code: codes[0],
      redirect_uri: attempt.redirect,
      code_verifier: attempt.verifier,
    });
    if (!grant) throw new CivitaiRefusal("signin_failed");
    if (!attempt.stay) delete grant.refresh;
    // Cancelled, replaced or signed out during the exchange: save nothing.
    if (!(await this.stored((store) => store.overwrite(grant, () => this.active(attempt))))) {
      throw new CivitaiRefusal("signin_failed");
    }
    this.suspect = this.rotated = undefined;
  }

  /** End the open sign-in. With an id, only that one. */
  cancel(id?: string): void {
    const attempt = this.attempt;
    if (!attempt || (id !== undefined && id !== attempt.id)) return;
    this.attempt = undefined;
    clearTimeout(attempt.timer);
    this.listener.close(attempt.id);
  }

  async signOut(): Promise<void> {
    this.cancel();
    this.suspect = this.rotated = undefined;
    await this.stored((store) => store.overwrite());
  }

  // ---- using the sign-in ---------------------------------------------------

  async status(): Promise<{ signed_in: boolean; refreshable: boolean }> {
    const { suspect } = this;
    this.suspect = undefined;
    const current = await this.access(suspect);
    return { signed_in: current !== undefined, refreshable: current?.refreshable ?? false };
  }

  /** CivitAI answered 401 to a write. The next status asks the issuer about that grant. */
  refusedWrite(access: string): void {
    this.suspect = mark(access);
  }

  /**
   * The access token to use now, renewed when it is about to expire. Undefined means
   * signed out. `verify` asks the issuer first: `true` for any grant, a mark for that one.
   */
  async access(verify?: true | string): Promise<{ access: string; refreshable: boolean } | undefined> {
    const started = Date.now();
    for (;;) {
      const { revision, pendingUntil, grant } = await this.stored((store) => store.read());
      if (!grant) return undefined;
      const { access, refresh } = grant;
      let { expires } = grant;
      const now = this.now();
      if (pendingUntil > now) {
        // Somebody is renewing, here or in another process. Its token is on the way.
        const waited = Date.now() - started;
        if (expires > now && waited >= 5_000) return { access, refreshable: true };
        if (waited >= PENDING_MS + 3_000) throw new CivitaiRefusal("unreachable");
        await delay(100);
        continue;
      }
      if (expires > now && (verify === true || verify === mark(access)) && (await this.issuerRefuses(access))) {
        expires = 0;
        if (!refresh) {
          if (await this.stored((store) => store.replace(revision))) return undefined;
          continue;
        }
      }
      if (!refresh || expires > now + RENEW_BEFORE_MS) {
        return expires > now ? { access, refreshable: refresh !== undefined } : undefined;
      }

      // Retire the one-use refresh token BEFORE sending it. A lost answer, a crash or
      // another process must never lead to a second use. The access token stays, so it
      // can be used until it expires when the renewal gets no answer.
      const kept: Grant = { access, expires };
      if (!(await this.stored((store) => store.replace(revision, kept, now + PENDING_MS)))) continue;
      const { status, grant: renewed } = await this.token({ grant_type: "refresh_token", refresh_token: refresh });
      const declined = status === 400 || status === 401;
      const next = renewed ?? (declined || expires <= this.now() ? undefined : kept);
      if (renewed) this.rotated = { from: mark(access), to: mark(renewed.access) };
      // Signed out or in again meanwhile: that wins, and this answer is dropped.
      if (!(await this.stored((store) => store.replace(revision + 1, next)))) continue;
      return next && { access: next.access, refreshable: next.refresh !== undefined };
    }
  }

  /** The renewed token of the same sign-in after CivitAI refused `denied`, if there is one. */
  async successor(denied: string): Promise<string | undefined> {
    const from = mark(denied);
    const next = await this.access(from);
    // Another account may have signed in since. Its token must not finish this request.
    return next && this.rotated?.from === from && this.rotated.to === mark(next.access) ? next.access : undefined;
  }

  /** A refused call alone does not prove the grant is gone. Only the issuer's own word does. */
  private async issuerRefuses(access: string): Promise<boolean> {
    try {
      const res = await this.fetch(`${HUB}/userinfo`, {
        headers: { Authorization: `Bearer ${access}` },
        signal: AbortSignal.timeout(3_000),
      });
      // On success the body is the user's profile. It is not read.
      if (res.status !== 401 || !/^application\/json\b/i.test(res.headers.get("content-type") ?? "")) {
        await discard(res);
        return false;
      }
      const body = await readBounded(res, 4096);
      return body !== undefined && JSON.parse(body.toString("utf8"))?.error === "invalid_token";
    } catch {
      return false; // not known, so the grant stays
    }
  }

  close(): void {
    this.cancel();
    this.store?.close();
    this.store = undefined;
  }
}

/** The query of `address` when it is exactly this attempt's return address. */
function returnQuery(attempt: Attempt, address: unknown): URLSearchParams | undefined {
  if (typeof address !== "string" || address.length > 8192) return undefined;
  let text = address.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`; // some browsers hide it
  if (!text.startsWith(`${attempt.redirect}?`)) return undefined;
  const query = new URLSearchParams(text.slice(attempt.redirect.length).split("#")[0]);
  const states = query.getAll("state");
  return states.length === 1 && same(states[0], attempt.state) ? query : undefined;
}

/** One per process. It opens nothing until the first request. */
export const civitaiPanel = new CivitaiPanelSession();
