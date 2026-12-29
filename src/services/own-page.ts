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

/** When a ComfyUI last answered at an address. Something else can run there later. */
const comfyuis = new Map<string, number>();
const SEEN_MS = 10_000;

/** Whether a ComfyUI answers there. A page can point this process at its own address, and
 *  an address where nothing or something else answers must not count as a ComfyUI. */
async function isComfyUI(target: string): Promise<boolean> {
  const seen = comfyuis.get(target);
  if (seen !== undefined && Date.now() - seen < SEEN_MS) return true;
  const signal = AbortSignal.timeout(2_000);
  try {
    const res = await comfyuiFetch(`${target}/system_stats`, { redirect: "error", signal });
    const stats = JSON.parse(await res.text());
    if (!res.ok || !stats?.system || !Array.isArray(stats.devices)) throw new Error("not a ComfyUI");
  } catch {
    // A ComfyUI that is loading a model can take long to answer. It is still there.
    if (seen !== undefined && signal.aborted) return true;
    comfyuis.delete(target);
    return false;
  }
  comfyuis.set(target, Date.now());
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

/** A page of a ComfyUI that this process works or worked with. */
export interface OwnPage {
  origin: string;
  /** Of the first target. Any later one can have come from a page's own hello. */
  first: boolean;
}

/** What the page at `origin` is here, or undefined when it belongs to no target. */
export async function ownPage(origin: string | undefined, waitMs = ORIGIN_WAIT_MS): Promise<OwnPage | undefined> {
  const until = Date.now() + waitMs;
  while (origin) {
    const targets = comfyuiTargetsSoFar();
    const target = targets.find((each) => mayBeSameComfyUI(origin, each));
    if (target && (await isPageOf(origin, target))) return { origin, first: target === targets[0] };
    if (Date.now() >= until) return undefined;
    await delay(target ? 500 : 50);
  }
  return undefined;
}
