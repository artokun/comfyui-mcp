import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { requireOptionalDep } from "../utils/optional-dep.js";
import { logger } from "../utils/logger.js";

type CloudflaredModule = typeof import("cloudflared");

async function loadCloudflared(): Promise<CloudflaredModule> {
  return requireOptionalDep<CloudflaredModule>("cloudflared", {
    feature: "Cloudflare quick tunnels (experimental agent panel)",
    installHint: "npm install cloudflared",
  });
}

// ---------------------------------------------------------------------------
// Cloudflared quick-tunnel helper.
//
// The binary-ensure + `Tunnel.quick(...)` mechanic is adapted (nearly verbatim)
// from the MIT-licensed Ungate project's tunnel-manager:
//   https://github.com/orchidfiles/ungate
//   apps/extension/src/tunnel-manager.ts
//
// This is part of the experimental embedded-agent-panel POC (see
// design/embedded-agent-panel.md). It is NOT wired into the default MCP
// stdio/HTTP startup path — it is only reached behind the
// COMFYUI_MCP_AGENT_POC flag via src/experimental/agent-poc.ts.
// ---------------------------------------------------------------------------

// Where we cache a downloaded cloudflared binary when the bundled `bin` is
// missing (mirrors Ungate's `~/.ungate/bin` location).
const CLOUDFLARED_BIN_DIR = path.join(os.homedir(), ".comfyui-mcp", "bin");

function getCloudflaredBinPath(): string {
  return path.join(
    CLOUDFLARED_BIN_DIR,
    process.platform === "win32" ? "cloudflared.exe" : "cloudflared",
  );
}

