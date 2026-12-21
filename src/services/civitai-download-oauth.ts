// #3026. Human-operated login only. The agent cannot start a browser, select a
// profile, supply a client ID or obtain a token through a tool. This client is
// independent of the panel's Civitai browser, which needs different grants.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config, getInstanceSlug, isLocalMode } from "../config.js";
import { DownloadGrantStore, type Grant } from "./civitai-download-store.js";
import { civitaiDisabled, shouldDispatchDownloadToManager } from "./model-resolver.js";
import { runLoopbackPKCE, type OAuthDeps } from "./oauth-flow.js";

const HUB = "https://auth.civitai.com/api/auth/oauth";
const SCOPE = "5"; // UserRead (1, mandatory) | ModelsRead (4). No writes or Buzz.
const LOGIN = "comfyui-mcp civitai login";
const REAUTH = "Civitai download sign-in expired or could not be renewed. Run " + LOGIN + " again.";

class SignInError extends Error {}

function token(value: unknown): value is string {
  return typeof value === "string" && value.length <= 8192 && /^[a-zA-Z0-9._~+/-]+=*$/.test(value);
}

function grantFromResponse(raw: Record<string, unknown>, now: number): Grant {
  // Check the issuer's *actual* decimal grant, including on every rotation.
  // The developer guide shows "5". The hub's scopeToString currently serializes
  // the mask as ["5"]. A longer list could carry an additional grant.
  if (raw.scope !== SCOPE && raw.scope !== 5 &&
      !(Array.isArray(raw.scope) && raw.scope.length === 1 && raw.scope[0] === SCOPE)) {
    throw new SignInError("Civitai did not grant exactly UserRead and ModelsRead. Check this public client's scopes.");
  }
  const seconds = raw.expires_in;
  if (!token(raw.access_token) || typeof seconds !== "number" || !Number.isSafeInteger(seconds) ||
      seconds <= 0 || seconds > 86_400 || String(raw.token_type).toLowerCase() !== "bearer" ||
      (raw.refresh_token != null && !token(raw.refresh_token))) {
    throw new SignInError("Civitai returned an invalid download grant.");
  }
  return { access: raw.access_token, refresh: raw.refresh_token ?? undefined, expires: now + seconds * 1000 };
}

// Avoid cmd/start: '&' in a query must be passed literally. Only the PKCE
// authorization URL is given to the browser. No shell and no URL logging.
function openBrowser(url: string): Promise<void> {
  const win = process.platform === "win32";
  const cmd = win ? join(process.env.SystemRoot!, "System32", "rundll32.exe")
    : process.platform === "darwin" ? "/usr/bin/open" : "xdg-open";
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, win ? ["url.dll,FileProtocolHandler", url] : [url],
      { stdio: "ignore", detached: true, windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Browser unavailable")));
    child.unref();
  });
}

export class CivitaiDownloader {
  constructor(
    private readonly store: DownloadGrantStore,
    private readonly client: string,
    private readonly deps: OAuthDeps = {},
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async post(action: "token" | "revoke", params: Record<string, string>): Promise<Response> {
    return (this.deps.fetch ?? fetch)(HUB + "/" + action, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.client, ...params }).toString(),
    });
  }

  async login(): Promise<string> {
    const before = await this.store.read();
    if (before.pendingUntil > this.now()) throw new SignInError("A Civitai refresh is in progress. Try again shortly.");
    let raw: Record<string, unknown>;
    try {
      const result = await runLoopbackPKCE({
        id: "civitai", kind: "loopback_pkce", label: "Civitai downloads", tokenFile: "",
        clientId: this.client, authorizeUrl: HUB + "/authorize", tokenUrl: HUB + "/token",
        scopes: [SCOPE, "offline_access"], apiHostAllowlist: ["auth.civitai.com"],
        loopbackPort: 0, redirectPath: "/civitai/download/callback",
      }, { ...this.deps, openBrowser: this.deps.openBrowser ?? openBrowser });
      raw = result.raw;
    } catch {
      // Never surface issuer response bodies, callback parameters or a fetch cause.
      throw new SignInError("Could not finish Civitai sign-in. Check browser consent and the client's loopback redirect.");
    }
    const grant = grantFromResponse(raw, this.now());
    if (!await this.store.replace(before.revision, grant)) {
      throw new SignInError("The Civitai session changed during sign-in. Run comfyui-mcp civitai status.");
    }
    return grant.refresh
      ? "Signed in for read-only model downloads. Automatic renewal is enabled."
      : "Signed in for read-only downloads until expiry. Approve Stay connected to enable renewal.";
  }

  async status(): Promise<string> {
    const { pendingUntil, grant } = await this.store.read();
    if (pendingUntil > this.now()) return "Civitai download renewal is in progress.";
    if (!grant) return pendingUntil ? REAUTH : "Signed out of Civitai downloads.";
    const renewal = grant.refresh ? "Automatic renewal enabled." : "No automatic renewal.";
    return "Read-only Civitai download session. Access " +
      (grant.expires > this.now() ? "expires " : "expired ") + new Date(grant.expires).toISOString() + ". " + renewal;
  }

  async logout(online: boolean): Promise<string> {
    const { revision, grant, pendingUntil } = await this.store.read();
    if (pendingUntil > this.now() || !await this.store.replace(revision)) {
      throw new SignInError("The grant is changing. Run comfyui-mcp civitai logout again shortly.");
    }
    if (!grant) return "Signed out locally. No stored credential to revoke.";
    if (online) {
      try {
        // Civitai revokes the associated access tokens with the refresh token.
        const res = await this.post("revoke", { token: grant.refresh ?? grant.access });
        if (res.ok) return "Signed out locally. Civitai received the revocation request.";
      } catch {
        // Local state has already been cleared. Do not save or retry the token.
      }
    }
    throw new SignInError("Signed out locally. Revoke this app in Civitai settings to finish disconnecting.");
  }

  async access(): Promise<string | undefined> {
    const deadline = Date.now() + 35_000;
    for (;;) {
      const { revision, pendingUntil, grant } = await this.store.read();
      const now = this.now();
      if (pendingUntil > now) {
        if (Date.now() >= deadline) throw new SignInError("Civitai renewal is taking longer than expected.");
        await delay(100);
        continue;
      }
      if (!grant) {
        if (pendingUntil) throw new SignInError(REAUTH);
        return undefined;
      }
      if (grant.expires > now + 30_000 || (!grant.refresh && grant.expires > now)) return grant.access;
      if (!grant.refresh) throw new SignInError(REAUTH);
      // Commit retirement BEFORE sending the single-use token. Even a transport
      // failure or process crash after this point must never cause a replay.
      if (!await this.store.replace(revision, undefined, now + 32_000)) continue;
      try {
        const res = await this.post("token", { grant_type: "refresh_token", refresh_token: grant.refresh });
        if (!res.ok) throw new SignInError(REAUTH);
        const next = grantFromResponse(await res.json() as Record<string, unknown>, this.now());
        if (next.refresh === grant.refresh) throw new SignInError(REAUTH);
        if (!await this.store.replace(revision + 1, next)) throw new SignInError(REAUTH);
        return next.access;
      } catch {
        await this.store.replace(revision + 1, undefined, 1);
        throw new SignInError(REAUTH);
      }
    }
  }
}

