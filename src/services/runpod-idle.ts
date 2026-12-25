// Pods from image 1.16 on stop themselves when nobody uses them. They see what this
// computer can't: a terminal someone types in, a transfer, a training run. So the
// bridge asks such a pod and leaves the stop to it.
import { z } from "zod";
import { comfyuiUrl, type RunpodPod } from "./runpod-client.js";

/** A pod's own idle stop. */
export interface PodIdleStop {
  /** Idle minutes before the pod stops itself. 0: it stays on until someone stops it. */
  minutes: number;
  /** How long the pod counts itself as idle. 0 while it is in use, null when unknown. */
  idleSeconds: number | null;
  /** Until it stops, or null while it is in use. */
  secondsLeft: number | null;
  /** It tried to stop itself and couldn't, so it still costs money. */
  failed?: true;
  /** It can't see all use at the moment. "never": so it stays on for now, and costs
   *  money. "later": it still stops, but not after `minutes`. */
  unsure?: "never" | "later";
  /** With "later": minutes after the last use it can see. */
  laterMinutes?: number;
}

// docker/runpod/idle_watch.py, pod_json. Other versions may mean something else.
const Answer = z.object({
  idle_stop: z.object({
    version: z.literal(1),
    minutes: z.number().min(0),
    idle_seconds: z.number().min(0).nullable(),
    armed: z.boolean(),
    seconds_left: z.number().nullish(),
    state: z.string().optional(),
    // From image 1.17 on. Its text is in the pod's log too.
    problem: z.object({ stops: z.boolean() }).nullish().catch(null),
    stops_after_minutes: z.number().positive().nullish().catch(null),
  }),
});

/** The pod's own idle stop. "none": the pod has one, but it isn't working. null: no
 *  answer, which is what older images give, and newer ones in their first seconds (503).
 *  Sends no credentials. */
export async function readPodIdleStop(pod: RunpodPod): Promise<PodIdleStop | "none" | null> {
  try {
    const res = await fetch(`${comfyuiUrl(pod)}/comfyui-mcp/pod.json`, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const { minutes, idle_seconds, armed, seconds_left, state, problem, stops_after_minutes } = Answer.parse(await res.json()).idle_stop;
    if (minutes > 0 && !armed) return "none";
    return {
      minutes,
      idleSeconds: idle_seconds,
      secondsLeft: seconds_left ?? null,
      ...(state === "stop_failed" && { failed: true as const }),
      ...(problem && { unsure: problem.stops ? ("later" as const) : ("never" as const) }),
      ...(problem?.stops && stops_after_minutes && { laterMinutes: stops_after_minutes }),
    };
  } catch {
    return null;
  }
}