// Quick tunnels do not use a config file. Pointing --config at the platform
// null device prevents cloudflared from picking up an ambient config.
function getCloudflaredConfigArg(): string {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

export type TunnelStatus =
  | "stopped"
  | "starting"
  | "installing"
  | "running"
  // Cloudflare no longer has the tunnel. cloudflared is still running (it
  // retries the registration forever), but the hostname will never work again.
  | "gone"
  | "error";

export interface TunnelState {
  status: TunnelStatus;
  url: string | null;
  error: string | null;
}

export interface QuickTunnel {
  /** Public https://<rand>.trycloudflare.com URL. */
  url: string;
  /** Reactive view of the tunnel lifecycle state. */
  getState(): TunnelState;
  /** Tear the tunnel down. Idempotent. */
  stop(): void;
  /**
   * Calls `listener` once, with a one-line reason, if Cloudflare deletes this
   * tunnel while cloudflared is still running (see createTunnelGoneDetector).
   * Registered after the fact, it is still called (on the next microtask).
   * cloudflared is left running: the caller decides whether to stop it and
   * start another tunnel.
   */
  onGone?(listener: (reason: string) => void): void;
}

/**
 * How many registrations in a row Cloudflare must refuse with "Tunnel not found"
 * before the tunnel is called gone. One refusal is already Cloudflare's own
 * answer about its own records; the second is cheap insurance against a single
 * stray reply, and costs one cloudflared retry (seconds, 32 at most).
 */
export const TUNNEL_GONE_AFTER_REJECTIONS = 2;

// cloudflared, when the edge refuses to register a connection for a tunnel it
// has no record of:
//   ERR Register tunnel error from server side error="Unauthorized: Tunnel not found" connIndex=0 …
const TUNNEL_NOT_FOUND_LINE = /\berror=.*\bTunnel not found\b/i;
// cloudflared, each time a connection to the edge is (re-)established:
//   INF Registered tunnel connection connIndex=0 connection=… location=… protocol=quic
const TUNNEL_REGISTERED_LINE = /\bRegistered tunnel connection\b/;

/**
 * Reads cloudflared's log lines and answers true, once, on the line that shows
 * Cloudflare has deleted the tunnel.
 *
 * Cloudflare deletes a quick tunnel that has had no connection for a while (a
 * network drop, a sleeping laptop). cloudflared does not exit when that
 * happens: once the network is back it retries the registration every few
 * seconds, for ever, and each attempt is refused with "Unauthorized: Tunnel not
 * found". Seen in the field: more than 95 refusals over 25 minutes, with the
 * dead hostname advertised the whole time.
 *
 * Only that refusal counts. A dropped network shows up as dial errors
 * ("network is unreachable", "no recent network activity") followed by
 * "Retrying connection", and cloudflared recovers from those by itself with a
 * "Registered tunnel connection" line; none of them says anything about
 * whether the tunnel still exists, so none of them moves the count, and a
 * successful registration resets it.
 */
export function createTunnelGoneDetector(
  threshold: number = TUNNEL_GONE_AFTER_REJECTIONS,
): (line: string) => boolean {
  let rejections = 0;
  let fired = false;
  return (line: string): boolean => {
    if (fired) return false;
    if (TUNNEL_REGISTERED_LINE.test(line)) {
      rejections = 0;
      return false;
    }
    if (!TUNNEL_NOT_FOUND_LINE.test(line)) return false;
    rejections += 1;
    if (rejections < threshold) return false;
    fired = true;
    return true;
  };
}

/** What a gone tunnel reports as its reason (TunnelState.error, onGone). */
export const TUNNEL_GONE_REASON =
  'Cloudflare no longer has this tunnel (cloudflared reports "Tunnel not found")';

/**
 * Ensure a cloudflared binary is available for the `cloudflared` package to
 * spawn. If the bundled `bin` exists we use it as-is; otherwise we reuse a
 * previously-downloaded binary in CLOUDFLARED_BIN_DIR, or download one.
 *
 * Ported from Ungate's `ensureBinary` (simplified — no legacy-path rename).
 */
async function ensureBinary(): Promise<void> {
  const { bin, install, use } = await loadCloudflared();
  if (fs.existsSync(bin)) {
    return;
  }

  const userBinPath = getCloudflaredBinPath();
  if (fs.existsSync(userBinPath)) {
    use(userBinPath);
    return;
  }

  logger.info("[tunnel] Downloading cloudflared binary...");
  fs.mkdirSync(CLOUDFLARED_BIN_DIR, { recursive: true });
  const installedPath = await install(userBinPath);
  use(installedPath);
  logger.info("[tunnel] cloudflared installed successfully");
}

/**
 * Start a Cloudflare quick tunnel that exposes the local `<host>:<port>` on a
 * public HTTPS URL. Resolves once the `url` event fires; rejects if the
 * cloudflared process errors or exits before becoming ready.
 *
 * @param port Local port to expose (e.g. the POC chat server's port).
 * @param host Local host to point cloudflared at (default "localhost"). Pass
 *   "127.0.0.1" to avoid a localhost→::1 resolution when the origin is bound
 *   IPv4-only (the loopback UI bridge is).
 */
export async function startQuickTunnel(
  port: number,
  host = "localhost",
): Promise<QuickTunnel> {
  const state: TunnelState = { status: "starting", url: null, error: null };

  await ensureBinary();
  const { Tunnel } = await loadCloudflared();

  // A wildcard is a bind address, not a useful origin for cloudflared. In
  // particular, `localhost` can resolve to IPv6 while a 0.0.0.0 server is
  // listening only on IPv4, so always route wildcard binds through IPv4
  // loopback.
  const originHost =
    host === "0.0.0.0" || host === "::"
      ? "127.0.0.1"
      : host.includes(":") && !host.startsWith("[")
        ? `[${host}]`
        : host;
  const t = Tunnel.quick(`http://${originHost}:${port}`, {
    "--config": getCloudflaredConfigArg(),
    "--edge-ip-version": "4",
  });

  return await new Promise<QuickTunnel>((resolve, reject) => {
    let settled = false;
    const isGoneLine = createTunnelGoneDetector();
    const goneListeners = new Set<(reason: string) => void>();

    // Detach all listeners so nothing leaks once we've settled the promise
    // (especially on the pre-ready failure paths, where the caller never gets
    // a handle to call stop()).
    const teardownListeners = (): void => {
      t.off("url", onUrl);
      t.off("stderr", onStderr);
      t.off("error", onError);
      t.off("exit", onExit);
      goneListeners.clear();
    };

    const notifyGone = (listener: (reason: string) => void): void => {
      try {
        listener(TUNNEL_GONE_REASON);
      } catch (err) {
        logger.warn(`[tunnel] tunnel-gone handler failed: ${(err as Error).message}`);
      }
    };

    const markGone = (): void => {
      state.status = "gone";
      state.url = null;
      state.error = TUNNEL_GONE_REASON;
      if (goneListeners.size === 0) {
        // Nobody is watching this tunnel: at least say what the refusals mean.
        logger.warn(
          `[tunnel] Cloudflare has deleted this quick tunnel; its URL will not work again. ` +
            `cloudflared keeps retrying, but only a new tunnel will help.`,
        );
        return;
      }
      const listeners = [...goneListeners];
      goneListeners.clear();
      for (const listener of listeners) notifyGone(listener);
    };

    const onGone = (listener: (reason: string) => void): void => {
      if (state.status === "gone") {
        queueMicrotask(() => notifyGone(listener));
        return;
      }
      if (state.status === "running") goneListeners.add(listener);
    };

    const stop = (): void => {
      try {
        t.stop();
      } catch {
        // Process already gone — fine.
      }
      teardownListeners();
      state.status = "stopped";
      state.url = null;
      state.error = null;
    };

    function onUrl(url: string): void {
      logger.info(`[tunnel] URL: ${url}`);
      state.status = "running";
      state.url = url;
      state.error = null;

      if (!settled) {
        settled = true;
        resolve({
          url,
          getState: () => ({ ...state }),
          stop,
          onGone,
        });
      }
    }

    function onStderr(data: string): void {
      for (const line of data.split("\n")) {
        if (!line.trim()) continue;
        logger.info(`[tunnel] ${line}`);
        // Only a tunnel that is up can be found gone (and the detector answers
        // true once, so it must not be spent on a tunnel that is not).
        if (state.status === "running" && isGoneLine(line)) markGone();
      }
    }

    function onError(err: Error): void {
      const message = err.message;
      logger.error(`[tunnel] error: ${message}`);
      state.status = "error";
      state.url = null;
      state.error = message;

      if (!settled) {
        settled = true;
        // Pre-ready failure: stop the process and detach listeners so a
        // cloudflared that errors without exiting can't leak.
        try {
          t.stop();
        } catch {
          // Already gone — fine.
        }
        teardownListeners();
        reject(err);
      }
    }

    function onExit(code: number | null, signal: NodeJS.Signals | null): void {
      logger.warn(`[tunnel] exited code=${code} signal=${signal}`);

      // An exit before the `url` event means the tunnel never came up.
      if (!settled) {
        settled = true;
        state.status = "error";
        state.url = null;
        state.error = `cloudflared exited before tunnel was ready (code=${code})`;
        teardownListeners();
        reject(new Error(state.error));
      } else if (state.status !== "stopped") {
        state.status = "stopped";
        state.url = null;
      }
    }

    t.on("url", onUrl);
    t.on("stderr", onStderr);
    t.on("error", onError);
    t.on("exit", onExit);
  });
}