function profile(): string {
  return JSON.stringify([getInstanceSlug(), resolve(config.comfyuiPath ?? "."), process.env.COMFYUI_MCP_CIVITAI_PROFILE ?? ""]);
}

async function withDownloader<T>(run: (client: CivitaiDownloader) => Promise<T>): Promise<T> {
  const id = process.env.COMFYUI_MCP_CIVITAI_CLIENT_ID?.trim();
  if (!id) throw new SignInError("Set COMFYUI_MCP_CIVITAI_CLIENT_ID to a dedicated public Civitai client ID.");
  try {
    const store = new DownloadGrantStore(homedir(), id, profile());
    try {
      return await run(new CivitaiDownloader(store, id));
    } finally {
      store.close();
    }
  } catch (err) {
    if (err instanceof SignInError) throw err;
    throw new SignInError("Cannot access private Civitai download storage. Check permissions and OS credential protection.");
  }
}

export async function civitaiCommand(argv: string[]): Promise<string> {
  const [action] = argv;
  if (argv.length !== 1 || !["login", "logout", "status"].includes(action)) {
    throw new SignInError("Usage: comfyui-mcp civitai <login|status|logout>");
  }
  if (action === "login" && (civitaiDisabled() || !isLocalMode() || !config.comfyuiPath)) {
    throw new SignInError("Civitai download login needs a local COMFYUI_PATH and Civitai access enabled.");
  }
  const text = await withDownloader((client) => action === "login" ? client.login()
    : action === "logout" ? client.logout(!civitaiDisabled()) : client.status());
  return text + (config.civitaiApiToken ? " CIVITAI_API_TOKEN takes precedence and is unchanged." : "");
}

// Set by the stdio entrypoint only, never by the HTTP or orchestrator routes.
let stdioProfile: string | undefined;
export function enableStdioCivitaiDownloads(): void {
  if (process.env.COMFYUI_MCP_CIVITAI_CLIENT_ID?.trim() && isLocalMode() && config.comfyuiPath) {
    stdioProfile = profile();
  }
}

export async function downloadAccess(): Promise<string | undefined> {
  if (!stdioProfile || !isLocalMode() || civitaiDisabled() || config.civitaiApiToken ||
      profile() !== stdioProfile || await shouldDispatchDownloadToManager()) return undefined;
  return withDownloader((client) => client.access());
}

/** Only the fixed first-party HTTPS download endpoint can receive this bearer.
 * The metadata response and its URLs are external input. */
export function assertDownloadEndpoint(raw: string, version: number): void {
  const refused = new SignInError("Civitai returned an unexpected model download URL. No credential was sent there.");
  let url: URL;
  try { url = new URL(raw); } catch { throw refused; }
  if (!Number.isSafeInteger(version) || version < 1 || url.origin !== "https://civitai.com" ||
      url.username || url.password || url.hash || url.pathname !== "/api/download/models/" + version ||
      [...url.searchParams.keys()].some((name) => !/^(type|format|size|fp|fileId)$/i.test(name))) {
    throw refused;
  }
}
