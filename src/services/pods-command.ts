// `comfyui-mcp pods`: how the desktop app keeps the RunPod key and starts and stops
// pods. A stopped pod has no ComfyUI, so no bridge is running that could do it.
//
// One JSON request per line on stdin, one JSON answer per line on stdout, until stdin
// closes. It uses pipes, not a port: starting a pod costs money, and web pages and
// panel tabs can reach a port. Answers carry fixed error codes instead of RunPod's
// text, and never the key.
// The desktop app looks for this file in the installed package (dist/services/
// pods-command.js) to know whether it can manage pods, so moving it needs a change there.
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import {
  clearPanelSecret,
  setPanelSecret,
  slotRevokeState,
  slotSaveConfirmed,
  slotShellProvidedKeys,
} from "./panel-secrets.js";
import { secretKeyPresent } from "../env-file.js";
import {
  comfyuiPort,
  comfyuiPortExposed,
  comfyuiUrl,
  getPod,
  listPods,
  resumePod,
  RunpodAuthError,
  RunpodRefusedError,
  stopPod,
  type RunpodPod,
} from "./runpod-client.js";
import { readPodIdleStop, type PodIdleStop } from "./runpod-idle.js";
import { keepAddressShort } from "../utils/short-address.js";
import { cleanLogText, followPodLog, type PodLogEvent } from "./pod-log.js";

const SLOT = "runpod";

type ErrorCode =
  | "bad_request"
  | "no_key"
  | "key_invalid" // RunPod doesn't know the key
  | "key_forbidden" // a real key without the permission this needs
  | "key_not_saved"
  | "key_not_removed"
  | "key_from_environment" // set outside our store, so it can't be changed here
  | "no_pod"
  | "no_gpu" // the pod's machine has no free card
  | "no_room" // it has no free processor or memory
  | "account_limit"
  | "locked"
  | "refused"
  | "unconfirmed" // RunPod didn't answer, and the pod doesn't show the change
  | "unreachable";

class PodsError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
  }
}

export interface PodListing {
  id: string;
  name: string;
  state: "stopped" | "starting" | "running" | "error" | "gone";
  gpu: string | null;
  /** Dollars an hour while it runs, or null when RunPod doesn't say. */
  price: number | null;
  /** RunPod is still looking for a machine. */
  getting_machine: boolean;
  can_start: boolean;
  can_stop: boolean;
  locked: boolean;
  /** ComfyUI's address, or null when the pod has no port open for it. */
  url: string | null;
  /** The pod's own idle stop in minutes (0: stays on), or null when it has none.
   *  Only read for one running pod at a time. */
  idle_stop_minutes: number | null;
  /** Minutes until then, while the pod counts itself as idle. */
  stops_in_minutes: number | null;
  /** The pod tried to stop itself and couldn't. */
  stop_failed: boolean;
  /** The pod can't see all use now: it stays on ("never"), or stops only "later". */
  stop_unsure: "never" | "later" | null;
  /** With "later": minutes after the last use the pod can see. */
  stop_later_minutes: number | null;
  /** What the pod's volume costs a month while it is stopped, in dollars, or null when
   *  its size isn't known. */
  storage: number | null;
  /** The pod has a volume, which a stop leaves alone. Null when RunPod doesn't say. */
  keeps_files: boolean | null;
  /** How busy the graphics card and its memory are, in percent. Only from `get`. */
  gpu_use: number | null;
  gpu_memory: number | null;
}

/** Dollars per GB a month for a stopped pod's volume disk, from
 *  https://docs.runpod.io/pods/pricing. The API doesn't give it. */
const STOPPED_VOLUME_PRICE = 0.2;

const percent = (values: (number | null | undefined)[]): number | null => {
  const known = values.filter((v): v is number => typeof v === "number");
  return known.length ? Math.round(Math.max(...known)) : null;
};

