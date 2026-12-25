// Secure bridge: when `connect` (or the panel orchestrator) drives a REMOTE
// https ComfyUI (e.g. a RunPod pod), the pod's HTTPS panel page cannot open a
// plain `ws://127.0.0.1:<bridge>` to the local bridge — browsers block insecure
// (ws://) sockets from a secure (https://) page (mixed-content) and gate
// public→loopback access (Private Network Access). This module makes it work
// transparently, via one of two backends:
//
//   cloudflared (default) — open a cloudflared quick tunnel to the loopback
//     bridge port, giving a `wss://<rand>.trycloudflare.com/?token=<token>` URL.
//     Zero setup, but the tunnel is ephemeral (a fresh random hostname every run,
//     "no uptime guarantee" per Cloudflare's own disclaimer for this product).
//     cloudflared reporting a tunnel as created does not mean its hostname is
//     live: Cloudflare can publish it minutes late. The URL is advertised at
//     once (the panel retries by itself), but the "ready" banner waits for a
//     reachability check, the user is told when we are waiting on Cloudflare,
//     and a tunnel is replaced only after a long window or once it has gone away.
//     Cloudflare also DELETES a quick tunnel that has had no connection for a
//     while (a network drop, a sleeping laptop). cloudflared says so ("Tunnel
//     not found") but keeps running, so that is acted on as soon as it is said:
//     the dead URL stops being advertised and a new tunnel is requested, a
//     bounded number of times.
//
//   relay (opt-in: COMFYUI_MCP_TUNNEL_BACKEND=relay + COMFYUI_MCP_RELAY_URL) —
//     dial OUT to a self-hosted comfyui-mcp-relay (Cloudflare Worker + Durable
//     Object; github.com/artokun/comfyui-mcp-relay, private) that gives a stable
//     wss:// endpoint under your own domain instead of a random one. See that
//     repo's README for the wire protocol.
//
// Either way: ADVERTISE the resulting URL to the pod's panel pack so the browser
// panel fetches and uses it automatically — the user never copies a URL. The pod
// serves that URL to anyone who can reach it, so it carries a ticket, not the
// token: a ticket gets a connection as far as the waiting room, and only a browser
// that proves it holds the pairing key gets past it (see UiBridge.useTicket). The
// token itself is generated per session, printed for the user, and never sent out.

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { startQuickTunnel, type QuickTunnel } from "./tunnel.js";
import { RelayClient } from "./relay-client.js";
import { logger } from "../utils/logger.js";
import { comfyuiFetch } from "../comfyui/fetch.js";
import type { UiBridge } from "./ui-bridge.js";
import { mayPair } from "./pod-pairing.js";
import { announcePairingOnce, noteAdvertisedTo, pairingKeyFor, signBridgeUrl } from "./bridge-pairing.js";
import {
  localResolverSees,
  probeTunnelOnce,
  waitForTunnelReachable,
  type TunnelProbeDeps,
  type TunnelProbeResult,
} from "./tunnel-reachability.js";

/**
 * waiting — a tunnel is open and its URL is advertised, but Cloudflare has not
 *           been seen publishing its hostname yet. The panel cannot connect
 *           until it does, and connects by itself when it does.
 * ready   — the hostname is published; the bridge URL works.
 * stalled — comfyui-mcp has stopped trying, and the user has been told once.
 *           Either the hostname was still unpublished after every allowed tunnel
 *           got its full window (the last tunnel stays open and advertised: it
 *           may still come alive), or no tunnel is open at all (no replacement
 *           could be started, or Cloudflare kept deleting them) and nothing is
 *           advertised.
 * stopped — torn down.
 */
export type SecureBridgeStatus = "waiting" | "ready" | "stalled" | "stopped";

export interface SecureBridge {
  /** The wss URL the panel connects to (token embedded): the URL of whichever
   *  tunnel is open right now, published yet or not. Changes when a quick tunnel
   *  is replaced; empty only if no tunnel is open. */
  readonly wssUrl: string;
  /** Re-advertise to the (possibly retargeted) pod. Safe to call repeatedly.
   *  Resolves false without contacting the pod if no tunnel is open. */
  advertise(comfyuiUrl: string): Promise<boolean>;
  status(): SecureBridgeStatus;
  /** Tear down the cloudflared tunnel. Idempotent. */
  stop(): void;
}

/** https://host → wss://host/?token=…  (the panel's bridge URL). */
function toWssUrl(httpsUrl: string, token: string): string {
  const u = new URL(httpsUrl);
  u.protocol = "wss:";
  u.search = "";
  u.searchParams.set("token", token);
  return u.toString();
}

/**
 * The URL the pod is given. The pod hands it to anyone who asks, so it carries the
 * ticket instead of the token, and `proof=1` tells the panel to prove it is paired.
 * `local` is the port of the same bridge on this computer. The pod's own `local_url`
 * is not signed, and a proof must not go to a port that somebody else picked.
 */
export function advertisedUrl(wssUrl: string, ticket: string, localUrl?: string): string {
  const u = new URL(wssUrl);
  u.searchParams.set("token", ticket);
  u.searchParams.set("proof", "1");
  if (localUrl) u.searchParams.set("local", new URL(localUrl).port);
  return u.toString();
}

/** Mask the token when logging a wss URL. */
function maskToken(url: string): string {
  return url.replace(/token=[^&]+/, "token=…");
}

/** Per-attempt ceiling for the advertise POST. Deliberately well under the retry
 *  budget: three attempts plus backoff must still finish in a bounded time, and a
 *  pod route that has not answered in ten seconds is not about to. */
