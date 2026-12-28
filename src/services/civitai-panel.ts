import { setTimeout as delay } from "node:timers/promises";
import { comfyuiTargetsSoFar, isLoopbackHost } from "../config.js";
import { logger } from "../utils/logger.js";
import {
  CIVITAI_HEADERS,
  civitaiPanel,
  CivitaiRefusal,
  discard,
  readBounded,
  type CivitaiPanelSession,
  type CivitaiRequestCode,
} from "./civitai-panel-session.js";
import type { CivitaiVersionFileDeps } from "./civitai-version-file.js";
import { civitaiDisabled } from "./model-resolver.js";
import type { PanelAsker } from "./ui-bridge.js";
import { mayBeSameComfyUI } from "./workflow-recover-save.js";

/**
 * Answers `civitai_request`: the CivitAI tab's sign-in and its private calls.
 *
 * The panel names an operation and never an address. A failure crosses as a code; the
 * panel owns the sentences.
 *
 * The sign-in is only for the page of a ComfyUI that this process works with. Other pages
 * can open a connection too, and get CivitAI's public leaderboard and nothing else.
 */

const API = "https://civitai.red/api/trpc/";
const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Shorter than the panel's 15 s, so no write starts after the panel has given up. */
const API_DEADLINE_MS = 14_000;
const RETRY_MS = 350;

const SEARCH = "semanticImageSearch.search";
const GENERATION = "image.getGenerationData";
const INFINITE = "image.getInfinite";
const REACTION = "reaction.toggle";
/** Every call the CivitAI tab makes here, and what it does with the sign-in. */
const CALLS = new Map<unknown, "read" | "public" | "write">([
  [SEARCH, "read"],
  [GENERATION, "read"],
  ["collection.getAllUser", "read"],
  [INFINITE, "read"],
  ["leaderboard.getLeaderboard", "public"],
  [REACTION, "write"],
  ["collection.saveItem", "write"],
  ["collection.upsert", "write"],
]);
const OPS = new Set<unknown>(["status", "signin_start", "signin_complete", "signin_cancel", "signout", "api"]);
const RETRYABLE = new Set<CivitaiRequestCode>(["unreachable", "wrong_address", "no_callback", "replaced"]);

export type CivitaiRequestFrame = Record<string, unknown>;

export interface CivitaiRequestDeps {
  session?: CivitaiPanelSession;
  deadlineMs?: number;
  maxBodyBytes?: number;
  originWaitMs?: number;
}

/** A new tab names its ComfyUI and asks for the sign-in in the same moment. This process
 *  first looks whether that ComfyUI answers, and only then works with it. */
const ORIGIN_WAIT_MS = 3_000;

const comfyuis = new Set<string>();
/** Whether a ComfyUI answers there. A page can point this process at its own address, and
 *  an address where nothing or something else answers must not count as a ComfyUI. */
async function isComfyUI(target: string): Promise<boolean> {
  if (comfyuis.has(target)) return true;
  try {
    const res = await fetch(`${target}/system_stats`, { redirect: "error", signal: AbortSignal.timeout(2_000) });
    const stats = JSON.parse((await readBounded(res, 256 * 1024))?.toString("utf8") ?? "null");
    if (!res.ok || !stats?.system || !Array.isArray(stats.devices)) return false;
  } catch {
    return false;
  }
  comfyuis.add(target);
  return true;
}

/** Whether the page at `origin`, as its browser stated it, is one of our ComfyUI's own. The
 *  first target is the user's own setting. Pages from other computers had to bring a token. */
export async function isOwnPage(origin: string | undefined, waitMs = ORIGIN_WAIT_MS): Promise<boolean> {
  const until = Date.now() + waitMs;
  while (origin) {
    const [first, ...later] = comfyuiTargetsSoFar();
    if (mayBeSameComfyUI(origin, first)) return true;
    const target = later.find((other) => mayBeSameComfyUI(origin, other));
    if (target && (!isLoopbackHost(new URL(origin).hostname) || (await isComfyUI(target)))) return true;
    if (Date.now() >= until) return false;
    await delay(target ? 500 : 50);
  }
  return false;
}

/** CivitAI's own "missing scope" answer, not just any 403. */
function scopeDenied(text: string): boolean {
  if (text.length > 65_536) return false;
  try {
    const error = JSON.parse(text).error;
    const { code, data, message } = error.json ?? error;
    return code === -32003 && data?.code === "FORBIDDEN" &&
      message.trim().replace(/\.+$/, "") === "Your API key does not have the required scope for this action";
  } catch {
    return false; // some other answer, which goes to the panel as it is
  }
}

