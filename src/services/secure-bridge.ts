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
//     live, so the URL is advertised only after a reachability check passes, and
//     a tunnel that never comes up (or later dies) is replaced and reported.
//
//   relay (opt-in: COMFYUI_MCP_TUNNEL_BACKEND=relay + COMFYUI_MCP_RELAY_URL) —
//     dial OUT to a self-hosted comfyui-mcp-relay (Cloudflare Worker + Durable
//     Object; github.com/artokun/comfyui-mcp-relay, private) that gives a stable
//     wss:// endpoint under your own domain instead of a random one. See that
//     repo's README for the wire protocol.
//
// Either way: ADVERTISE the resulting URL to the pod's panel pack so the browser
// panel fetches and uses it automatically — the user never copies a URL. The
// token is the only thing gating a now-publicly-reachable bridge, so it is
// generated per session and checked constant-time on every WS upgrade
// (see UiBridge).

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { startQuickTunnel, type QuickTunnel } from "./tunnel.js";
import { RelayClient } from "./relay-client.js";
import { logger } from "../utils/logger.js";
import { comfyuiFetch } from "../comfyui/fetch.js";
import type { UiBridge } from "./ui-bridge.js";
import { announcePairingOnce, pairingKeyFor, signBridgeUrl } from "./bridge-pairing.js";
import {
  probeTunnelOnce,
  waitForTunnelReachable,
  type TunnelProbeDeps,
} from "./tunnel-reachability.js";

/**
 * verifying — a tunnel exists but has not been shown reachable yet (start-up, or
 *             a dead tunnel being replaced). Nothing is advertised.
 * ready     — the bridge URL is live and is being advertised.
 * failed    — gave up: no tunnel became reachable. Nothing is advertised.
 * stopped   — torn down.
 */
export type SecureBridgeStatus = "verifying" | "ready" | "failed" | "stopped";