export function describePod(pod: RunpodPod, idle: PodIdleStop | null = null): PodListing {
  const status = pod.status ?? pod.desiredStatus;
  const state =
    status === "RUNNING"
      ? // Before the container is up, GraphQL already says RUNNING.
        pod.status || pod.runtime ? "running" : "starting"
      : status === "PROVISIONING" || status === "STARTING" || status === "CREATED" || status === "RESTARTING"
        ? "starting"
        : status === "EXITED" || status === "PAUSED"
          ? "stopped"
          : status === "TERMINATED" ? "gone" : "error";
  const up = state === "running" || state === "starting";
  // GraphQL only lists the ports of a running pod, so "none" is unknown before that.
  const portKnown = pod.httpPorts !== undefined || comfyuiPortExposed(pod) || !!pod.runtime;
  return {
    id: pod.id,
    name: pod.name || pod.id,
    state,
    gpu: pod.machine?.gpuDisplayName ?? null,
    price: pod.costPerHr && pod.costPerHr > 0 ? pod.costPerHr : null,
    getting_machine: status === "PROVISIONING",
    can_start: pod.actions ? pod.actions.includes("start") : state === "stopped",
    can_stop: !pod.locked && (pod.actions ? pod.actions.includes("stop") : up),
    locked: pod.locked === true,
    url: !portKnown || comfyuiPort(pod) !== null ? comfyuiUrl(pod) : null,
    idle_stop_minutes: idle?.minutes ?? null,
    stops_in_minutes: idle && idle.secondsLeft !== null ? Math.max(0, idle.secondsLeft / 60) : null,
    stop_failed: idle?.failed === true,
    stop_unsure: idle?.unsure ?? null,
    stop_later_minutes: idle?.laterMinutes ?? null,
    storage: pod.volumeGb ? pod.volumeGb * STOPPED_VOLUME_PRICE : null,
    keeps_files: pod.keepsFiles ?? null,
    gpu_use: percent((pod.runtime?.gpus ?? []).map((g) => g.gpuUtilPercent)),
    gpu_memory: percent((pod.runtime?.gpus ?? []).map((g) => g.memoryUtilPercent)),
  };
}

function codeFor(err: unknown): ErrorCode {
  if (err instanceof PodsError) return err.code;
  if (err instanceof RunpodAuthError) {
    return err.reason === "missing" ? "no_key" : err.reason === "invalid" ? "key_invalid" : "key_forbidden";
  }
  const text = err instanceof Error ? err.message : "";
  if (/not enough free gpus?|no (longer any )?(instances|gpus?) (currently )?available/i.test(text)) return "no_gpu";
  if (/not enough free (vcpus?|memory)/i.test(text)) return "no_room";
  if (err instanceof RunpodRefusedError) {
    if (err.code?.endsWith("_EXCEEDED")) return "account_limit";
    return err.status === 404 ? "no_pod" : "refused";
  }
  return text.startsWith("RunPod API error:") ? "refused" : "unreachable";
}

async function podNow(id: string): Promise<PodListing> {
  const pod = await getPod(id);
  if (!pod) throw new PodsError("no_pod");
  const idle = comfyuiPortExposed(pod) ? await readPodIdleStop(pod) : null;
  return describePod(pod, idle === "none" ? null : idle);
}

/** Start or stop, and answer with the pod as it is afterwards. When RunPod's answer
 *  is lost or says the state doesn't fit, the pod itself shows what happened. */
async function change(id: string, action: "start" | "stop"): Promise<PodListing> {
  let failure: unknown;
  try {
    await (action === "start" ? resumePod(id) : stopPod(id));
  } catch (err) {
    failure = err;
  }
  const code = failure === undefined ? null : codeFor(failure);
  if (code && code !== "refused" && code !== "unreachable") throw failure;
  let pod: PodListing;
  try {
    pod = await podNow(id);
  } catch (err) {
    if (code === "refused") throw failure;
    if (err instanceof PodsError) throw err;
    throw new PodsError("unconfirmed");
  }
  if (!code) return pod;
  const up = pod.state === "running" || pod.state === "starting";
  if (action === "start" ? up : pod.state === "stopped") return pod;
  if (action === "stop" && pod.locked) throw new PodsError("locked");
  throw code === "refused" ? failure : new PodsError("unconfirmed");
}

function keyState(): "none" | "saved" | "environment" {
  if (slotShellProvidedKeys(SLOT).length > 0) return "environment";
  return secretKeyPresent("RUNPOD_API_KEY") ? "saved" : "none";
}

async function list(key?: string): Promise<PodListing[]> {
  return (await listPods(key)).map((pod) => describePod(pod)).filter((pod) => pod.state !== "gone");
}

