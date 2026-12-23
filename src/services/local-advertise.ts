// Tells a ComfyUI which port on this computer the bridge listens on.
//
// The panel pack keeps that address in memory only, so a ComfyUI restart forgets it.
// The page then guesses ws://127.0.0.1:9199. When this bridge is on another port, the
// guess finds nothing, or finds another bridge and moves that one to this ComfyUI.
//
// ensure() is called when a ComfyUI comes (back) up, not on a timer. It reads what the
// pack holds first and writes only when that is missing or wrong, so a dropped socket
// without a restart costs one GET and logs nothing.
//
// This covers plain ws:// on loopback. The public wss:// address of a remote https
// ComfyUI needs a pairing proof and is handled in secure-bridge.ts.

import { comfyuiFetch } from "../comfyui/fetch.js";
import { logger } from "../utils/logger.js";
import { canonComfyuiTargetUrl } from "./hello-retarget.js";
import { probePanelOrchestratorOutcome } from "./panel-launcher.js";
import { advertiseBridge } from "./secure-bridge.js";

const READ_TIMEOUT_MS = 2_500;
const ATTEMPTS = 3;

export interface LocalAdvertiserOptions {
  /** ws://127.0.0.1:<port> of this bridge. */
  localUrl: string;
  /** The ComfyUI this bridge was started for, if one was named. This bridge's address
   *  wins there. In any other ComfyUI it never replaces another live bridge. */
  homeUrl?: string;
  /** The ComfyUI this bridge drives right now. */
  currentTarget: () => string;
  /** Should this ComfyUI be told the loopback address at all? */
  wanted: (comfyuiUrl: string) => boolean;
  /** Test seams. */
  isLiveBridge?: (port: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export interface LocalAdvertiser {
  /** Never rejects. Calls for the same ComfyUI share one run. */
  ensure(comfyuiUrl: string): Promise<void>;
}

/** The loopback port a pack holds, or null when it holds none we understand. */
function portOf(url: unknown): number | null {
  if (typeof url !== "string") return null;
  try {
    return Number(new URL(url).port) || null;
  } catch {
    return null;
  }
}

/** What the pack holds: a value, null for "nothing", "no-pack" when there is no such
 *  route, or undefined when it could not be read. */
async function readStoredLocalUrl(comfyuiUrl: string): Promise<unknown> {
  try {
    const res = await comfyuiFetch(new URL("/comfyui_mcp_panel/bridge_url", comfyuiUrl).toString(), {
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (res.status === 404) return "no-pack";
    if (!res.ok) return undefined;
    const body = (await res.json()) as { local_url?: unknown } | null;
    return body?.local_url ?? null;
  } catch {
    return undefined;
  }
}

export function createLocalAdvertiser(options: LocalAdvertiserOptions): LocalAdvertiser {
  const isLiveBridge =
    options.isLiveBridge ?? (async (port) => (await probePanelOrchestratorOutcome(port)) !== "no-protocol");
  const sleep =
    options.sleep ??
    ((ms) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref?.();
      }));
  const same = (a: string, b: string): boolean => canonComfyuiTargetUrl(a) === canonComfyuiTargetUrl(b);
  // The target can move while a run waits. The ComfyUI left behind must not be told.
  const current = (url: string): boolean => same(url, options.currentTarget()) && options.wanted(url);
  const running = new Map<string, { again: boolean; done: Promise<void> }>();

  const run = async (url: string): Promise<void> => {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
      if (!current(url)) return;
      const stored = await readStoredLocalUrl(url);
      if (stored === "no-pack") return;
      if (stored !== undefined) {
        const home = options.homeUrl !== undefined && same(url, options.homeUrl);
        const port = portOf(stored);
        if (port !== null && port === portOf(options.localUrl)) return;
        if (port !== null && !home && (await isLiveBridge(port))) {
          logger.debug(`[local-advertise] ${url} already has a live bridge on port ${port}; leaving it`);
          return;
        }
        if (!current(url)) return;
        if (await advertiseBridge(url, options.localUrl, current, options.localUrl)) {
          logger.info(`[panel-orchestrator] told the panel at ${url} that this bridge is on ${options.localUrl}`);
        }
        return;
      }
      if (attempt < ATTEMPTS) await sleep(1_000 * attempt);
    }
  };

  return {
    ensure(comfyuiUrl) {
      if (!current(comfyuiUrl)) return Promise.resolve();
      const key = canonComfyuiTargetUrl(comfyuiUrl);
      const active = running.get(key);
      if (active) {
        // The ComfyUI may have restarted after the active run read it: look once more.
        active.again = true;
        return active.done;
      }
      const entry = { again: false, done: Promise.resolve() };
      running.set(key, entry);
      entry.done = (async () => {
        try {
          do {
            entry.again = false;
            await run(comfyuiUrl);
          } while (entry.again);
        } catch (err) {
          logger.debug(`[local-advertise] ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          running.delete(key);
        }
      })();
      return entry.done;
    },
  };
}
