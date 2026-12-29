import { setTimeout as delay } from "node:timers/promises";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { comfyuiTargetsSoFar, isLoopbackHost } from "../config.js";
import { sameOrigin } from "../utils/origin.js";

/** Whether a panel request comes from the page of a ComfyUI that this process works with. */

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/** By the addresses alone. A page opened through a tunnel, a proxy or a network name has
 *  another address than the loopback one used here, so only that difference is allowed. */
function mayBeSameComfyUI(origin: string, target: string): boolean {
  if (sameOrigin(origin, target)) return true;
  const host = hostOf(origin);
  return host !== undefined && !isLoopbackHost(host) && isLoopbackHost(hostOf(target));
}

const comfyuis = new Set<string>();
/** Whether a ComfyUI answers there. A page can point this process at its own address, and
 *  an address where nothing or something else answers must not count as a ComfyUI. */
async function isComfyUI(target: string): Promise<boolean> {
  if (comfyuis.has(target)) return true;
  try {
    const res = await comfyuiFetch(`${target}/system_stats`, { redirect: "error", signal: AbortSignal.timeout(2_000) });
    const stats = JSON.parse(await res.text());
    if (!res.ok || !stats?.system || !Array.isArray(stats.devices)) return false;
  } catch {
    return false;
  }
  comfyuis.add(target);
  return true;
}

/** Whether the page at `origin`, as its browser stated it, belongs to the ComfyUI at `target`,
 *  one of this process's targets. The first of them is the user's own setting, and pages from
 *  other computers had to bring a token. Any other one must have answered as a ComfyUI. */
export async function isPageOf(origin: string | undefined, target: string): Promise<boolean> {
  if (!origin || !mayBeSameComfyUI(origin, target)) return false;
  return target === comfyuiTargetsSoFar()[0] || !isLoopbackHost(hostOf(origin)) || (await isComfyUI(target));
}

/** A new tab names its ComfyUI and asks for something in the same moment. This process
 *  first looks whether that ComfyUI answers, and only then works with it. */
const ORIGIN_WAIT_MS = 3_000;

/** Whether the page at `origin` belongs to any ComfyUI this process works or worked with. */
export async function isOwnPage(origin: string | undefined, waitMs = ORIGIN_WAIT_MS): Promise<boolean> {
  const until = Date.now() + waitMs;
  while (origin) {
    const target = comfyuiTargetsSoFar().find((each) => mayBeSameComfyUI(origin, each));
    if (target && (await isPageOf(origin, target))) return true;
    if (Date.now() >= until) return false;
    await delay(target ? 500 : 50);
  }
  return false;
}