const text = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim()) throw new PodsError("bad_request");
  return value.trim();
};

/** The pods whose log is being followed, and where their lines go. */
export class PodLogs {
  private readonly open = new Map<string, AbortController>();
  constructor(private readonly emit: (event: PodLogEvent) => void) {}

  follow(pod: string, since: string | null): void {
    this.stop(pod);
    const end = new AbortController();
    this.open.set(pod, end);
    void followPodLog(pod, since, (event) => { if (!end.signal.aborted) this.emit(event); }, end.signal);
  }

  stop(pod?: string): void {
    for (const [id, end] of this.open) {
      if (pod !== undefined && id !== pod) continue;
      end.abort();
      this.open.delete(id);
    }
  }
}

/** ComfyUI's own log, for a pod without a RunPod key. */
async function comfyuiLog(url: string): Promise<string[]> {
  const { protocol, origin } = new URL(url);
  if (protocol !== "https:" && protocol !== "http:") throw new PodsError("bad_request");
  keepAddressShort(url);
  const res = await fetch(`${origin}/internal/logs`, { redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new PodsError("unreachable");
  const log: unknown = await res.json();
  if (typeof log !== "string") throw new PodsError("unreachable");
  return log.split("\n").slice(-300).map(cleanLogText);
}

/** Answer one request line. Never throws. */
export async function answerPodsRequest(line: string, logs?: PodLogs): Promise<Record<string, unknown>> {
  let id: unknown = null;
  try {
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(line) as Record<string, unknown>;
      id = typeof request.id === "number" ? request.id : null;
    } catch {
      throw new PodsError("bad_request");
    }
    const ok = (more: Record<string, unknown>) => ({ id, ok: true, ...more });
    switch (request.do) {
      case "key":
        return ok({ key: keyState() });
      case "save_key": {
        if (keyState() === "environment") throw new PodsError("key_from_environment");
        const key = text(request.key);
        if (!/^[\x21-\x7e]+$/.test(key)) throw new PodsError("key_invalid");
        // Checked first, so a mistyped key never replaces one that works.
        const pods = await list(key);
        let saved = false;
        try {
          saved = slotSaveConfirmed(setPanelSecret(SLOT, key));
        } catch {
          // Reported below, without the store's text.
        }
        if (!saved) throw new PodsError("key_not_saved");
        return ok({ key: "saved", pods });
      }
      case "remove_key": {
        if (keyState() === "environment") throw new PodsError("key_from_environment");
        try {
          clearPanelSecret(SLOT);
        } catch {
          // What counts is whether the key is gone.
        }
        if (slotRevokeState(SLOT) !== "gone") throw new PodsError("key_not_removed");
        return ok({ key: "none" });
      }
      case "list":
        return ok({ pods: await list() });
      case "get":
        return ok({ pod: await podNow(text(request.pod)) });
      case "start":
      case "stop":
        return ok({ pod: await change(text(request.pod), request.do) });
      case "follow": {
        if (keyState() === "none") throw new PodsError("no_key");
        const at = new Date(typeof request.since === "number" ? request.since : NaN);
        const since = Number.isNaN(at.getTime()) ? null : at.toISOString();
        logs?.follow(text(request.pod), since);
        return ok({});
      }
      case "unfollow":
        logs?.stop(text(request.pod));
        return ok({});
      case "comfyui_log":
        return ok({ lines: await comfyuiLog(text(request.url)) });
      default:
        throw new PodsError("bad_request");
    }
  } catch (err) {
    return { id, ok: false, error: codeFor(err) };
  }
}

/** Serve requests until stdin closes. They run side by side, so a slow list doesn't
 *  hold up a stop. */
export async function podsCommand(input: Readable, write: (line: string) => void): Promise<void> {
  write(JSON.stringify({ pods: 1 }) + "\n");
  const pending = new Set<Promise<void>>();
  const logs = new PodLogs((event) => write(JSON.stringify(event) + "\n"));
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const answer = answerPodsRequest(line, logs).then((a) => {
      write(JSON.stringify(a) + "\n");
      pending.delete(answer);
    });
    pending.add(answer);
  }
  logs.stop();
  await Promise.all(pending);
}
