// What a pod says while it starts and runs, for the person watching the desktop app.
//
// A log can hold anything: keys, pairing codes, someone's paths. It goes over the pods
// command's pipe to the app's window and nowhere else, never into our own log, and
// known secret shapes are taken out first. It is text to show, not instructions.
import { scrubLogLines } from "../comfyui/json-guard.js";
import { keepAddressShort, shortenAddresses } from "../utils/short-address.js";
import { openPodLog, RunpodAuthError } from "./runpod-client.js";

/** What a starting pod is doing. Only from lines we know; never a guess. */
export type PodPhase = "image" | "container" | "setup" | "comfyui" | "manager" | "nodes" | "problem";

export interface PodLogLine {
  ts: string | null;
  source: "container" | "system";
  line: string;
}

/** What image 1.16 and later says for the pod's owner. The stage is fixed, the text is only for showing.
 *  A progress bar that is being redrawn can stand before it on the same line. */
const OWNER = /(?:^|\r[^\r\n]*)\[comfyui-mcp\/pod\] (\w+): (.*)/;
const STAGES: Record<string, PodPhase> = { starting: "setup", launching: "comfyui", problem: "problem" };

/** Problems with stopping by itself. ComfyUI starts all the same, so they aren't what
 *  someone waiting for it needs to know. They stay in the log. */
const ABOUT_STOPPING = /\bstops?\b.*\b(itself|after the last use)\b/;

const PHASES: [PodPhase, "container" | "system", RegExp][] = [
  ["image", "system", /^(create container\b|\S+ pulling from |.*\bpulling (fs layer|image)\b|[0-9a-f]{12} (waiting|downloading|download complete|verifying checksum|extracting|pull complete)\b)/i],
  ["container", "system", /^(start container\b|status: (downloaded newer image|image is up to date))/i],
  ["manager", "container", /FETCH (ComfyRegistry Data|DATA from)/],
  ["comfyui", "container", /(\[comfyui-mcp\/post_start\] launching ComfyUI|\*\* ComfyUI startup time|^\S*\s*Starting server\b|To see the GUI go to)/],
  ["nodes", "container", /\[comfyui-mcp\/post_start\] custom-node deps: installing/],
  ["setup", "container", /\[comfyui-mcp\/post_start\]/],
];

export function phaseOf({ source, line }: PodLogLine): PodPhase | null {
  const [, stage, text] = (source === "container" && OWNER.exec(line)) || [];
  if (stage) return stage === "problem" && ABOUT_STOPPING.test(text) ? null : STAGES[stage] ?? null;
  if (/FETCH (ComfyRegistry Data|DATA from).*\[DONE\]/.test(line)) return "comfyui";
  return PHASES.find(([, from, text]) => from === source && text.test(line))?.[0] ?? null;
}

/** What is next after `before`. Two lines come late, about a stage that is over. */
export function nextPhase(before: PodPhase | null, line: PodLogLine): PodPhase | null {
  const now = phaseOf(line);
  // The container is created once more after its image is there.
  if (now === "image" && before === "container" && /^create container /i.test(line.line)) return null;
  // The setup script goes on about folders after it has launched ComfyUI.
  if (now === "setup" && (before === "comfyui" || before === "manager") && !OWNER.test(line.line)) return null;
  return now;
}

const MAX_LINE = 2000;

/** Plain text without terminal codes, whole addresses of the pod, or anything that looks
 *  like a secret. */
export function cleanLogText(raw: string): string {
  const plain = raw
    // Colours, cursor moves and window titles.
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|.)/g, "")
    // A progress bar redraws its line; only the last state counts.
    .replace(/^.*\r(?=[^\r\n])/s, "")
    // Control characters, and the ones that make text read in another order.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/(cmcp-pair=)[^\s&"']+/gi, "$1«redacted»")
    .replace(/\b((?:rpa_|hf_|gh[opusr]_|github_pat_|sk-|xai-|AIza|AKIA|ya29\.)[A-Za-z0-9._-]{8,})/g, "«redacted»")
    // The image's own line about where the passwords are holds none.
    .replace(/\b(?!passwords: JupyterLab, VS Code and )(\w*(?:password|passwd|secret|token|api_?key|credential)\w*\s*[=:]\s*)(?!«)("[^"]*"|'[^']*'|\S+)/gi, "$1«redacted»");
  const short = shortenAddresses(plain).replace(/\b([a-z0-9-]{1,4})[a-z0-9-]*(?=\.trycloudflare\.com\b)/gi, "$1…");
  return scrubLogLines([short.slice(0, MAX_LINE)])[0];
}

export type PodLogEvent =
  | { pod: string; log_state: "open" | "lost" | "refused" }
  | { pod: string; phase: PodPhase; problem?: string }
  | { pod: string; log: PodLogLine[] };

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
  });

/** Follow a pod's log until `signal` ends it, picking up where it was after a break. */
export async function followPodLog(
  pod: string,
  since: string | null,
  emit: (event: PodLogEvent) => void,
  signal: AbortSignal,
  retryMs = 3000,
): Promise<void> {
  keepAddressShort(`https://${pod}-3000.proxy.runpod.net`);
  let last: string | null = null;
  let phase: PodPhase | null = null;
  let wait = retryMs;
  while (!signal.aborted) {
    try {
      const events = await openPodLog(pod, { since, last, signal });
      if (signal.aborted) return;
      emit({ pod, log_state: "open" });
      for await (const { id, lines } of events) {
        wait = retryMs;
        if (id) last = id;
        for (const line of lines) {
          const now = nextPhase(phase, line);
          if (now === "problem") emit({ pod, phase: (phase = now), problem: cleanLogText(OWNER.exec(line.line)?.[2] ?? "") });
          else if (now && now !== phase) emit({ pod, phase: (phase = now) });
        }
        emit({ pod, log: lines.map((l) => ({ ...l, line: cleanLogText(l.line) })) });
      }
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof RunpodAuthError) return emit({ pod, log_state: "refused" });
      // Anything else can pass: a pod that is still getting its machine may have no log yet.
    }
    if (signal.aborted) return;
    emit({ pod, log_state: "lost" });
    await pause(wait, signal);
    wait = Math.min(wait * 2, 15_000);
  }
}
