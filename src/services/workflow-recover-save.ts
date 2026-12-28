import { createHash } from "node:crypto";
import { comfyApiFetch } from "../comfyui/client.js";
import { getComfyUIBaseUrl, isLoopbackHost } from "../config.js";
import { logger } from "../utils/logger.js";
import { sameOrigin } from "../utils/origin.js";
import type { UiBridge } from "./ui-bridge.js";

/**
 * Save an open workflow for a panel tab whose own save got no answer (panel#2302).
 *
 * A browser can lose every POST to ComfyUI's `/userdata/{file}` while reads still work
 * and this process reaches the same ComfyUI. The panel then sends the exact graph it
 * tried to save and the hash of the file it had read before. This writes it through
 * ComfyUI's own save route, the one the browser would have used.
 *
 * ComfyUI's route has no "only if unchanged" option, so the check is a read directly
 * before the write. A program that changes, renames or deletes the file between that
 * read and ComfyUI's replace is not noticed: its change is lost, or the file comes
 * back. Two saves through this process can't overlap.
 */

const MAX_GRAPH_BYTES = 16 * 1024 * 1024;
/** Shorter than the panel's wait, so the panel hears why instead of timing out. */
const DEADLINE_MS = 5_000;

export type RecoverSaveCode =
  | "bad_request"
  | "too_large"
  | "other_comfyui"
  | "not_found"
  | "changed"
  | "refused"
  | "unreachable"
  | "not_confirmed";

export type RecoverSaveReply = {
  type: "workflow_recover_save_result";
  cid?: string;
  ok: boolean;
  code?: RecoverSaveCode;
  status?: number;
};

export interface RecoverSaveFrame {
  cid?: unknown;
  path?: unknown;
  baseline_sha256?: unknown;
  graph_json?: unknown;
  comfy_user?: unknown;
}

export interface RecoverSaveDeps {
  /** The ComfyUI the tab's page came from, as the browser stated it. */
  tabOrigin: string | undefined;
  deadlineMs?: number;
}

class Refusal extends Error {
  constructor(readonly code: RecoverSaveCode, readonly status?: number) {
    super(code);
  }
}

/** Receipt, sent before any work: an older comfyui-mcp ignores the request silently. */
export function recoverSaveAck(frame: { cid?: unknown }): { type: string; cid?: string } {
  return {
    type: "workflow_recover_save_ack",
    ...(typeof frame.cid === "string" ? { cid: frame.cid } : {}),
  };
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/**
 * Whether the ComfyUI this process talks to can be the tab's own. A page opened through
 * a tunnel, a proxy or a network name has another address than the loopback one used
 * here, so only that difference is allowed. The file's hash is checked in every case.
 */
export function mayBeSameComfyUI(tabOrigin: string | undefined, target: string): boolean {
  if (!tabOrigin) return false;
  if (sameOrigin(tabOrigin, target)) return true;
  const tabHost = hostOf(tabOrigin);
  return tabHost !== undefined && !isLoopbackHost(tabHost) && isLoopbackHost(hostOf(target));
}

function isWorkflowPath(path: unknown): path is string {
  if (typeof path !== "string" || path.length > 2048 || !path.endsWith(".json")) return false;
  // oxlint-disable-next-line no-control-regex -- control characters are what this refuses
  if (/[\\:%\u0000-\u001f]/.test(path)) return false;
  const parts = path.split("/");
  return parts.length >= 2 && parts[0] === "workflows" && parts.every((part) => part && !/[ .]$/.test(part));
}

/** The workflow's own id, or undefined without one. Throws for anything but a workflow. */
function workflowId(text: string): unknown {
  const graph = JSON.parse(text);
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.links)) throw new Error("not a workflow");
  return graph.extra?.comfyui_mcp?.workflow_uuid;
}