async function callApi(
  session: CivitaiPanelSession,
  call: string,
  input: unknown,
  deps: CivitaiRequestDeps,
): Promise<{ status: number; body: string }> {
  const kind = CALLS.get(call);
  const write = kind === "write";
  const signal = AbortSignal.timeout(deps.deadlineMs ?? API_DEADLINE_MS);
  let access: string | undefined;
  if (kind !== "public") {
    try {
      access = (await session.access(call === REACTION ? true : undefined))?.access;
    } catch (err) {
      // Both also work signed out. `status` tells the panel about the sign-in.
      if (call !== SEARCH && call !== INFINITE) throw err;
    }
  }
  if (write && !access) throw new CivitaiRefusal("not_signed_in");
  if (signal.aborted) throw new CivitaiRefusal("unreachable"); // nothing was sent yet

  const json = JSON.stringify(input);
  const url = API + call + (write ? "" : `?input=${encodeURIComponent(json)}`);
  let last = false;
  for (let tries = 0; ; tries += 1) {
    // A write is sent once. Repeating one could undo a Like or make a second folder.
    const again = !write && !last && tries < 2;
    let status: number;
    let body: Buffer | undefined;
    try {
      const res = await session.fetch(url, {
        method: write ? "POST" : "GET",
        headers: {
          ...CIVITAI_HEADERS,
          Accept: "application/json",
          ...(write ? { "Content-Type": "application/json" } : {}),
          ...(access ? { Authorization: `Bearer ${access}` } : {}),
        },
        ...(write ? { body: json } : {}),
        signal,
      });
      status = res.status;
      if (status >= 300 && status < 400) {
        await discard(res);
        throw new CivitaiRefusal("redirected");
      }
      if ((status === 429 || status === 503) && again) {
        await discard(res);
        await delay(RETRY_MS * 2 ** tries);
        continue;
      }
      body = await readBounded(res, deps.maxBodyBytes ?? MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof CivitaiRefusal) throw err;
      if (write) throw new CivitaiRefusal("not_confirmed");
      if (!again || signal.aborted) throw new CivitaiRefusal("unreachable");
      await delay(RETRY_MS * 2 ** tries);
      continue;
    }
    if (!body) throw new CivitaiRefusal("too_large");
    const text = body.toString("utf8");

    if (status === 401 && access && write) session.refusedWrite(access);
    if (status === 401 && access && call === GENERATION && !last) {
      const renewed = await session.successor(access);
      if (renewed) {
        access = renewed;
        last = true;
        continue;
      }
    }
    if (status === 403 && access && call === SEARCH && scopeDenied(text)) {
      access = undefined;
      last = true;
      continue;
    }
    return { status, body: text };
  }
}

/** What a workflow file may be asked for with. Another page gets what anybody can download. */
export async function fileCredentials(origin: string | undefined, waitMs?: number): Promise<CivitaiVersionFileDeps> {
  return (await isOwnPage(origin, waitMs)) ? {} : { signIn: async () => undefined, token: "" };
}

async function answer(
  frame: CivitaiRequestFrame,
  origin: string | undefined,
  deps: CivitaiRequestDeps,
): Promise<Record<string, unknown>> {
  const session = deps.session ?? civitaiPanel;
  const { op, attempt } = frame;
  const refuse = (): never => { throw new CivitaiRefusal("bad_request"); };
  if (!OPS.has(op)) refuse();
  if (!(op === "api" && CALLS.get(frame.call) === "public") && !(await isOwnPage(origin, deps.originWaitMs))) {
    throw new CivitaiRefusal("other_comfyui");
  }

  if (op === "signout") {
    await session.signOut(!civitaiDisabled());
    return {};
  }
  if (op === "signin_cancel") {
    if (typeof attempt !== "string") return refuse();
    session.cancel(attempt);
    return {};
  }
  if (civitaiDisabled()) throw new CivitaiRefusal("disabled");

  if (op === "status") {
    if (attempt === undefined) return session.status();
    if (typeof attempt !== "string") return refuse();
    // Asked first: a sign-in that finishes in between then shows as signed in.
    const pending = session.isPending(attempt);
    return { ...(await session.status()), pending };
  }
  if (op === "signin_start") {
    if (typeof frame.stay_signed_in !== "boolean") return refuse();
    return session.start(frame.stay_signed_in);
  }
  if (op === "signin_complete") {
    if (typeof attempt !== "string" || typeof frame.address !== "string") return refuse();
    await session.complete(attempt, frame.address);
    return {};
  }
  const { call, input } = frame;
  if (typeof call !== "string" || !CALLS.has(call) || !input || typeof input !== "object" || Array.isArray(input)) {
    return refuse();
  }
  return callApi(session, call, input, deps);
}

/** The bridge's side of one request: receipt at once, then exactly one result, both only to
 *  the page that asked. Never throws. */
export async function handleCivitaiRequestFrame(
  asker: PanelAsker,
  tabId: string,
  frame: CivitaiRequestFrame,
  deps: CivitaiRequestDeps = {},
): Promise<void> {
  const { cid, op, call } = frame;
  if (typeof cid !== "string" || !cid) return;
  asker.push({ type: "civitai_request_ack", cid });
  const reply = { type: "civitai_request_result", cid };
  let outcome: string;
  try {
    const result = await answer(frame, asker.origin, deps);
    asker.push({ ...reply, ok: true, ...result });
    outcome = String(result.status ?? "ok");
  } catch (err) {
    const code = err instanceof CivitaiRefusal ? err.code : "unreachable";
    asker.push({ ...reply, ok: false, code, retryable: RETRYABLE.has(code) });
    outcome = code;
  }
  // The panel asks for the status every 2 s during a sign-in.
  if (op === "status" && outcome === "ok") return;
  const name = !OPS.has(op) ? "unknown" : op === "api" && CALLS.has(call) ? `api ${String(call)}` : String(op);
  logger.info(`[panel-orchestrator] civitai_request ${name} → ${outcome} (tab ${tabId.slice(0, 8)})`);
}
