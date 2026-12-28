import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { freshSecretValue } from "../env-file.js";
import { ComfyUIError, ValidationError } from "../utils/errors.js";
import { classifyAddress, hostnameClass } from "./outbound-url-guard.js";

const POLL_MS = 5_000;
const MAX_POLLS = 120;
const TIMEOUT_MS = 10 * 60_000;

const taskResponse = z.object({
  data: z.object({
    id: z.string().regex(/^[\w-]+$/),
    status: z.enum(["queued", "processing", "succeeded", "failed"]),
    error_code: z.string().nullish(),
    output: z.object({
      url: z.string().optional(),
      media: z.array(z.object({ url: z.string() })).optional(),
    }).nullish(),
  }),
});

function publicHttps(value: string): URL | undefined {
  if (!/^https:\/\/[^/]/i.test(value) || /[\s\\]/.test(value) || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.username || url.password || hostnameClass(url.hostname)) return;
  if (classifyAddress(url.hostname) !== "public") return;
  // Azure's platform virtual IP (WireServer) is outside the link-local range.
  if (url.hostname === "168.63.129.16" || url.hostname === "[::ffff:a83f:8110]") return;
  return url;
}

interface BeatApiArgs {
  prompt: string;
  model: string;
  image?: string;
  seconds?: number;
  confirm_paid?: boolean;
}

/** A paid submission is never retried. Cancellation stops waiting, not remote billing. */
export async function generateBeatApi(args: BeatApiArgs, signal?: AbortSignal) {
  const key = freshSecretValue("BEATAPI_API_KEY")?.trim();
  if (!key) throw new ValidationError("BeatAPI requires BEATAPI_API_KEY.");
  if (args.confirm_paid !== true) {
    throw new ValidationError("Ask the user before spending BeatAPI credits, then set confirm_paid to true.");
  }
  const base = publicHttps(process.env.BEATAPI_BASE_URL?.trim() || "https://api.beatapi.io");
  if (!base || /[?#]/.test(base.href)) {
    throw new ValidationError("BEATAPI_BASE_URL must be an HTTPS base URL without credentials, query or fragment.");
  }

  const { model, prompt, image, seconds } = args;
  const video = model === "muse-video-2" || model === "seedance-2.6";
  if (!video && model !== "gpt-image-2" && model !== "nano-banana-3") {
    throw new ValidationError("Unsupported BeatAPI model.");
  }
  if (!prompt.trim() || prompt.length > 5000) {
    throw new ValidationError("BeatAPI requires a non-blank prompt of at most 5000 characters.");
  }
  if (image !== undefined && !publicHttps(image)) {
    throw new ValidationError("BeatAPI image must be a public HTTPS URL.");
  }
  if (seconds !== undefined && (!video || !Number.isInteger(seconds) || seconds < 4 || seconds > 30)) {
    throw new ValidationError("BeatAPI seconds is for video only and must be an integer from 4 to 30.");
  }

  // Muse accepts references. Seedance takes its first frame in the same field as an image edit.
  const imageField = model === "muse-video-2" ? "reference_images" : "images";
  const body = JSON.stringify({
    model,
    prompt,
    duration: seconds,
    [imageField]: image ? [image] : undefined,
  });
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const root = base.href.replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  let taskId: string | undefined;
  const failure = (message: string) =>
    new ComfyUIError(message, "BEATAPI_ERROR", taskId ? { task_id: taskId } : undefined);

  // Never forward an upstream message, response body or fetch exception to the client.
  try {
    for (let poll = 0; poll <= MAX_POLLS; poll++) {
      if (poll) await delay(POLL_MS, undefined, { signal: abort });
      abort.throwIfAborted();
      const path = taskId ? `tasks/${taskId}` : video ? "videos/tasks" : "images/tasks";
      const response = await fetch(`${root}/v1/${path}`, {
        method: taskId ? "GET" : "POST",
        body: taskId ? undefined : body,
        headers,
        signal: abort,
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw failure(`BeatAPI returned HTTP ${response.status}.`);
      }
      const parsed = taskResponse.safeParse(await response.json());
      if (!parsed.success) throw failure("Invalid BeatAPI task response.");
      const task = parsed.data.data;
      if (task.id.includes(key) || (taskId && task.id !== taskId)) {
        throw failure("Invalid BeatAPI task ID.");
      }
      taskId = task.id;
      if (task.status === "failed") {
        const code = task.error_code;
        const reason = code && /^[a-z_]{1,64}$/.test(code) && !code.includes(key) ? ` (${code})` : "";
        throw failure(`BeatAPI task failed${reason}.`);
      }
      if (task.status === "succeeded") {
        const url = task.output?.url ?? task.output?.media?.[0]?.url;
        if (!url || !publicHttps(url) || url.includes(key)) {
          throw failure("BeatAPI returned no valid output URL.");
        }
        return { task_id: taskId, status: task.status, model, url };
      }
    }
    throw failure("BeatAPI polling limit reached. The task may still be running.");
  } catch (err) {
    if (abort.aborted) {
      throw failure(deadline.aborted
        ? "BeatAPI timed out. The task may still be running."
        : "BeatAPI wait cancelled. The task may still be running.");
    }
    if (err instanceof ComfyUIError) throw err;
    throw failure("Could not read the BeatAPI response. Check task status before resubmitting.");
  }
}