const ADVERTISE_TIMEOUT_MS = 10_000;

/** The last failure logged per advertise endpoint. The remote heartbeat repeats every
 *  5 s, so an outage is logged when it starts or changes, not on every attempt. */
const loggedAdvertiseFailure = new Map<string, string>();

function warnAdvertiseFailure(endpoint: string, reason: string, message: string): void {
  if (loggedAdvertiseFailure.get(endpoint) === reason) return;
  loggedAdvertiseFailure.set(endpoint, reason);
  logger.warn(message);
}

/** Logs the outcome of a repeated advertise only when it differs from the last one. */
function advertiseOutcomeLog(): (target: string, url: string, ok: boolean) => void {
  let last = "";
  return (target, url, ok) => {
    const outcome = `${ok} ${target} ${url}`;
    if (outcome === last) return;
    last = outcome;
    if (ok) {
      logger.info(`[secure-bridge] advertised the secure bridge URL to the pod panel`);
    } else {
      logger.warn(
        `[secure-bridge] could not reach the pod panel to advertise the bridge URL — ` +
          `it is sent again by itself once the pod's ComfyUI answers`,
      );
    }
  };
}

/**
 * POST the bridge URL to the pod's panel pack so its browser panel can fetch it.
 * Retries a few times — the orchestrator may advertise before the pod route is
 * warm. Returns true on the first 2xx.
 */
export async function advertiseBridge(
  comfyuiUrl: string,
  wssUrl: string,
  shouldAdvertise?: (target: string) => boolean,
  localUrl?: string,
): Promise<boolean> {
  let endpoint: string;
  try {
    endpoint = new URL("/comfyui_mcp_panel/advertise_bridge", comfyuiUrl).toString();
  } catch {
    return false;
  }
  const body: { url: string; local_url?: string; sig?: string } = { url: wssUrl };
  if (localUrl) body.local_url = localUrl;
  // A public wss:// bridge is only used by the pod's panel when it carries a proof
  // signed with the pairing key the user carried to that pod (see bridge-pairing.ts).
  // Loopback ws:// advertisements need none — they never leave this machine.
  if (wssUrl.startsWith("wss://")) {
    if (!mayPair(comfyuiUrl) || (shouldAdvertise && !shouldAdvertise(comfyuiUrl))) return false;
    const key = pairingKeyFor(comfyuiUrl);
    if (key) {
      body.sig = signBridgeUrl(key, wssUrl);
      noteAdvertisedTo(comfyuiUrl, key);
      announcePairingOnce(comfyuiUrl, key);
    } else {
      logger.warn(
        "[secure-bridge] could not create/read the bridge pairing key " +
          "(~/.comfyui-mcp/bridge-pairing.json) — the pod's panel will refuse the advertised bridge",
      );
    }
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Re-check per attempt: the target may have moved DURING the retry sequence
    // — a stale pod must never receive the bridge URL (codex finding).
    if (shouldAdvertise && !shouldAdvertise(comfyuiUrl)) return false;
    try {
      const res = await comfyuiFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        // Without this the retry loop could not retry: a pod behind a proxy that
        // accepts the connection and then answers nothing (the characteristic
        // RunPod-route failure this function's own comment describes as "not warm
        // yet") left attempt 1 awaiting forever, so attempts 2 and 3 never ran and
        // bridge exposure hung with no error. A ceiling turns that hang into the
        // retry the loop was written to perform.
        signal: AbortSignal.timeout(ADVERTISE_TIMEOUT_MS),
      });
      if (res.ok) {
        loggedAdvertiseFailure.delete(endpoint);
        return true;
      }
      warnAdvertiseFailure(
        endpoint,
        `HTTP ${res.status}`,
        `[secure-bridge] advertise got HTTP ${res.status} from the pod panel`,
      );
      // The panel read it and said no. Asking again a moment later gets the same answer.
      if (res.status === 400 || res.status === 403) return false;
    } catch (err) {
      const reason = (err as Error).message;
      warnAdvertiseFailure(
        endpoint,
        reason,
        `[secure-bridge] advertise attempt ${attempt + 1}/3 failed: ${reason}`,
      );
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  return false;
}

/**
 * GET the panel's status route to learn where ComfyUI lives on THIS machine.
 *
 * The sidebar panel serves `/comfyui_mcp_panel/status` with a `base_path` — the
 * ComfyUI install root the panel is running inside (panel commit f45054e). The
 * orchestrator consumes it as a LAST-RESORT source of the local ComfyUI base for
 * an embedded loopback session that has no CLI-configured workspace (COMFYUI_PATH
 * unset AND auto-detect empty), so the path-dependent LOCAL surface still works —
 * the comfyui MCP runs in LOCAL mode (download_model / apply_manifest / model
 * scans) and panel_load_workflow's local fallback can resolve names (#296).
 *
 * Best-effort and time-bounded: returns undefined on ANY failure (unreachable,
 * non-2xx, non-JSON, missing/blank field) so it can only ADD a path — it must
 * NEVER throw or stall session start. Sent with the same auth headers as
 * advertiseBridge so a token-gated panel answers. Disk validation is the caller's
 * job (this returns the panel's raw claim).
 */