export interface SecureBridge {
  /** The wss URL the panel connects to (token embedded). Empty while no
   *  verified tunnel exists; changes when a dead quick tunnel is replaced. */
  readonly wssUrl: string;
  /** Re-advertise to the (possibly retargeted) pod. Safe to call repeatedly.
   *  Resolves false without contacting the pod while the bridge is not ready. */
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

/** Mask the token when logging a wss URL. */
function maskToken(url: string): string {
  return url.replace(/token=[^&]+/, "token=…");
}

/** Per-attempt ceiling for the advertise POST. Deliberately well under the retry
 *  budget: three attempts plus backoff must still finish in a bounded time, and a
 *  pod route that has not answered in ten seconds is not about to. */
const ADVERTISE_TIMEOUT_MS = 10_000;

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
    const key = pairingKeyFor(comfyuiUrl);
    if (key) {
      body.sig = signBridgeUrl(key, wssUrl);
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
      if (res.ok) return true;
      logger.warn(`[secure-bridge] advertise got HTTP ${res.status} from the pod panel`);
    } catch (err) {
      logger.warn(
        `[secure-bridge] advertise attempt ${attempt + 1}/3 failed: ${(err as Error).message}`,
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
  /** Called each time a bridge URL becomes usable: once at start-up, and again
   *  with the new URL when a dead quick tunnel has been replaced. Never called
   *  for a tunnel that failed its reachability check. */
  onReady?: (wssUrl: string) => void;
  /** Quick-tunnel reachability tuning and test seams (cloudflared backend only). */
  tunnelWatch?: QuickTunnelWatchOptions;
}

export interface QuickTunnelWatchOptions {
  /** Starts cloudflared. Defaults to startQuickTunnel. */
  startTunnel?: (port: number, host: string) => Promise<QuickTunnel>;
  /** DNS / HTTP / sleep used by the reachability probe. */
  probe?: Partial<TunnelProbeDeps>;
  /** How long a new tunnel gets to become reachable before it is replaced. */
  reachableWindowMs?: number;
  /** Tunnels tried in a row before giving up (the first one included). */
  maxTunnelAttempts?: number;
  /** How often a ready tunnel is re-checked. */
  healthIntervalMs?: number;
  /** How long a failed re-check is retried before the tunnel is called dead. */
  healthConfirmWindowMs?: number;
  /** Pause after cloudflared fails to start, before the next attempt. */
  startRetryDelayMs?: number;
}

/** cloudflared says a new quick tunnel "may take some time to be reachable";
 *  in practice that is a second or two, so half a minute is a generous window
 *  that still keeps the worst case (three dead tunnels) near a minute and a half. */
export const QUICK_TUNNEL_WATCH_DEFAULTS = {
  reachableWindowMs: 30_000,
  maxTunnelAttempts: 3,
  healthIntervalMs: 30_000,
  healthConfirmWindowMs: 15_000,
  // Cloudflare rate-limits quick-tunnel creation (HTTP 429); asking again at
  // once only digs the hole deeper.
  startRetryDelayMs: 10_000,
} as const;

/**
 * The one message a user gets when no quick tunnel could be made reachable.
 * Hostname only: the bridge token and the full URL never appear in it.
 */
export function quickTunnelUnreachableMessage(o: {
  host: string;
  /** Tunnels cloudflared actually created and that then failed the check. */
  tunnelsTried: number;
  /** true when a tunnel that had been working died and could not be replaced. */
  replacing: boolean;
  /** Set when the last attempt failed to start cloudflared at all. */
  startError?: string;
}): string {
  const tried = `${o.tunnelsTried} tunnel${o.tunnelsTried === 1 ? "" : "s"} tried${o.host ? `, last: ${o.host}` : ""}`;
  let what: string;
  if (!o.replacing) {
    what = `the cloudflared quick tunnel was created, but Cloudflare never published its hostname (${tried})`;
  } else if (o.tunnelsTried > 0) {
    what = `the cloudflared quick tunnel stopped being reachable, and Cloudflare never published the hostname of a replacement (${tried})`;
  } else {
    what = `the cloudflared quick tunnel stopped being reachable, and no replacement could be started`;
  }
  const startNote = o.startError ? ` The last attempt could not start cloudflared: ${o.startError}.` : "";
  return (
    `[secure-bridge] ${what}.${startNote} This is on Cloudflare's side (quick tunnels come with no uptime guarantee), ` +
    `not a problem with your pod or your network. The pod's panel cannot connect through this tunnel, so its ` +
    `URL is not being advertised. Two ways forward: (1) restart with --insecure-bridge ` +
    `(or COMFYUI_MCP_INSECURE_BRIDGE=1) if your browser runs on the same machine as comfyui-mcp, or reaches ` +
    `it over a port-forward; (2) use a self-hosted relay: COMFYUI_MCP_TUNNEL_BACKEND=relay with ` +
    `COMFYUI_MCP_RELAY_URL (docs: self-hosted-relay). Restarting later may also work once Cloudflare recovers.`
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

async function setupRelayBridge(opts: SetupSecureBridgeOpts): Promise<SecureBridge> {
  const { comfyuiUrl, token, bridge } = opts;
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
  const sessionId = randomBytes(8).toString("hex");
  const client = new RelayClient({
    relayUrl,
    sessionId,
    token,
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
  } catch (err) {
    // A failed setup must not leave a reconnecting client behind — the 5s
    // retry would pile one on every attempt during a relay outage (codex).
    client.stop();
    throw err;
  }

  const wssUrl = `${relayUrl.replace(/\/+$/, "")}/s/${sessionId}?token=${token}`;
  logger.info(`[secure-bridge] bridge exposed via relay at ${maskToken(wssUrl)}`);

  const advertise = async (target: string): Promise<boolean> => {
    const ok = await advertiseBridge(target, wssUrl, opts.shouldAdvertise, opts.localUrl);
    if (ok) {
      logger.info(`[secure-bridge] advertised the secure bridge URL to the pod panel`);
    } else {
      logger.warn(
        `[secure-bridge] could not reach the pod panel to advertise the bridge URL — ` +
          `open the pod's ComfyUI and it will retry on Connect`,
      );
    }
    return ok;
  };

  opts.onReady?.(wssUrl);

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
 * Open a cloudflared quick tunnel to the loopback bridge, and advertise its wss
 * URL to the pod once the tunnel is shown to be reachable.
 *
 * Throws only if cloudflared cannot be started at all (caller decides whether to
 * fall back to the plain ws bridge or fail). Everything after that runs in the
 * background, so a slow or dead tunnel never delays start-up:
 *
 *   - the new tunnel is probed until it answers (see tunnel-reachability.ts);
 *   - one that never becomes reachable is torn down and a fresh one requested,
 *     a bounded number of times;
 *   - if none does, ONE message says so and nothing is advertised;
 *   - a ready tunnel is re-checked on a slow timer, and one that dies is
 *     reported once and replaced the same way.
 *
 * It never switches to the plain ws bridge by itself: that stays the user's call.
 */
async function setupCloudflaredBridge(opts: SetupSecureBridgeOpts): Promise<SecureBridge> {
  const { bridgePort, token } = opts;
  const watch = { ...QUICK_TUNNEL_WATCH_DEFAULTS, ...opts.tunnelWatch };
  const startTunnel = opts.tunnelWatch?.startTunnel ?? startQuickTunnel;
  const probeDeps = opts.tunnelWatch?.probe;

  // 127.0.0.1 (not localhost) — the bridge is IPv4 loopback-bound.
  const first: QuickTunnel = await startTunnel(bridgePort, "127.0.0.1");

  let state: SecureBridgeStatus = "verifying";
  /** Whichever cloudflared is running right now, verified or not. */
  let live: QuickTunnel | null = first;
  /** The verified tunnel's URL; empty whenever there is nothing to advertise. */
  let readyUrl = "";
  let lastTarget = opts.comfyuiUrl;
  let healthTimer: ReturnType<typeof setInterval> | null = null;
  let checking = false;

  const stopLive = (): void => {
    const t = live;
    live = null;
    try {
      t?.stop();
    } catch {
      // already gone
    }
  };
  // Safety net: kill the tunnel on any process exit (e.g. the orchestrator's
  // uncaughtException → process.exit(1) path, which bypasses the graceful
  // shutdown that also calls stop()). Idempotent. Does not fire on SIGKILL.
  process.once("exit", stopLive);

  const hostOf = (t: QuickTunnel): string => {
    try {
      return new URL(t.url).hostname;
    } catch {
      return "";
    }
  };

  const advertise = async (target: string): Promise<boolean> => {
    lastTarget = target;
    // Not ready means there is no URL worth sending. Silent on purpose: the
    // orchestrator calls this every few seconds, and the state change that got
    // us here was already logged once.
    if (state !== "ready" || !readyUrl) return false;
    const ok = await advertiseBridge(target, readyUrl, opts.shouldAdvertise, opts.localUrl);
    if (ok) {
      logger.info(`[secure-bridge] advertised the secure bridge URL to the pod panel`);
    } else {
      logger.warn(
        `[secure-bridge] could not reach the pod panel to advertise the bridge URL — ` +
          `open the pod's ComfyUI and it will retry on Connect`,
      );
    }
    return ok;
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
   * Verify `initial` (or a freshly started tunnel), replacing it up to the
   * attempt limit. Ends in "ready" or "failed"; never throws.
   */
  const establish = async (initial: QuickTunnel | null, replacing: boolean): Promise<void> => {
    let lastHost = "";
    let startError: string | undefined;
    let tunnelsTried = 0;
    for (let attempt = 1; attempt <= watch.maxTunnelAttempts; attempt += 1) {
      if (state === "stopped") return;
      let tunnel = attempt === 1 ? initial : null;
      if (!tunnel) {
        try {
          tunnel = await startTunnel(bridgePort, "127.0.0.1");
          startError = undefined;
        } catch (err) {
          startError = err instanceof Error ? err.message : String(err);
          logger.warn(
            `[secure-bridge] could not start a new quick tunnel ` +
              `(attempt ${attempt}/${watch.maxTunnelAttempts}): ${startError}`,
          );
          if (attempt < watch.maxTunnelAttempts) await pause(watch.startRetryDelayMs);
          continue;
        }
        if ((state as SecureBridgeStatus) === "stopped") {
          try {
            tunnel.stop();
          } catch {
            // already gone
          }
          return;
        }
        live = tunnel;
      }
      const host = hostOf(tunnel);
      lastHost = host || lastHost;
      tunnelsTried += 1;
      const result = host
        ? await waitForTunnelReachable(host, {
            windowMs: watch.reachableWindowMs,
            deps: probeDeps,
            isCancelled: () => state === "stopped",
          })
        : { state: "unknown" as const, detail: "the tunnel URL could not be parsed" };
      if ((state as SecureBridgeStatus) === "stopped") return;

      if (result.state !== "unpublished") {
        if (result.state === "unknown") {
          // This machine could not see the tunnel either way (no direct DNS or
          // HTTPS out, a mandatory proxy…). That says nothing about the tunnel,
          // so behave as before this check existed and let the panel try it.
          logger.warn(
            `[secure-bridge] could not confirm from this machine that quick tunnel ${host || "(unknown host)"} ` +
              `is reachable (${result.detail}) — advertising it anyway`,
          );
        }
        readyUrl = toWssUrl(tunnel.url, token);
        state = "ready";
        logger.info(`[secure-bridge] bridge exposed securely at ${maskToken(readyUrl)}`);
        try {
          opts.onReady?.(readyUrl);
        } catch (err) {
          logger.warn(`[secure-bridge] onReady handler failed: ${(err as Error).message}`);
        }
        if (!opts.shouldAdvertise || opts.shouldAdvertise(lastTarget)) void advertise(lastTarget);
        startHealth();
        return;
      }

      stopLive();
      if (attempt < watch.maxTunnelAttempts) {
        logger.warn(
          `[secure-bridge] quick tunnel ${host} was created but did not become reachable within ` +
            `${Math.round(watch.reachableWindowMs / 1000)}s (${result.detail}) — requesting a new tunnel ` +
            `(attempt ${attempt + 1}/${watch.maxTunnelAttempts})`,
        );
      }
    }
    if (state === "stopped") return;
    state = "failed";
    logger.error(
      quickTunnelUnreachableMessage({
        host: lastHost,
        tunnelsTried,
        replacing,
        startError,
      }),
    );
  };

  /** One cheap look at a ready tunnel; replaces it when it is confirmed dead. */
  const healthCheck = async (): Promise<void> => {
    if (state !== "ready" || checking || !live) return;
    checking = true;
    const tunnel = live;
    const host = hostOf(tunnel);
    try {
      let reason = "";
      if (tunnel.getState().status !== "running") {
        reason = "cloudflared exited";
      } else if (host) {
        const once = await probeTunnelOnce(host, probeDeps);
        if (once.state === "unpublished") {
          // One bad look is not a verdict — retry for a short window first.
          const confirm = await waitForTunnelReachable(host, {
            windowMs: watch.healthConfirmWindowMs,
            deps: probeDeps,
            isCancelled: () => state !== "ready",
          });
          if (confirm.state === "unpublished") reason = confirm.detail;
        }
      }
      if (!reason || state !== "ready" || live !== tunnel) return;
      // Said once: `state` leaves "ready" here, so no later heartbeat or health
      // tick can reach this line for the same tunnel.
      logger.warn(
        `[secure-bridge] quick tunnel ${host || "(unknown host)"} is no longer reachable (${reason}) — ` +
          `its URL is no longer advertised; requesting a replacement`,
      );
      state = "verifying";
      readyUrl = "";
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
    logger.warn(`[secure-bridge] tunnel verification failed unexpectedly: ${(err as Error).message}`);
  });

  return {
    get wssUrl() {
      return readyUrl;
    },
    advertise,
    status: () => state,
    stop: () => {
      state = "stopped";
      readyUrl = "";
      stopHealth();
      stopLive();
      process.off("exit", stopLive);
    },
  };
}
