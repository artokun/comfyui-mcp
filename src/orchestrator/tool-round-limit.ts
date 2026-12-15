// Per-turn tool-round ceiling for the in-process agent loops (OllamaBackend's
// OpenAI-compatible lanes, ChatGPT sign-in, Grok).
//
// Cloud frontier models routinely need more than a few dozen tool rounds for a
// real ComfyUI job (build a graph, validate, run, inspect, fix, re-run), and a
// fixed 32 ended those turns with "(stopped: too many tool rounds …)" mid-work.
// They are therefore UNLIMITED by default: the user's Stop button aborts a turn
// at any point, and OllamaBackend's exact-repeat / discovery breakers still end
// a genuinely wedged loop.
//
// Local runtimes (Ollama, LM Studio, llama.cpp) keep the 32-round ceiling: small
// local models are the ones that loop, and each round there costs minutes of
// GPU time rather than cents.
//
// COMFYUI_MCP_MAX_TOOL_ROUNDS overrides both: a positive integer caps every
// lane at that many rounds; 0 removes the cap everywhere.

import type { BackendId } from "./agent-backend.js";

export const LOCAL_MAX_TOOL_ROUNDS = 32;

const LOCAL_LANES: ReadonlySet<string> = new Set(["ollama", "lmstudio", "llamacpp"]);

/** Parse COMFYUI_MCP_MAX_TOOL_ROUNDS: undefined when unset/blank/invalid. */
export function parseMaxToolRoundsEnv(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) return undefined;
  return n === 0 ? Infinity : n;
}

/** The per-turn round ceiling for a lane (Infinity = no ceiling). */
export function maxToolRoundsFor(
  backendId: BackendId | string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const override = parseMaxToolRoundsEnv(env.COMFYUI_MCP_MAX_TOOL_ROUNDS);
  if (override !== undefined) return override;
  return LOCAL_LANES.has(backendId) ? LOCAL_MAX_TOOL_ROUNDS : Infinity;
}

/** The "stopped" note for a turn that used its whole round budget. */
export function maxToolRoundsNote(limit: number): string {
  return (
    `(stopped: reached the ${limit}-tool-round limit for this turn — ask me to continue, ` +
    `or set COMFYUI_MCP_MAX_TOOL_ROUNDS=0 to remove the limit)`
  );
}