export async function fetchPanelBasePath(
  comfyuiUrl: string,
  timeoutMs = 2500,
): Promise<string | undefined> {
  let endpoint: string;
  try {
    endpoint = new URL("/comfyui_mcp_panel/status", comfyuiUrl).toString();
  } catch {
    return undefined;
  }
  try {
    const res = await comfyuiFetch(endpoint, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as unknown;
    if (!data || typeof data !== "object") return undefined;
    // Current panel builds publish this as `comfyui_path` (the live
    // folder_paths.base_path). Keep the original `base_path` spelling and the
    // camelCase alias for older/interoperating panel builds.
    const raw =
      (data as { comfyui_path?: unknown }).comfyui_path ??
      (data as { base_path?: unknown }).base_path ??
      (data as { basePath?: unknown }).basePath;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective LOCAL ComfyUI base directory for a session target,
 * consulting the panel's status route as a LAST-RESORT fallback (#296).
 *
 * Decision order — kept in ONE place so startup and the panel-`hello` retarget
 * path can never disagree about where ComfyUI lives:
 *   1. A CLI-configured / auto-detected local path (`localPath`) wins, but ONLY
 *      for a loopback, non-force-remote target (a REMOTE/force-remote target must
 *      never adopt a local dir — it isn't the remote host).
 *   2. Remote / force-remote target → undefined (routes through the Manager).
 *   3. Otherwise (loopback, non-force-remote, but NO local path) → GET the panel's
 *      `/comfyui_mcp_panel/status` `base_path` and adopt it, but ONLY if that path
 *      actually EXISTS on this machine (a bogus / remote-looking claim must not
 *      poison LOCAL mode).
 *
 * `fetchBasePath`/`exists` are injectable purely for tests; production uses the
 * real status fetch + `fs.existsSync`. Best-effort — never throws.
 */
export async function resolveComfyuiPathForTarget(opts: {
  target: string;
  localPath: string | undefined;
  forceRemote: boolean;
  isLoopback: boolean;
  fetchBasePath?: (url: string) => Promise<string | undefined>;
  exists?: (p: string) => boolean;
}): Promise<string | undefined> {
  const { target, localPath, forceRemote, isLoopback } = opts;
  if (!forceRemote && isLoopback && localPath) return localPath;
  if (forceRemote || !isLoopback) return undefined;
  const fetchBasePath = opts.fetchBasePath ?? fetchPanelBasePath;
  const exists = opts.exists ?? existsSync;
  let fromPanel: string | undefined;
  try {
    fromPanel = await fetchBasePath(target);
  } catch {
    return undefined; // bulletproof — a broken fetch must not break session start
  }
  if (fromPanel && exists(fromPanel)) return fromPanel;
  return undefined;
}

export interface SetupSecureBridgeOpts {
  bridgePort: number;
  comfyuiUrl: string;
  token: string;
  /** What the pod is given in place of `token` (see UiBridge.useTicket). */
  ticket: string;
  /** Needed only by the relay backend, to feed relay-multiplexed panel
   *  connections into the same routing logic a direct loopback socket gets. */
  bridge: UiBridge;
  /** Optional guard evaluated PER ADVERTISE TARGET (a slow tunnel setup or a
   *  later retarget must not hand the bridge URL to a stale pod — codex).
   *  Receives each candidate target URL. */
  shouldAdvertise?: (target: string) => boolean;
  /** Loopback `ws://127.0.0.1:<bound-port>` so the pack's `/bridge_url` can
   *  follow the orchestrator off 9180 (#2030, panel#1596). */
  localUrl?: string;
  /** Called each time a bridge URL is shown to be usable: once the first
   *  tunnel's hostname is published, and again with the new URL after a quick
   *  tunnel has been replaced. Never called while Cloudflare has yet to publish
   *  the hostname, so a "ready" banner hung on it never describes a URL that
   *  does not resolve. */
  onReady?: (wssUrl: string) => void;
  /** Quick-tunnel reachability tuning and test seams (cloudflared backend only). */
  tunnelWatch?: QuickTunnelWatchOptions;
}

export interface QuickTunnelWatchOptions {
  /** Starts cloudflared. Defaults to startQuickTunnel. */
  startTunnel?: (port: number, host: string) => Promise<QuickTunnel>;
  /** DNS / HTTP / sleep used by the reachability probe. */
  probe?: Partial<TunnelProbeDeps>;
  /** How long a tunnel may stay unpublished before the user is told, once, that
   *  comfyui-mcp is waiting on Cloudflare. */
  noticeAfterMs?: number;
  /** How long a tunnel is given before it is replaced with a new one. Long on
   *  purpose: see QUICK_TUNNEL_WATCH_DEFAULTS. */
  recreateAfterMs?: number;
  /** Tunnels tried in a row (the first one included) before the user is told
   *  that Cloudflare is not publishing any of them. */
  maxTunnelAttempts?: number;
  /** How often a ready (or stalled) tunnel is re-checked. */
  healthIntervalMs?: number;
  /** How long a ready tunnel may fail its re-check before it is called gone. */
  healthConfirmWindowMs?: number;
  /** Pause after cloudflared fails to start, before the next attempt. Doubles
   *  with each failure in a row. */
  startRetryDelayMs?: number;
  /** How many tunnels that Cloudflare DELETED are replaced within
   *  `deletedReplaceWindowMs` before comfyui-mcp stops asking for more. */
  deletedReplaceLimit?: number;
  /** The rolling window `deletedReplaceLimit` is counted over. */
  deletedReplaceWindowMs?: number;
  /** Pause before the second replacement of a deleted tunnel within the window
   *  (the first is immediate). Doubles for each one after that. */
  deletedReplaceBackoffMs?: number;
}

/**
 * A quick tunnel's hostname normally resolves a second or two after cloudflared
 * reports it. When Cloudflare is slow it has been seen taking more than six
 * minutes, and the tunnel then worked: an unpublished tunnel is late, not dead.
 * Replacing one only restarts the wait (and spends quick-tunnel quota, which
 * Cloudflare rate-limits), so a tunnel gets ten minutes before it is replaced,
 * and the user hears about the wait long before that.
 */
export const QUICK_TUNNEL_WATCH_DEFAULTS = {
  noticeAfterMs: 25_000,
  recreateAfterMs: 10 * 60_000,
  maxTunnelAttempts: 3,
  healthIntervalMs: 30_000,
  healthConfirmWindowMs: 60_000,
  // Cloudflare rate-limits quick-tunnel creation (HTTP 429); asking again at
  // once only digs the hole deeper.
  startRetryDelayMs: 10_000,
  // A tunnel Cloudflare deleted is replaced at once: cloudflared can only have
  // been told "Tunnel not found" by the edge, so the network is back. A second
  // deletion soon after means the connection is still flapping, so that
  // replacement waits 30 s and a third 60 s. A fourth inside half an hour is
  // not replaced: every replacement is a new quick tunnel, and those are the
  // thing Cloudflare rate-limits per IP.
  deletedReplaceLimit: 3,
  deletedReplaceWindowMs: 30 * 60_000,
  deletedReplaceBackoffMs: 30_000,
} as const;

/** "25 seconds", "4 minutes": a duration a person can read in a log line. */
function describeDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

// The messages below name the tunnel by hostname only. The bridge token and
// the full URL never appear in them.

/** Said once when Cloudflare has deleted the tunnel that was in use. */
export function quickTunnelDeletedMessage(o: {
  host: string;
  /** 0: the replacement is requested straight away. */
  retryInMs: number;
}): string {
  const next =
    o.retryInMs > 0
      ? `will request a new tunnel in ${describeDuration(o.retryInMs)}`
      : `is requesting a new tunnel now`;
  return (
    `[secure-bridge] Cloudflare deleted quick tunnel ${o.host} (cloudflared reports "Tunnel not found"; this ` +
    `usually follows a network drop or the machine sleeping). Its URL will not work again, so comfyui-mcp has ` +
    `stopped advertising it and ${next}. Nothing needs doing: the pod's panel ` +
    `reconnects by itself once the new URL is advertised.`
  );
}

/** The one message a user gets when deleted tunnels are no longer replaced. */
export function quickTunnelDeletedGaveUpMessage(o: {
  host: string;
  /** Deletions inside the window, this one included. */
  deletions: number;
  windowMs: number;
}): string {
  return (
    `[secure-bridge] Cloudflare has deleted this session's quick tunnel ${o.deletions} times in the last ` +
    `${describeDuration(o.windowMs)} (last: ${o.host}). comfyui-mcp has stopped requesting replacements: ` +
    `Cloudflare rate-limits new quick tunnels, and asking for more would get this machine refused. No tunnel ` +
    `is open now, so nothing is advertised and the pod's panel cannot connect. What to do: check that this ` +
    `machine's network connection is stable and that it is not going to sleep, then stop comfyui-mcp and run ` +
    `the same connect command again to get a new tunnel. If this keeps happening, a self-hosted relay keeps ` +
    `one address across network drops: COMFYUI_MCP_TUNNEL_BACKEND=relay with COMFYUI_MCP_RELAY_URL ` +
    `(docs: self-hosted-relay).`
  );
}

/** Said once, early, while a new tunnel's hostname is not published yet. */
export function quickTunnelWaitingMessage(host: string): string {
  return (
    `[secure-bridge] waiting on Cloudflare: quick tunnel ${host} is created, but Cloudflare has not published ` +
    `its hostname yet. This can take several minutes. Nothing needs doing: the tunnel stays open, and the pod's ` +
    `panel will connect by itself once the hostname is published. Restarting comfyui-mcp will not speed this up ` +
    `(a restart starts the wait over with a new tunnel).`
  );
}

/** Said once when a tunnel the user was told to wait for becomes reachable. */
export function quickTunnelReachableMessage(o: {
  host: string;
  /** Time from the tunnel's creation to the first successful check. */
  waitedMs: number;
  /** false: the resolver this machine uses still answers "not found". */
  localResolverSees: boolean | undefined;
}): string {
  const cache =
    o.localResolverSees === false
      ? `The DNS resolver this machine uses still has its earlier "not found" answer cached, so a browser here ` +
        `may need another minute or two before the panel connects; that clears by itself.`
      : `A browser that looked the name up before it existed may keep its "not found" answer for another minute ` +
        `or two; the panel connects by itself after that.`;
  return (
    `[secure-bridge] quick tunnel ${o.host} is reachable now (Cloudflare published its hostname about ` +
    `${describeDuration(o.waitedMs)} after the tunnel was created). ${cache}`
  );
}

/**
 * The one message a user gets when Cloudflare published none of the tunnels
 * within their windows (or no tunnel could be kept open at all).
 */
export function quickTunnelStalledMessage(o: {
  host: string;
  /** Tunnels cloudflared actually created and that then stayed unpublished. */
  tunnelsTried: number;
  /** The window each tunnel was given. */
  perTunnelMs: number;
  /** true when a tunnel that had been working went away first. */
  replacing: boolean;
  /** true when the last tunnel is still open and advertised. */
  tunnelKept: boolean;
  /** Set when the last attempt failed to start cloudflared at all. */
  startError?: string;
}): string {
  const tried =
    `${o.tunnelsTried} tunnel${o.tunnelsTried === 1 ? "" : "s"} tried, about ${describeDuration(o.perTunnelMs)} each` +
    (o.host ? `; last: ${o.host}` : "");
  let what: string;
  if (o.tunnelsTried === 0) {
    what = o.replacing
      ? `the cloudflared quick tunnel stopped being reachable, and no replacement could be started`
      : `no cloudflared quick tunnel could be kept running`;
  } else if (o.replacing) {
    what =
      `the cloudflared quick tunnel stopped being reachable, and Cloudflare has still not published the ` +
      `hostname of a replacement (${tried})`;
  } else {
    what = `the cloudflared quick tunnel was created, but Cloudflare has still not published its hostname (${tried})`;
  }
  const startNote = o.startError ? ` The last attempt could not start cloudflared: ${o.startError}.` : "";
  const now = o.tunnelKept
    ? `comfyui-mcp keeps the last tunnel open and advertised, so the pod's panel connects by itself if the ` +
      `hostname does appear.`
    : `No tunnel is open now, so nothing is advertised; restart comfyui-mcp to try again.`;
  return (
    `[secure-bridge] ${what}.${startNote} This is on Cloudflare's side (quick tunnels come with no uptime ` +
    `guarantee), not a problem with your pod or your network. ${now} If you would rather not wait: ` +
    `(1) restart with --insecure-bridge (or COMFYUI_MCP_INSECURE_BRIDGE=1) if your browser runs on the same ` +
    `machine as comfyui-mcp, or reaches it over a port-forward; (2) use a self-hosted relay: ` +
    `COMFYUI_MCP_TUNNEL_BACKEND=relay with COMFYUI_MCP_RELAY_URL (docs: self-hosted-relay).`
  );
}

/**
 * Stand up the secure bridge and advertise its URL to the pod. Backend is
 * chosen by env (see the module doc comment above); cloudflared is the default.
 * Throws if the chosen backend can't come up (caller decides whether to fall
 * back to the plain ws bridge or fail).
 */
export async function setupSecureBridge(opts: SetupSecureBridgeOpts): Promise<SecureBridge> {
  const backendEnv = process.env.COMFYUI_MCP_TUNNEL_BACKEND?.trim().toLowerCase();
  const relayUrl = process.env.COMFYUI_MCP_RELAY_URL?.trim();
  if (backendEnv === "relay" || (backendEnv !== "cloudflared" && relayUrl)) {
    return setupRelayBridge(opts);
  }
  return setupCloudflaredBridge(opts);
}

/**
 * Dial a self-hosted comfyui-mcp-relay Worker as this session's orchestrator
 * connection. Each relay-multiplexed panel connection is fed into
 * bridge.attachRelayConnection, making it indistinguishable from a direct
 * loopback socket to the rest of the orchestrator.
 */
/**
 * The identity origin for a relay-attached panel connection (#1077).
 *
 * `scheme://host[:port]`, lowercased and port-normalised, matching the shape a
 * browser sends as `Origin` and `workflowIdentityParts()` expects. Returns
 * undefined when the URL cannot be parsed rather than inventing a string: a
 * WRONG origin is worse than none, because none refuses adoption visibly while a
 * wrong one scopes the fence to an identity no other transport will reproduce.
 */
export function relayIdentityOrigin(comfyuiUrl: string | undefined): string | undefined {
  if (typeof comfyuiUrl !== "string" || !comfyuiUrl.trim()) return undefined;
  try {
    // `new URL().origin` already omits a default port and lowercases the host,
    // which is exactly the normalisation the loopback path's header goes through.
    const origin = new URL(comfyuiUrl.trim()).origin;
    return origin && origin !== "null" ? origin.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** `o1-` tells the relay that this session belongs to whoever knows `owner`. */
export function relaySessionId(owner: string): string {
  return `o1-${createHash("sha256").update(owner).digest("hex")}`;
}

async function setupRelayBridge(opts: SetupSecureBridgeOpts): Promise<SecureBridge> {
  const { comfyuiUrl, ticket, bridge } = opts;
  const relayUrl = process.env.COMFYUI_MCP_RELAY_URL?.trim();
  if (!relayUrl) {
    throw new Error(
      "COMFYUI_MCP_TUNNEL_BACKEND=relay is set but COMFYUI_MCP_RELAY_URL is empty — set it to your " +
        "deployed comfyui-mcp-relay Worker URL (wss://…), or unset COMFYUI_MCP_TUNNEL_BACKEND to fall " +
        "back to the cloudflared quick-tunnel backend.",
    );
  }
  // Distinct from the bridge token — the session id is path-visible (low value,
  // just routes to the right Durable Object); the token is the actual secret.
  // The id is the hash of a secret only this process has, and the relay asks for that
  // secret before it lets anyone be the session's orchestrator. The ticket cannot do
  // that job: the pod publishes it.
  const owner = randomBytes(24).toString("hex");
  const sessionId = relaySessionId(owner);
  const client = new RelayClient({
    relayUrl,
    sessionId,
    owner,
    // The relay checks this before it forwards a panel, so here it is the ticket:
    // the bridge asks every relayed panel for its proof.
    token: ticket,
    accessKey: process.env.COMFYUI_MCP_RELAY_KEY?.trim() || undefined,
    // #1077 — the workflow-instance fence is scoped to the connection's
    // server-observed Origin, and a relay socket has no handshake to observe one
    // from: `attachRelayConnection` passed none, so `workflowIdentityParts()`
    // refused, and every relay-backend session was PERMANENTLY unable to adopt a
    // fence. The reporter refreshed, closed and reopened the tab, and traced it
    // to source before finding that nothing could have helped.
    //
    // It does not need the relay protocol to forward the browser's Origin. The
    // Origin identifies WHERE THE PANEL PAGE IS SERVED FROM, and that is the
    // ComfyUI this session is already pointed at — which the orchestrator holds
    // right here. It is DERIVED rather than observed, so it asserts what the
    // loopback path proves; in a single-machine session those are the same fact,
    // and the alternative is a fence nobody can ever adopt.
    onAttach: (sock) => bridge.attachRelayConnection(sock, relayIdentityOrigin(comfyuiUrl)),
  });
  client.start();
  try {
    await client.waitUntilOpen();
    await client.waitUntilOwned();
  } catch (err) {
    // A failed setup must not leave a reconnecting client behind — the 5s
    // retry would pile one on every attempt during a relay outage (codex).
    client.stop();
    throw err;
  }

  const wssUrl = advertisedUrl(`${relayUrl.replace(/\/+$/, "")}/s/${sessionId}`, ticket, opts.localUrl);
  logger.info(`[secure-bridge] bridge exposed via relay at ${maskToken(wssUrl)}`);

  const logOutcome = advertiseOutcomeLog();
  const advertise = async (target: string): Promise<boolean> => {
    const ok = await advertiseBridge(target, wssUrl, opts.shouldAdvertise, opts.localUrl);
    logOutcome(target, wssUrl, ok);
    return ok;
  };

  // No onReady: that banner says to paste the URL, and this one carries only the
  // ticket. advertiseBridge prints the pairing link, which is what opens a relay.

  if (!opts.shouldAdvertise || opts.shouldAdvertise(comfyuiUrl)) {
    await advertise(comfyuiUrl);
  }

  let stopped = false;
  return {
    wssUrl,
    advertise,
    status: () => (stopped ? "stopped" : "ready"),
    stop: () => {
      stopped = true;
      client.stop();
    },
  };
}

/**
 * Open a cloudflared quick tunnel to the loopback bridge and advertise its wss
 * URL to the pod.
 *
 * Throws only if cloudflared cannot be started at all (caller decides whether to
 * fall back to the plain ws bridge or fail). Everything after that runs in the
 * background, so a slow tunnel never delays start-up:
 *
 *   - the URL is advertised at once, and stays advertised: the panel retries by
 *     itself and connects the moment the hostname exists;
 *   - the hostname is probed until Cloudflare publishes it (tunnel-reachability.ts).
 *     Only then is onReady called, so the "ready" banner never describes a URL
 *     that does not resolve. If that takes more than a few seconds the user is
 *     told once that we are waiting on Cloudflare, and once more when it is up;
 *   - an unpublished tunnel is LATE, not dead, so it is kept. Only after a long
 *     window is it replaced, a bounded number of times;
 *   - if none is published, ONE message says so; the last tunnel stays open and
 *     advertised, and is still picked up if it comes alive;
 *   - a ready tunnel is re-checked on a slow timer, and one that goes away is
 *     reported once and replaced;
 *   - a tunnel cloudflared reports as deleted by Cloudflare ("Tunnel not found")
 *     is dropped the moment it says so, whatever state the bridge is in: its URL
 *     is no longer advertised, one line says what happened, and a new tunnel is
 *     requested. That is rationed (see QUICK_TUNNEL_WATCH_DEFAULTS); past the
 *     ration ONE message says so and what to do.
 *
 * It never switches to the plain ws bridge by itself: that stays the user's call.
 */
async function setupCloudflaredBridge(opts: SetupSecureBridgeOpts): Promise<SecureBridge> {
  const { bridgePort, token, ticket } = opts;
  const watch = { ...QUICK_TUNNEL_WATCH_DEFAULTS, ...opts.tunnelWatch };
  const startTunnel = opts.tunnelWatch?.startTunnel ?? startQuickTunnel;
  const probeDeps = opts.tunnelWatch?.probe;

  let state: SecureBridgeStatus = "waiting";
  /** Whichever cloudflared is running right now, published or not. */
  let live: QuickTunnel | null = null;
  /** Its wss URL: what gets advertised. Empty only when no tunnel is open. */
  let liveUrl = "";
  let liveSince = 0;
  /** The user has been told we are waiting and is owed the "reachable now" line. */
  let saidWaiting = false;
  let lastTarget = opts.comfyuiUrl;
  let healthTimer: ReturnType<typeof setInterval> | null = null;
  let checking = false;
  /** When Cloudflare deleted a tunnel of ours and it was replaced; oldest first. */
  let deletedAt: number[] = [];

  const isStopped = (): boolean => state === "stopped";
  const quietStop = (t: QuickTunnel | null): void => {
    try {
      t?.stop();
    } catch {
      // already gone
    }
  };
  const adopt = (t: QuickTunnel): void => {
    const url = toWssUrl(t.url, token);
    live = t;
    liveUrl = url;
    liveSince = Date.now();
    t.onGone?.(() => onTunnelDeleted(t));
  };
  const stopLive = (): void => {
    const t = live;
    live = null;
    liveUrl = "";
    quietStop(t);
  };
  const exited = (t: QuickTunnel): boolean => t.getState().status !== "running";
  const hostOf = (t: QuickTunnel): string => {
    try {
      return new URL(t.url).hostname;
    } catch {
      return "";
    }
  };

  // 127.0.0.1 (not localhost) — the bridge is IPv4 loopback-bound.
  const first: QuickTunnel = await startTunnel(bridgePort, "127.0.0.1");
  try {
    adopt(first);
  } catch (err) {
    quietStop(first);
    throw err;
  }
  // Safety net: kill the tunnel on any process exit (e.g. the orchestrator's
  // uncaughtException → process.exit(1) path, which bypasses the graceful
  // shutdown that also calls stop()). Idempotent. Does not fire on SIGKILL.
  process.once("exit", stopLive);

  const logOutcome = advertiseOutcomeLog();
  const advertise = async (target: string): Promise<boolean> => {
    lastTarget = target;
    // Advertised whether or not the hostname is published yet: the panel keeps
    // retrying, so it connects by itself as soon as the name exists.
    const url = liveUrl;
    if (isStopped() || !url) return false;
    const ok = await advertiseBridge(target, advertisedUrl(url, ticket, opts.localUrl), opts.shouldAdvertise, opts.localUrl);
    logOutcome(target, url, ok);
    return ok;
  };
  const advertiseNow = (): void => {
    if (!opts.shouldAdvertise || opts.shouldAdvertise(lastTarget)) void advertise(lastTarget);
  };

  const pause = (ms: number): Promise<void> =>
    probeDeps?.sleep
      ? probeDeps.sleep(ms)
      : new Promise<void>((resolve) => {
          setTimeout(resolve, ms).unref?.();
        });

  const stopHealth = (): void => {
    if (healthTimer) clearInterval(healthTimer);
    healthTimer = null;
  };

  /**
   * cloudflared has been told by Cloudflare that `tunnel` no longer exists.
   * Runs synchronously from cloudflared's own log line, in any state.
   *
   * Dropping the tunnel here, before anything is awaited, is what keeps this
   * from racing the other two paths that replace tunnels: an establish() or a
   * healthCheck() that was mid-wait on this tunnel finds `live` changed when it
   * wakes and returns without acting.
   */
  function onTunnelDeleted(tunnel: QuickTunnel): void {
    if (isStopped() || live !== tunnel) return; // one we had already let go of
    const host = hostOf(tunnel) || "(unknown host)";
    state = "waiting";
    stopHealth();
    stopLive(); // from here there is no URL: advertise() sends nothing

    const now = Date.now();
    deletedAt = deletedAt.filter((at) => now - at < watch.deletedReplaceWindowMs);
    if (deletedAt.length >= watch.deletedReplaceLimit) {
      state = "stalled";
      logger.error(
        quickTunnelDeletedGaveUpMessage({
          host,
          deletions: deletedAt.length + 1,
          windowMs: watch.deletedReplaceWindowMs,
        }),
      );
      return;
    }
    const retryInMs = deletedAt.length === 0 ? 0 : watch.deletedReplaceBackoffMs * 2 ** (deletedAt.length - 1);
    deletedAt.push(now);
    logger.warn(quickTunnelDeletedMessage({ host, retryInMs }));
    void (async () => {
      if (retryInMs > 0) await pause(retryInMs);
      if (state !== "waiting" || live) return;
      await establish(null, true);
    })().catch((err: unknown) => {
      logger.warn(`[secure-bridge] replacing the deleted tunnel failed unexpectedly: ${(err as Error).message}`);
    });
  }

  /** The live tunnel answered (or this machine cannot tell): call it usable. */
  const becomeReady = async (tunnel: QuickTunnel, host: string, result: TunnelProbeResult): Promise<void> => {
    state = "ready";
    if (result.state === "unknown") {
      // This machine could not see the tunnel either way (no direct DNS or
      // HTTPS out, a mandatory proxy…). That says nothing about the tunnel, so
      // behave as before this check existed and let the panel try it.
      logger.warn(
        `[secure-bridge] could not confirm from this machine that quick tunnel ${host || "(unknown host)"} ` +
          `is reachable (${result.detail}) — treating it as usable`,
      );
    }
    logger.info(`[secure-bridge] bridge exposed securely at ${maskToken(liveUrl)}`);
    if (saidWaiting && result.state === "reachable") {
      saidWaiting = false;
      const waitedMs = Date.now() - liveSince;
      const sees = await localResolverSees(host, probeDeps);
      if (isStopped() || live !== tunnel) return;
      logger.info(quickTunnelReachableMessage({ host, waitedMs, localResolverSees: sees }));
    }
    saidWaiting = false;
    try {
      opts.onReady?.(liveUrl);
    } catch (err) {
      logger.warn(`[secure-bridge] onReady handler failed: ${(err as Error).message}`);
    }
    startHealth();
  };

  /**
   * Wait for `initial` (or a freshly started tunnel) to be published, replacing
   * it only after its full window, up to the attempt limit. Ends in "ready" or
   * "stalled"; never throws.
   */
  const establish = async (initial: QuickTunnel | null, replacing: boolean): Promise<void> => {
    const max = watch.maxTunnelAttempts;
    let lastHost = "";
    let startError: string | undefined;
    let startFailures = 0;
    let tunnelsTried = 0;
    for (let attempt = 1; attempt <= max; attempt += 1) {
      if (isStopped()) return;
      const next = attempt < max ? ` — requesting a new tunnel (attempt ${attempt + 1}/${max})` : "";
      let tunnel = attempt === 1 ? initial : null;
      if (!tunnel) {
        let started: QuickTunnel | null = null;
        try {
          started = await startTunnel(bridgePort, "127.0.0.1");
          if (isStopped()) {
            quietStop(started);
            return;
          }
          adopt(started);
          tunnel = started;
          startError = undefined;
          startFailures = 0;
        } catch (err) {
          quietStop(started);
          startError = err instanceof Error ? err.message : String(err);
          logger.warn(
            `[secure-bridge] could not start a new quick tunnel (attempt ${attempt}/${max}): ${startError}`,
          );
          // Each failure in a row waits twice as long as the one before: a
          // refusal is most often Cloudflare's rate limit (HTTP 429).
          startFailures += 1;
          if (attempt < max) await pause(watch.startRetryDelayMs * 2 ** (startFailures - 1));
          continue;
        }
      }
      const current = tunnel;
      const host = hostOf(current);
      lastHost = host || lastHost;
      logger.info(
        `[secure-bridge] quick tunnel ${host || "(unknown host)"} created — checking that Cloudflare has ` +
          `published its hostname`,
      );
      advertiseNow();

      const result: TunnelProbeResult = host
        ? await waitForTunnelReachable(host, {
            windowMs: watch.recreateAfterMs,
            deps: probeDeps,
            isCancelled: () => isStopped() || exited(current),
            // Once per establish(): a replacement is announced by the line that
            // requested it, not by a second "waiting" notice.
            slowAfterMs: saidWaiting ? undefined : watch.noticeAfterMs,
            onSlow: () => {
              saidWaiting = true;
              logger.warn(quickTunnelWaitingMessage(host));
            },
          })
        : { state: "unknown", detail: "the tunnel URL could not be parsed" };
      if (isStopped() || live !== current) return;

      if (result.state !== "reachable" && exited(current)) {
        // cloudflared itself went away: there is nothing left to wait for.
        stopLive();
        logger.warn(
          `[secure-bridge] cloudflared for quick tunnel ${host || "(unknown host)"} exited before its ` +
            `hostname was published${next}`,
        );
        continue;
      }
      if (result.state !== "unpublished") {
        await becomeReady(current, host, result);
        return;
      }

      tunnelsTried += 1;
      saidWaiting = true;
      if (attempt < max) {
        logger.warn(
          `[secure-bridge] quick tunnel ${host} is still not published after ` +
            `${describeDuration(watch.recreateAfterMs)} (${result.detail})${next}; the wait starts over`,
        );
        stopLive();
      }
      // The last tunnel is kept: it stays advertised and may still come alive.
    }
    if (isStopped()) return;
    state = "stalled";
    logger.error(
      quickTunnelStalledMessage({
        host: lastHost,
        tunnelsTried,
        perTunnelMs: watch.recreateAfterMs,
        replacing,
        tunnelKept: live !== null,
        startError,
      }),
    );
    if (live) startHealth();
  };

  /** One cheap look at the live tunnel on the slow timer. */
  const healthCheck = async (): Promise<void> => {
    if ((state !== "ready" && state !== "stalled") || checking || !live) return;
    checking = true;
    const tunnel = live;
    const host = hostOf(tunnel);
    const label = host || "(unknown host)";
    try {
      if (state === "stalled") {
        // Still hoping the last tunnel comes alive; pick it up if it does.
        if (exited(tunnel)) {
          stopHealth();
          stopLive();
          logger.warn(
            `[secure-bridge] cloudflared for quick tunnel ${label} exited; nothing is advertised now — ` +
              `restart comfyui-mcp to try again`,
          );
          return;
        }
        if (!host) return;
        const once = await probeTunnelOnce(host, probeDeps);
        if ((state as SecureBridgeStatus) !== "stalled" || live !== tunnel) return;
        if (once.state === "reachable") await becomeReady(tunnel, host, once);
        return;
      }

      let reason = "";
      if (exited(tunnel)) {
        reason = "cloudflared exited";
      } else if (host) {
        const once = await probeTunnelOnce(host, probeDeps);
        if (once.state === "unpublished") {
          // One bad look is not a verdict — keep looking for a while first.
          const confirm = await waitForTunnelReachable(host, {
            windowMs: watch.healthConfirmWindowMs,
            deps: probeDeps,
            isCancelled: () => state !== "ready" || exited(tunnel),
          });
          if (exited(tunnel)) reason = "cloudflared exited";
          else if (confirm.state === "unpublished") reason = confirm.detail;
        }
      }
      if (!reason || (state as SecureBridgeStatus) !== "ready" || live !== tunnel) return;
      // Said once: `state` leaves "ready" here, so no later heartbeat or health
      // tick can reach this line for the same tunnel.
      logger.warn(
        `[secure-bridge] quick tunnel ${label} is no longer reachable (${reason}) — requesting a replacement`,
      );
      state = "waiting";
      stopHealth();
      stopLive();
      await establish(null, true);
    } catch (err) {
      logger.warn(`[secure-bridge] tunnel health check failed: ${(err as Error).message}`);
    } finally {
      checking = false;
    }
  };

  function startHealth(): void {
    stopHealth();
    healthTimer = setInterval(() => void healthCheck(), watch.healthIntervalMs);
    healthTimer.unref?.();
  }

  void establish(first, false).catch((err: unknown) => {
    logger.warn(`[secure-bridge] tunnel check failed unexpectedly: ${(err as Error).message}`);
  });

  return {
    get wssUrl() {
      return liveUrl;
    },
    advertise,
    status: () => state,
    stop: () => {
      state = "stopped";
      stopHealth();
      stopLive();
      process.off("exit", stopLive);
    },
  };
}