async function save(frame: RecoverSaveFrame, deps: RecoverSaveDeps, signal: AbortSignal): Promise<void> {
  const { path, baseline_sha256: baseline, graph_json: text, comfy_user: user } = frame;
  if (!isWorkflowPath(path) || typeof text !== "string" ||
      typeof baseline !== "string" || !/^[0-9a-f]{64}$/.test(baseline) ||
      (user !== undefined && (typeof user !== "string" || !/^[\x20-\x7e]{1,256}$/.test(user)))) {
    throw new Refusal("bad_request");
  }
  const wanted = Buffer.from(text, "utf8");
  if (wanted.byteLength > MAX_GRAPH_BYTES) throw new Refusal("too_large");
  let newId: unknown;
  try {
    newId = workflowId(text);
  } catch {
    throw new Refusal("bad_request");
  }

  const target = getComfyUIBaseUrl();
  if (!mayBeSameComfyUI(deps.tabOrigin, target)) throw new Refusal("other_comfyui");

  const route = `/api/userdata/${encodeURIComponent(path)}`;
  const headers = user ? { "Comfy-User": user } : undefined;
  const read = async (): Promise<Buffer> => {
    const res = await comfyApiFetch(route, { headers, signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Refusal(res.status === 404 ? "not_found" : "refused", res.status);
    }
    return Buffer.from(await res.arrayBuffer());
  };

  const current = await read();
  if (current.equals(wanted)) return;
  let oldId: unknown;
  try {
    oldId = workflowId(current.toString("utf8"));
  } catch {
    throw new Refusal("refused"); // a sign-in page, for example
  }
  if (createHash("sha256").update(current).digest("hex") !== baseline || (oldId && oldId !== newId)) {
    throw new Refusal("changed");
  }
  // The user may have connected to another ComfyUI while the file was read.
  if (getComfyUIBaseUrl() !== target) throw new Refusal("other_comfyui");

  const res = await comfyApiFetch(`${route}?overwrite=true`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: wanted,
    signal,
  });
  await res.body?.cancel().catch(() => undefined);
  if (!res.ok) throw new Refusal("refused", res.status);
  if (!(await read()).equals(wanted)) throw new Refusal("not_confirmed");
}

let last: Promise<unknown> = Promise.resolve();

/** Answer one `workflow_recover_save` request. Never throws. */
export async function answerRecoverSaveFrame(
  frame: RecoverSaveFrame,
  deps: RecoverSaveDeps,
): Promise<RecoverSaveReply> {
  const signal = AbortSignal.timeout(deps.deadlineMs ?? DEADLINE_MS);
  const run = last.then(() => {
    signal.throwIfAborted();
    return save(frame, deps, signal);
  });
  // unknown-ok: this only lets the next save start; the answer below comes from `run` itself.
  last = run.catch(() => undefined);
  const reply = {
    type: "workflow_recover_save_result" as const,
    ...(typeof frame.cid === "string" ? { cid: frame.cid } : {}),
  };
  try {
    await run;
    return { ...reply, ok: true };
  } catch (err) {
    if (err instanceof Refusal) {
      return { ...reply, ok: false, code: err.code, ...(err.status ? { status: err.status } : {}) };
    }
    return { ...reply, ok: false, code: "unreachable" };
  }
}

/** The bridge's side of one request: receipt at once, then the result, to the tab that asked. */
export async function handleRecoverSaveFrame(
  bridge: Pick<UiBridge, "push" | "tabServerOrigin">,
  tabId: string,
  frame: RecoverSaveFrame,
): Promise<void> {
  bridge.push(recoverSaveAck(frame), tabId);
  const reply = await answerRecoverSaveFrame(frame, { tabOrigin: bridge.tabServerOrigin(tabId) });
  bridge.push(reply, tabId);
  logger.info(
    `[panel-orchestrator] workflow_recover_save → ${reply.ok ? "saved" : `not saved (${reply.code})`} (tab ${tabId.slice(0, 8)})`,
  );
}
