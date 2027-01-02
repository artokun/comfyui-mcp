import { logger } from "../utils/logger.js";
import { COMFYUI_PAIRING, mayCarry, noteOwnPods, podIdOf } from "./credential-addresses.js";
import { listPods, RunpodAuthError } from "./runpod-client.js";

const ASK_AGAIN_MS = 15_000;
const answered = new Map<string, number>();
/** Pods for which RunPod could not be reached, and when that was. */
const open = new Map<string, number>();
let request: Promise<string[]> | undefined;

const isOwn = (address: string): boolean => (["COMFYUI_AUTH_TOKEN", COMFYUI_PAIRING] as const).every((name) => mayCarry(name, address));

/** Before the bridge goes to a RunPod address: is it one of the person's own pods? RunPod
 *  answers that for the person's key. The login for ComfyUI goes only to those. Undefined
 *  when there is nothing to wait for. After a request that failed, RunPod is asked again
 *  at the first call from 15 seconds on. */
export function checkOwnPod(address: unknown): Promise<void> | undefined {
  const id = typeof address === "string" ? podIdOf(address) : undefined;
  if (!id || isOwn(address as string)) return undefined;
  if (Date.now() - (answered.get(id) ?? -Infinity) < 60_000) return undefined;
  if (!request && Date.now() - (open.get(id) ?? -Infinity) < ASK_AGAIN_MS) return undefined;
  request ??= listPods()
    .then((pods) => pods.map((pod) => pod.id))
    .finally(() => (request = undefined));
  return request.then(
    (ids) => {
      answered.set(id, Date.now());
      open.delete(id);
      noteOwnPods(ids.filter((pod) => pod.toLowerCase() === id));
    },
    (err: unknown) => {
      // Without a RunPod key that works, there is no answer to wait for.
      if (err instanceof RunpodAuthError) open.delete(id);
      else open.set(id, Date.now());
      logger.debug(`[own-pods] ${id}: ${err instanceof Error ? err.message : String(err)}`);
    },
  );
}

/** Is RunPod's answer about this pod still missing? checkOwnPod() asks again. */
export function podAnswerIsMissing(address: string): boolean {
  const id = podIdOf(address);
  return id !== undefined && open.has(id) && !isOwn(address);
}
