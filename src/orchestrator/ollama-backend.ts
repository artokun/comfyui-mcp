// Ollama local-LLM adapter for the panel orchestrator (issue #97's panel phase).
//
// Unlike the Claude/Codex/Gemini adapters, the "provider" here is a plain HTTP
// daemon with OpenAI-style tool calling and NO agent harness — so this backend
// owns the whole agentic loop itself: it streams /api/chat NDJSON, dispatches
// tool calls, and feeds results back until the model produces a final answer.
//
// Local models can't survive the full ~200-schema comfyui surface plus ~40
// panel_* schemas, so the model sees exactly SIX tools (the "tool router"
// pattern from issue #97):
//   list_tools / describe_tool / call_tool      — passthrough to a headless
//     comfyui MCP subprocess spawned in COMPACT mode (3 meta-tools built in)
//   panel_list_tools / panel_describe_tool / panel_call_tool — synthesized
//     here over the orchestrator's loopback panel HTTP MCP (live-graph tools)
import { readResponseBodyBounded } from "../comfyui/bounded-response.js";
import { inlineImage, INLINE_IMAGE_COUNT, INLINE_IMAGE_LIMIT, ToolImageBatch, type InlineImage } from "./inline-vision.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshEnvValue } from "../env-file.js";
import { fetchFollowing, isSignInPage } from "../utils/fetch-following.js";
import { logger } from "../utils/logger.js";
import { maxToolRoundsFor, maxToolRoundsNote } from "./tool-round-limit.js";
import { errorText } from "./error-text.js";
import { parseClaudeModel } from "./model-defaults.js";
import type {
  AgentBackend,
  AgentEvent,
  BackendId,
  BackendStartOptions,
  ModelChoice,
  NeutralTurn,
} from "./agent-backend.js";
import type { ImageRef } from "./panel-agent.js";
import { remoteServerName } from "../services/credential-addresses.js";
import { ollamaAddress } from "../services/ollama-address.js";
import { nativeAddress } from "../services/ollama-endpoint.js";
import { noteOllamaChat } from "../services/ollama-vram.js";
import { DEFAULT_OLLAMA_MODEL } from "../services/local-model-choice.js";
import { type ToolModeDecision, resolveToolModeForModel } from "../services/tool-mode-policy.js";
import type { ToolMode } from "../transport/cli.js";
import {
  type AudioConfidence,
  type AudioOutcome,
  type AudioRef,
  type AudioFetchResult,
  MAX_AUDIO_ATTACHMENTS,
  audioDeliveredModelNote,
  audioModelNote,
  audioUnverifiedModelNote,
  audioUserNotice,
  fetchAudioAttachment,
  isKnownAudioCapableOllamaModel,
  modelLacksAudioText,
  modelNotVerifiedAudioText,
  openAiAudioFormat,
  tooManyAudioText,
} from "./audio-attachment.js";
import { OLLAMA_CAPABILITIES, stampTurn, type NeededKey, type NeededModel } from "./agent-backend.js";
import type { GeminiMcpServerSpec } from "./gemini-backend.js";
import { resolvePrompt } from "../services/prompt-overrides.js";
import { asRateLimitError, sanitizeDetail, sendWithRateLimitRetry } from "./rate-limit.js";
import { retiredToolMessage } from "../tools/vocabulary.js";
import { PANEL_TOOL_MCP_TIMEOUT_MS } from "./panel-tools.js";
import { TurnHistoryStore, unrestoredResumeNote } from "./turn-history-store.js";

type McpToolInfo = { name: string; description?: string; inputSchema?: unknown };
type McpCallResult = { isError?: boolean; content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
type ToolReply = { text: string; isError: boolean; imageData?: string[] };

/** The slice of the MCP SDK Client the backend uses — injectable for tests.
 *  callTool mirrors the SDK's real 3-arg signature (params, resultSchema?,
 *  options?) so a per-request timeout can ride along: the SDK's 60s default
 *  kills long-blocking panel card tools client-side before the user answers
 *  (#325). */
export interface McpToolClient {
  listTools(): Promise<{ tools: McpToolInfo[] }>;
  callTool(
    params: { name: string; arguments: Record<string, unknown> },
    resultSchema?: unknown,
    options?: { timeout?: number },
  ): Promise<McpCallResult>;
  close(): Promise<void>;
}

/** Its message is a finished sentence, so it is shown once and as it is. */
class ChatForwardedError extends Error {}

/** The server asks for a key, or doesn't accept the one it got. `missingKeySay` is what the
 *  person reads; this text is for the log and for clients that show no more than text. */
export class ServerKeyError extends Error {
  constructor(readonly needsKey: NeededKey) {
    super(`${needsKey.address} ${needsKey.refused ? "doesn't accept its key" : "asks for a key"}.`);
  }
}
/** Auto may load none of the server's models. `needsModelSay` is what the person reads. */
export class NeedsModelError extends Error {
  constructor(readonly needsModel: NeededModel) {
    super(`Auto loads none of the models at ${needsModel.address} by itself.`);
  }
}
export const NO_ADDRESS = "No address is set for this endpoint.";

/** A chat holds what the person wrote, so it goes to the address they set and to no other.
 *  Without a key it also follows that server from http to https. */
function postChat(url: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response> {
  return fetchFollowing(url, { ...init, headers: new Headers(init.headers) }, (from, to) => {
    if (isSignInPage(to)) {
      throw new ChatForwardedError(`${new URL(from).origin} asks for a sign-in, so the login or key wasn't accepted. The chat wasn't sent on.`);
    }
    const [a, b] = [new URL(from), new URL(to)];
    if (a.protocol === "http:" && b.protocol === "https:" && a.hostname === b.hostname && !new Headers(init.headers).has("authorization")) return;
    throw new ChatForwardedError(
      `${new URL(from).origin} forwards the chat to another address, ${new URL(to).origin}. Nothing was sent there. ` +
        "If that address is right, set it in the settings.",
    );
  });
}

/** Provider config for the Ollama backend. Mirrors GeminiBackendDeps. */
export interface OllamaBackendDeps {
  cwd?: string;
  /** Default model tag for new sessions (e.g. qwen3:4b, gemma4:e4b). */
  model?: string;
  /** Ollama HTTP endpoint (default: ollamaAddress()). */
  host?: string;
  /** Wire dialect: "ollama" (native /api/chat NDJSON, default) or "openai"
   *  (any OpenAI-compatible /v1/chat/completions SSE — OpenRouter, DeepSeek,
   *  vLLM, LM Studio, …). With "openai", `host` is the base URL incl. /v1. */
  api?: "ollama" | "openai";
  /** Bearer key for the openai dialect (hosted endpoints). Never logged. A function
   *  is asked for every request, because the address may lose the key meanwhile. */
  apiKey?: string | (() => string | undefined);
  /** Each server has its own key under API Keys (services/model-server-keys.ts). */
  keyPerServer?: boolean;
  /** On Auto: asked at the start, because the server may have changed since `model` was
   *  settled. The model to use, or what the person has to decide. */
  autoModel?: () => Promise<string | NeededModel | undefined>;
  comfyuiUrl?: string;
  /** Re-read before every attempt, including a retry that waited on a rate limit. */
  isBlind?: () => boolean;
  /** Folder for the durable conversation transcripts (turn-history-store.ts).
   *  Default: ~/.comfyui-mcp/sessions/transcripts. Tests pass a temp dir; under a
   *  test runner with none given, nothing is persisted. */
  historyDir?: string;
  /** Same spec shape the Codex/Gemini backends take: the headless comfyui stdio
   *  MCP + the panel HTTP MCP. The comfyui child spawns COMPACT by default (see
   *  comfyuiSpawnEnv) — an explicit COMFYUI_MCP_TOOL_MODE in the spec or the
   *  user's own env wins (#667). */
  mcpServers?: Record<string, GeminiMcpServerSpec>;
  /** Panel system prompt (persona), prepended to the system message. */
  systemAppend?: string;
  /** Fixed context window tokens for /api/chat options.num_ctx. Beats every
   *  other source; mostly a test seam. Callers that want the panel's live
   *  choice pass `contextSetting` instead. */
  numCtx?: number;
  /** Custom endpoint lane: context is an explicit local history budget, not a
   * native Ollama request option or inferred from a model name. */
  customContext?: boolean;
  /** The panel's "Context window" choice, read FRESH each turn so a Settings
   *  change applies on the next message without reconnecting. See
   *  OllamaContextSetting and effectiveNumCtx for what each value means. */
  contextSetting?: () => OllamaContextSetting | undefined;
  /** Test seam: replaces the MCP client construction from mcpServers specs. */
  connectToolClients?: () => Promise<{ comfyui?: McpToolClient; panel?: McpToolClient }>;
  /** Panel backend id when reusing this driver for GLM/Kimi/Ollama (default ollama). */
  backendId?: BackendId;
}

/**
 * Tool mode for the headless comfyui MCP child this backend spawns (#667, #788).
 *
 * Compact is the floor on this path because the backend feeds the advertised
 * tool defs straight into a local model's context — the full schema list can
 * fill most of a 16k num_ctx before the conversation starts.
 *
 * #788 adds the missing direction: when nobody has chosen a mode, the MODEL
 * decides. A large local model is no longer held to the 3-tool router just
 * because it is local (provider was always a bad proxy — see
 * services/tool-mode-policy.ts), and a small one keeps the compact default.
 *
 * Precedence is unchanged where it existed: an explicit COMFYUI_MCP_TOOL_MODE —
 * the spec's or the user's own env — WINS, in BOTH directions. Auto-selection
 * only fills the gap where the previous code applied a blind `?? "compact"`.
 */
export function comfyuiSpawnToolMode(
  specEnv: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  model?: string,
): ToolModeDecision {
  return resolveToolModeForModel({ model, env, callerEnv: specEnv });
}

/**
 * Spawn env for the headless comfyui MCP child. Thin wrapper over
 * comfyuiSpawnToolMode so callers that only need the env keep the old shape.
 */
export function comfyuiSpawnEnv(
  specEnv: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  model?: string,
) {
  return {
    ...env,
    ...specEnv,
    COMFYUI_MCP_TOOL_MODE: comfyuiSpawnToolMode(specEnv, env, model).mode,
  };
}

/** What rides along with the saved messages: the archive of elided messages. */
type PersistedHistoryExtra = {
  archive: Array<[string, { role: ChatMessage["role"]; toolName?: string; content: string }]>;
  archiveSeq: number;
};

type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: OllamaToolCall[];
  /** Ollama-dialect tool-result pairing (by name). */
  tool_name?: string;
  /** OpenAI-dialect tool-result pairing (by call id). */
  tool_call_id?: string;
  /** Inline image payloads (raw base64, no data: prefix) — Ollama's native
   *  message shape; toOpenAiMessages re-wraps them as image_url content parts.
   *  Whether the MODEL understands them is per-model, not per-provider: we
   *  always attempt delivery, and a rejecting endpoint triggers one images-
   *  stripped retry (see runTurn). */
  images?: string[];
  /** Mime types parallel to `images` (for the openai-dialect data: URLs). */
  imageMimes?: string[];
  /** Inline AUDIO payloads (raw base64, no data: prefix) — #790. Kept in a
   *  SEPARATE field from `images` even though Ollama's native wire merges the
   *  two, because the OpenAI dialect does not: audio there is an `input_audio`
   *  part and an audio data-URL in an `image_url` part is a hard 400 ("invalid
   *  image input", reproduced live). One field for both would guarantee that
   *  mis-encode on every openai-dialect endpoint. */
  audios?: string[];
  /** Mime types parallel to `audios`. */
  audioMimes?: string[];
  /** True once a request carrying THIS message's media came back successfully
   *  (#790). A later strip still removes the bytes - the retry has to be clean -
   *  but the note it leaves must not tell the model it never received media it
   *  demonstrably did. Fabricating a non-delivery for an accepted attachment is
   *  the same class of error as hiding a real one. */
  mediaDelivered?: boolean;
  /** True once this message's text has been replaced by a compaction stub
   *  (#2231). Guards against re-stubbing an already-stubbed message, which
   *  would stack notes without reclaiming a single token, and keeps the
   *  "did the model ever see this" wording honest on later turns. */
  compacted?: boolean;
};

/** Fraction of the context window the re-serialized TEXT history may occupy
 *  before compaction fires. Headroom is not optional: the budget has to leave
 *  room for the model's own reply plus the tool results this turn has not
 *  produced yet, and the window is a hard wall rather than a soft one. */
const HISTORY_BUDGET_FRACTION = 0.75;

/** Chars per token for the history estimate. Deliberately 3.5, not the usual
 *  prose figure of 4: this history is dominated by TOOL RESULTS, which are JSON
 *  and tokenize denser than English (braces, quotes and node ids rarely merge
 *  into one token). A prose-calibrated 4 therefore UNDER-counts exactly the
 *  payload that fills the window, and under-counting here is the failure this
 *  whole function exists to prevent. Erring high costs a little context; erring
 *  low costs the system prompt. */
const HISTORY_CHARS_PER_TOKEN = 3.5;

/** Messages shorter than this are left alone — stubbing them reclaims nothing
 *  and the note is longer than the text it replaces. */
const HISTORY_SHRINK_FLOOR_CHARS = 240;

/** How many messages at the TAIL are never compacted: the live user turn and
 *  the tool exchange in flight around it. Compacting those would blank the
 *  very thing the model is reasoning about right now. */
const HISTORY_TAIL_KEEP = 6;

/** Budget fraction override, same env convention as the other Ollama knobs. */
/** The tool a compacted stub points at. Registered only once something has been
 *  archived (see buildModelTools), so a session that never compacts carries
 *  exactly the tool surface it always did. */
const HISTORY_RECALL_TOOL = "history_recall";

/** Cap on one recall. A recalled message re-enters the live context, so an
 *  unbounded one could undo the compaction that archived it. */
const HISTORY_RECALL_MAX_CHARS = 6000;

/** How much of the original each stub keeps inline. A user's words get more room
 *  than tool output: intent cannot be re-obtained by calling a tool again. */
const HISTORY_EXCERPT_CHARS = { tool: 160, assistant: 160, user: 300, unseen: 1200 } as const;

/** True when an http error means "this prompt does not fit the context window".
 *  Two shapes, both seen live on Ollama 0.40's llama.cpp runner: an explicit
 *  400 exceed_context_size_error, and a Qwen-family chat template raising "No
 *  user query found in messages" (500) because the server front-truncated the
 *  overflow and the user's request was the first message to go. */
export function contextOverflowed(status: number | undefined, message: string): boolean {
  if (typeof status !== "number") return false;
  return /no user query found in messages|exceed_context_size|exceeds the available context size|context length exceeded|maximum context length/i.test(message);
}

/** Whitespace-collapsed head of `text`, ellipsized past `max`. */
function excerptOf(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

function historyBudgetFraction(): number {
  const raw = Number(process.env.COMFYUI_MCP_OLLAMA_HISTORY_BUDGET);
  return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : HISTORY_BUDGET_FRACTION;
}

type OllamaToolCall = {
  id?: string;
  function: { name: string; arguments: Record<string, unknown> | string; index?: number };
};

/** Convert the neutral in-memory history to the OpenAI wire shape: tool-call
 *  arguments must be JSON STRINGS, every call needs an id, and tool results
 *  pair by tool_call_id (tool_name is an Ollama-ism the strict endpoints
 *  reject). */
function toOpenAiMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls?.length) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.tool_calls.map((tc, i) => ({
          id: tc.id ?? `call_${i}`,
          type: "function",
          function: {
            name: tc.function.name,
            arguments:
              typeof tc.function.arguments === "string"
                ? tc.function.arguments
                : JSON.stringify(tc.function.arguments ?? {}),
          },
        })),
      };
    }
    if (m.role === "tool") {
      return { role: "tool", tool_call_id: m.tool_call_id ?? "call_0", content: m.content };
    }
    if (m.role === "user" && (m.images?.length || m.audios?.length)) {
      return {
        role: "user",
        content: [
          { type: "text", text: m.content },
          ...(m.images ?? []).map((b64, i) => ({
            type: "image_url",
            image_url: { url: `data:${m.imageMimes?.[i] ?? "image/png"};base64,${b64}` },
          })),
          // #790 — the OpenAI audio content part. Verified live against Ollama's
          // /v1/chat/completions (gemma4:e2b transcribed a WAV delivered this
          // way); it is also the shape OpenAI-compatible hosts implement.
          ...(m.audios ?? []).map((b64, i) => ({
            type: "input_audio",
            input_audio: { data: b64, format: openAiAudioFormat(m.audioMimes?.[i] ?? "audio/wav") },
          })),
        ],
      };
    }
    return { role: m.role, content: m.content };
  });
}

/**
 * Convert the neutral in-memory history to the NATIVE Ollama wire shape.
 *
 * The one transform that matters: Ollama has no separate audio field — audio
 * bytes ride in `message.images[]`, the same array as pictures. That is not a
 * guess: Ollama's own OpenAI-compatible transcription endpoint does exactly this
 * (`FromTranscriptionRequest` puts the uploaded AudioData into `Images`), and it
 * was confirmed live on 2026-08-04 — a WAV posted in `images[]` to gemma4:e2b
 * came back correctly transcribed, and cost +40 prompt tokens over the same
 * text-only turn, while the same bytes under an `audio` key cost 0 extra tokens
 * (i.e. were silently ignored). Our internal `audios`/`audioMimes` fields are
 * dropped here so nothing ships a key the daemon would discard.
 */
function toOllamaMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    const { audios, audioMimes, ...rest } = m;
    void audioMimes; // native wire infers the container from the bytes
    if (!audios?.length) return rest;
    return { ...rest, images: [...(m.images ?? []), ...audios] };
  });
}

// Our FINE-TUNED gemma4 — QLoRA-trained on 1055 server-verified comfyui-mcp
// trajectories over the full 178-tool surface (hf.co/artokun/gemma4-comfyui-mcp),
// so it knows this exact tool suite natively. Supersedes stock gemma4:e4b (the
// previous arena best, 9/10). Ladder: :e2b ~2 GB VRAM at q4 / :e4b ~3.5 GB
// (default) / :12b ~8 GB — `ollama pull artokun/gemma4-comfyui-mcp:<size>`.
const DEFAULT_MODEL = DEFAULT_OLLAMA_MODEL;

/**
 * The user's context-window choice for the Ollama backend.
 *  - "auto": the model's native window (from /api/show), capped at
 *    AUTO_NUM_CTX_CAP so a 256K-capable model can't silently claim tens of GB
 *    of KV cache on a small GPU. Our fine-tune keeps its baked Modelfile window.
 *  - "max": the model's full native window, VRAM permitting.
 *  - a number: that many tokens, clamped to the native window when known.
 */
export type OllamaContextSetting = "auto" | "max" | number;

/** Ceiling for "auto". 64K holds a long tool-heavy session (the full tool list
 *  alone can take several thousand tokens of every request) and costs a few GB
 *  of KV cache on most architectures. */
export const AUTO_NUM_CTX_CAP = 65536;
/** Used when the native window can't be read (probe failed, non-Ollama host).
 *  Ollama's own default is only 4096, far too small for the tool list. */
const FALLBACK_NUM_CTX = 16384;

/** Parse a persisted/panel value into an OllamaContextSetting, or undefined. */
export function parseOllamaContextSetting(v: unknown): OllamaContextSetting | undefined {
  if (v === "auto" || v === "max") return v;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 2048 ? n : undefined;
}

/** `<arch>.context_length` from an /api/show model_info block, or null. */
export function nativeContextFromModelInfo(info: unknown): number | null {
  if (!info || typeof info !== "object") return null;
  const rec = info as Record<string, unknown>;
  const arch = rec["general.architecture"];
  const exact = typeof arch === "string" ? rec[`${arch}.context_length`] : undefined;
  const v =
    exact ?? Object.entries(rec).find(([k, val]) => k.endsWith(".context_length") && typeof val === "number")?.[1];
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

/**
 * Ceiling on the inline image bytes ONE request may carry, summed across the
 * WHOLE history (#2221).
 *
 * The bound that already existed is per-IMAGE and pre-encoding: fetchImageB64
 * refuses a single ref over 12 MB of raw bytes. Neither half of that reaches the
 * number a provider actually measures.
 *
 *   • Per-image is not per-request. A turn attaches up to 4 refs, and — the part
 *     that made #2221 permanent — `this.history` is built ONCE per session and
 *     never trimmed, so every image any turn ever attached is re-serialized onto
 *     every later request. The total only grows.
 *   • Raw bytes are not wire bytes. Both dialects ship base64, which is 4/3 the
 *     size, so 12 MB of PNG leaves here as ~16 MB.
 *
 * So the existing cap permits ~64 MB on the first turn alone and is unbounded
 * over a session. OpenRouter answers that with `http 413 {"error":{"message":
 * "Downloaded image content cannot exceed 30MB"}}`, and because history is
 * stable the next attempt rebuilds the identical payload — the session is
 * bricked, which is exactly what #2221 reported (three identical failures in
 * ~30s on a plain-text message that attached nothing).
 *
 * 30 MB is OpenRouter's documented ceiling and the default here. It is measured
 * on the BASE64 length rather than the decoded bytes deliberately: base64 is the
 * larger of the two, so a history under this budget is under the limit on either
 * reading. Other openai-compatible endpoints differ, hence the override.
 *
 * This is a ceiling, not a target — a single-image turn is nowhere near it, so
 * the trim only ever fires on a history that would otherwise be refused.
 */
const DEFAULT_IMAGE_PAYLOAD_BUDGET_BYTES = 30 * 1024 * 1024;

/** The per-request image budget in base64 bytes, honouring the env override.
 *  An unusable override is ignored rather than obeyed, and the ways it can be
 *  unusable fail in opposite directions — all of them silently:
 *    • NaN (`=30MB`): `total <= NaN` is false, so the trim fires on every
 *      request and strips every image forever. Inline vision just stops.
 *    • 0 or negative: the same total loss by arithmetic instead of by NaN.
 *    • Infinity: no bound at all — the pre-fix behaviour this exists to close.
 *  Exported for the unit test: `Infinity` and 30 MB are indistinguishable at
 *  the wire level without a >30 MB fixture, so that clause is pinned there. */
export function imagePayloadBudgetBytes(): number {
  const raw = Number(process.env.COMFYUI_MCP_OLLAMA_MAX_IMAGE_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_IMAGE_PAYLOAD_BUDGET_BYTES;
}

/** Render a byte budget for the note the MODEL reads. Sub-megabyte budgets stay
 *  in bytes: `Math.round(5000 / 1MB)` is 0, and a note claiming an "0 MB image
 *  limit" is worse than no number at all. */
function formatByteBudget(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${bytes} bytes`;
}

/**
 * The Ollama system prompt REPLACES the frontier panel prompt: that one is
 * thousands of tokens and instructs the agent to call dozens of tools BY NAME
 * (panel_query_graph, list_packs, …) that don't exist on this backend's 6-tool
 * router — a small model obeys it, hits "unknown tool", and gives up. This one
 * is short, router-shaped, and (deliberately, for local models) does NOT carry
 * the NSFW consent-gate flow — only the absolute hard limits.
 */
/**
 * Retraction appended to OLLAMA_SYSTEM_PROMPT when the panel router was NOT
 * registered for this session (the loopback panel MCP failed to bind, or this
 * backend could not connect to it).
 *
 * The prompt above opens with "You have exactly six tools" and names all three
 * panel_* routers. When `panelRouterAvailable()` is false only three of those six
 * exist, and a small local model told otherwise will call a router that is not
 * there — the same false capability claim the orchestrator retracts for the
 * frontier backends, arriving here by a different road because this adapter
 * deliberately ignores `deps.systemAppend`.
 *
 * Kept blunt and short on purpose: this prompt is written for small models, and the
 * surrounding file's own comment records what happens to them when a prompt names a
 * tool they cannot reach (they hit "unknown tool" and give up).
 *
 * States NO tool COUNT, deliberately. An earlier draft said "THREE tools, not six",
 * which is only true under COMFYUI_MCP_TOOL_MODE=compact — in full mode the headless
 * child registers its whole direct surface and buildModelTools advertises all of it,
 * so the correction would have been a second wrong number replacing the first. It
 * names the three tools that are GONE, which is what was actually observed, and
 * points the model at the list it was really handed.
 *
 * And it makes NO claim about the headless server, for the same reason. Two earlier
 * drafts said its tools were "unaffected" and that a restart would bring the canvas
 * back. Neither is observed here: connectTools() catches a failed headless connection
 * independently and leaves `comfy` null, so this prompt can be emitted with NOTHING
 * connected; and the tool set is fixed for the life of the session, so the panel
 * router cannot return within it — while a restart only helps if the bind succeeds
 * next time, which a still-occupied port will not. Retracting a false capability
 * claim and attaching two fresh unverified ones in its place is the same defect
 * wearing the fix's clothes.
 */
export function ollamaPanelRetraction(panelRouterAvailable: boolean): string {
  if (panelRouterAvailable) return "";
  return [
    "",
    "",
    "CORRECTION — THIS OVERRIDES THE TOOL LIST ABOVE:",
    "The live-canvas router did not start this session. panel_list_tools, panel_describe_tool and panel_call_tool DO NOT EXIST right now — do not call them, and never claim to have read or edited the user's canvas.",
    "That is ALL this tells you. It says nothing about the headless ComfyUI server, which is a separate connection that can succeed or fail on its own — so go by the tool list you were actually handed, not by any count named above. If it carries list_tools / describe_tool / call_tool, use them; if it carries nothing either, say so rather than guessing.",
    "The panel tools cannot come back during this session — the tool set was fixed when it started. If the user asks about the graph open in front of them, tell them the live-canvas tools failed to start and that you have no way to reach the canvas until the orchestrator is restarted. Do not promise that a restart will fix it: whether it does depends on why the bind failed, and a port that is still occupied will fail the same way again.",
  ].join("\n");
}

const OLLAMA_PROMPT_HEAD = [
  "You are the ComfyUI agent in a sidebar panel, driving the user's live ComfyUI graph and server. Answer in normal Markdown.",
  "",
];

/** Tool-surface paragraph for the COMPACT router (the default surface). */
const OLLAMA_PROMPT_TOOLS_COMPACT = [
  "You have exactly six tools:",
  '- list_tools / describe_tool / call_tool — the headless ComfyUI server (~200 capabilities: generate images/video/audio, models, custom nodes, queue, diagnostics). Flow: list_tools {"search": ...} → describe_tool {"name": ...} → call_tool {"name": ..., "args": {...}}.',
  "- panel_list_tools / panel_describe_tool / panel_call_tool — the user's LIVE canvas (read the graph, add/wire nodes, set widgets, run, screenshots, show media). Same flow.",
  "",
];

/**
 * Tool-surface paragraph when the comfyui child was spawned FULL (#788).
 *
 * This has to vary with the mode. The compact wording tells the model it "has
 * exactly six tools" and routes everything through call_tool — which is simply
 * FALSE once the child advertises its whole catalog directly, and a model that
 * believes it keeps calling a router that is no longer the way in. Auto-selecting
 * full while asserting the tools don't exist would make the new selection worse
 * than the old default, not better.
 *
 * The count is deliberately not stated: it is whatever the live catalog holds,
 * and #726 rewrites it.
 */
const OLLAMA_PROMPT_TOOLS_FULL = [
  "Your tools come in two groups:",
  "- The headless ComfyUI server's tools are advertised to you DIRECTLY, by name, with their schemas — generate images/video/audio, manage models and custom nodes, drive the queue, run diagnostics. Call them straight; there is no router to go through for those.",
  '- panel_list_tools / panel_describe_tool / panel_call_tool — the user\'s LIVE canvas (read the graph, add/wire nodes, set widgets, run, screenshots, show media). These ARE a router: panel_list_tools {"search": ...} → panel_describe_tool {"name": ...} → panel_call_tool {"name": ..., "args": {...}}.',
  "",
];

const OLLAMA_PROMPT_RULES = [
  "Rules:",
  "- Catalog entries are tool NAMES, not data. Finish every task by actually running tools; never invent results.",
  "- Describe a tool before its first call so you use the right parameters. If a call errors, read the error — it includes the expected schema — fix the args and retry.",
  "- To read the user's graph, ALWAYS start with panel_graph_outline (a compact text map) via panel_call_tool. For specifics use panel_query_graph — filter by types/where ('cfg>7'), traverse upstream_of/downstream_of, or read ONE node's exact detail with {ids:[id], fields:'detail'}. Its output is token-bounded, so it can never flood your context.",
  "- To EDIT the graph — add a node (e.g. a LoraLoader after a download), wire slots, set widgets, run — those are PANEL tools too: panel_call_tool with panel_add_node / panel_connect / panel_set_widget / panel_run. Do NOT search the headless list_tools catalog for graph editing; it is not there.",
  "- To see or show any generated image/video, run the panel_show_media tool via panel_call_tool.",
  "- Workflows with API nodes cost the user PAID credits; local-GPU workflows are free. Ask before anything that might spend credits.",
];

/** The built-in prompt for a given tool mode. `full` is reached only via #788's
 *  per-model auto-selection or an explicit override. */
export function ollamaSystemPrompt(mode: ToolMode = "compact"): string {
  return [
    ...OLLAMA_PROMPT_HEAD,
    ...(mode === "full" ? OLLAMA_PROMPT_TOOLS_FULL : OLLAMA_PROMPT_TOOLS_COMPACT),
    ...OLLAMA_PROMPT_RULES,
  ].join("\n");
}

/** The COMPACT prompt as a named export: it is the default surface, and the text
 *  the panel's prompt editor registers and can override. */
export const OLLAMA_SYSTEM_PROMPT = ollamaSystemPrompt("compact");

/**
 * Curated OpenRouter models that top the comfyui-mcp LLM Arena on the full tool
 * surface — surfaced at the TOP of the openai-mode picker so users don't have
 * to dig them out of OpenRouter's 300+ catalog. ToS-open where noted (these are
 * also the fine-tune teachers). The label carries context-window and tier hints
 * the picker shows verbatim; `context1m` marks the 1M-context models that get
 * the full tool surface + SOTA prompt with room to spare.
 */
export interface RecommendedModel {
  id: string;
  label: string;
  context1m?: boolean;
}
export const RECOMMENDED_OPENROUTER_MODELS: readonly RecommendedModel[] = [
  { id: "xiaomi/mimo-v2.5", label: "MiMo v2.5 (1M · SOTA · open)", context1m: true },
  { id: "minimax/minimax-m3.1-flash", label: "MiniMax M3.1 Flash (1M · open)", context1m: true },
  { id: "minimax/minimax-m3", label: "MiniMax M3 (1M · SOTA · open)", context1m: true },
  { id: "moonshotai/kimi-k2.5", label: "Kimi K2.5 (SOTA · open)" },
  { id: "z-ai/glm-5.1", label: "GLM 5.1 (SOTA · open)" },
  { id: "deepseek/deepseek-v4-pro", label: "DeepSeek v4 Pro (open)" },
];

function msgOf(err: unknown): string {
  return errorText(err);
}

/**
 * The `action` of a consolidated tool call, so a per-tool heuristic can be
 * scoped to ONE action of a tool whose other actions are unrelated (and, for
 * download_model, expensive). Returns undefined for a flat tool, a non-string
 * action, or arguments that do not parse — every caller must treat that as "not
 * this action" rather than guessing.
 *
 * Tolerates the string-encoded arguments some Ollama builds send, which is the
 * same reason the repeat-call key stringifies rather than reads them.
 */
function toolCallAction(args: unknown): string | undefined {
  return stringField(args, "action");
}

/**
 * Discovery-breaker key for one tool call, or undefined if this call is not a
 * catalog search.
 *
 * Keyed on `tool` + `action` for consolidated tools, and that is not
 * cosmetic: 0.50.0 slice 11 folded the HuggingFace search into
 * download_model action:"search", and the SAME tool name now also STARTS
 * MULTI-GB DOWNLOADS. Counting the bare name would answer a fourth
 * download_model {action:"download"} in one turn with a "SEARCH LIMIT"
 * refusal instead of downloading, and end the turn at eight — a fold
 * turning legitimate calls into refusals because the thing reading the
 * name was not updated with it (#839).
 *
 * 0.50.0 slice 12: `search_custom_nodes` SURVIVES the fold, but it now also
 * covers the retired pack-DETAILS lookup as action:"details" — and that name
 * was never counted here. Keying the bare name would start counting a call
 * that never counted, on the workflow that is CORRECT: search once, then
 * read `details` for three or four candidate packs. The fourth would be
 * answered with "STOP searching" while the model is doing exactly the right
 * thing, and at eight the turn breaks. Same #839 shape as the download_model
 * case above, so the same remedy: key the ACTION, and count only the
 * keyword search.
 *
 * `list_tools` / `panel_list_tools` are the remaining instance of that fold
 * (#2429). Compact mode's protocol is to enumerate them — including walking
 * `list_tools {category:…}` across the catalog headings — and the
 * exact-repeat breaker already catches a wedged identical call. Counting
 * the bare name treats that walk as the Civitai-hunt wedge: four categories
 * get "STOP searching", eight kill the turn with repeats still at 1–2
 * (every category is a distinct args blob). Count them only when the call
 * carries a non-empty `search`; that is the hunt this counter exists for.
 */
const DISCOVERY_SEARCH_ACTIONS = new Set([
  'download_model action:"search"',
  'search_custom_nodes action:"search"',
]);

export function discoveryCallKey(name: string, args: unknown): string | undefined {
  const action = toolCallAction(args);
  if (action !== undefined) {
    const keyed = `${name} action:"${action}"`;
    if (DISCOVERY_SEARCH_ACTIONS.has(keyed)) return keyed;
  }
  if (name === "list_tools" || name === "panel_list_tools") {
    return catalogHasSearch(args) ? name : undefined;
  }
  return undefined;
}

function catalogHasSearch(args: unknown): boolean {
  const search = stringField(args, "search");
  return search !== undefined && search.trim().length > 0;
}

function stringField(args: unknown, key: "action" | "search"): string | undefined {
  let obj: unknown = args;
  if (typeof args === "string") {
    try {
      obj = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== "object") return undefined;
  const value = key === "action"
    ? (obj as { action?: unknown }).action
    : (obj as { search?: unknown }).search;
  return typeof value === "string" ? value : undefined;
}

/** Per-turn exact-repeat record: count plus the first dispatch's payload and its error flag. */
export type RepeatCallRecord = { count: number; result?: string; isError?: boolean };

/**
 * #2430 — answer a blocked identical tool call.
 *
 * The previous path returned `isError: true` and a corrective string that
 * told the model to "use the earlier result" while carrying none of it.
 * Small models then invent plausible numbers (observed on
 * artokun/gemma4-comfyui-mcp:12b: 24.1 GB VRAM vs the real 31.84 GB).
 *
 * When the first dispatch's payload is on the record, replay it so the
 * model sees data, not a failure to recover from. The replay carries the
 * first dispatch's own `isError` (#3201): a call that failed once and was
 * never run again is still a failure, and its end event must say so.
 * The tool is still not re-executed; `maxRepeats` still drives the loop
 * breaker. The no-payload fallback keeps the old nudge so a repeat before
 * anything was stored does not pretend there is data.
 */
export function blockedRepeatResult(
  name: string,
  priorResult: string | undefined,
  priorIsError = false,
): { text: string; isError: boolean } {
  if (priorResult !== undefined) {
    return {
      text:
        `(cached — identical call already made this turn, result unchanged)\n\n${priorResult}`,
      isError: priorIsError,
    };
  }
  return {
    text:
      `REPEAT CALL BLOCKED: you already called ${name} with these exact arguments this turn — the result has not changed. ` +
      `Do not call it again. Use the earlier result, or try DIFFERENT arguments or a different tool. ` +
      `Model families like krea2 / qwen-image-edit / wan / ltxv are installer PACKS, not tools: call_tool {"name":"list_packs"} to find them, then load one. ` +
      `If you are stuck, tell the user what you found and ask how to proceed.`,
    isError: true,
  };
}

function textOf(result: McpCallResult): string {
  return (result.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

function toolReply(result: McpCallResult): ToolReply {
  const reply: ToolReply = { text: textOf(result), isError: !!result.isError };
  if (!reply.isError) {
    for (const part of result.content ?? []) {
      if (part.type === "image") (reply.imageData ??= []).push(typeof part.data === "string" ? part.data : "");
    }
  }
  return reply;
}

function firstSentence(text: string, maxLen = 160): string {
  const line = (text.split(/(?<=\.)\s+/, 1)[0] ?? text).replace(/\s+/g, " ").trim();
  return line.length <= maxLen ? line : `${line.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * #1937 — undo ChatGPT's `multi_tool_use.parallel` payload wrapper on a call that
 * named its tool DIRECTLY (no router envelope to hold the alias).
 *
 * The wrapper names each recipient's payload `parameters`, and after the first
 * call in a batch the model copies that key inward. `panel_call_tool` can absorb
 * that as an alias for `args` because the payload is a field of the envelope; a
 * bare-name call has no envelope, so `{parameters: {...}}` IS the whole argument
 * object and reaches the tool's own schema — where panel_* tools are `.strict()`
 * (#754) and answer with an unrecognized key plus every required field missing.
 * That is #1824's defect at the one call site its fix could not reach.
 *
 * Deliberately narrow, because the cost of over-reaching is deleting a real
 * argument rather than surfacing a confusing error:
 *  - the payload's ONLY key must be `parameters` — a wrapper key beside real
 *    fields is a call the model mostly spelled right, and unwrapping would throw
 *    those siblings away;
 *  - its value must be a plain object, never an array or scalar;
 *  - the target tool must not declare `parameters` itself. No tool in either
 *    surface does today (only `panel_add_mcp` claims one of these names, `args`,
 *    which this never touches), so the check is a latch against a future one.
 * Anything else passes through untouched and lets the tool's schema speak.
 */
function unwrapParametersWrapper(
  args: Record<string, unknown>,
  inputSchema: unknown,
): Record<string, unknown> {
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== "parameters") return args;
  const inner = args.parameters;
  if (inner === null || typeof inner !== "object" || Array.isArray(inner)) return args;
  const props = (inputSchema as { properties?: Record<string, unknown> } | null | undefined)?.properties;
  if (props && Object.prototype.hasOwnProperty.call(props, "parameters")) return args;
  return inner as Record<string, unknown>;
}

const PANEL_ROUTER_NAMES: ReadonlySet<string> = new Set([
  "panel_list_tools",
  "panel_describe_tool",
  "panel_call_tool",
]);

function isPanelRouterName(name: string): boolean {
  return PANEL_ROUTER_NAMES.has(name);
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function stringArg(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v.trim() : "";
}

/**
 * Envelope keys that name the inner tool; leftover keys are that tool's args.
 *
 * `undefined` means the envelope carried an args value that is NOT an argument
 * object — a string, an array, a number. The keyed branch at the call site already
 * refuses that shape via `asPlainObject`; this path returned it as `unknown` and
 * handed it on, so the two halves of the same decision disagreed. Same treatment
 * for both now.
 */
function payloadMinusNameKeys(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  if ("args" in obj || "arguments" in obj || "parameters" in obj) {
    const supplied = obj.args ?? obj.arguments ?? obj.parameters;
    if (supplied === undefined || supplied === null) return {};
    return asPlainObject(supplied);
  }
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "name" || k === "tool_name" || k === "tool") continue;
    rest[k] = v;
  }
  return rest;
}

/**
 * #2717 — when `panel_call_tool` is named as its own inner tool, recover a
 * unique real panel tool from name-shaped keys (`tool_name` / `tool` / nested
 * `name`) or a unique panel-tool-named key. Several inner names, a router name,
 * an unknown name, or a non-object keyed payload stay refused.
 */
function recoverPanelRouterSelfCall(
  outer: Record<string, unknown>,
  inner: unknown,
  nested: Record<string, unknown> | undefined,
  isPanelTool: (name: string) => boolean,
): { kind: "unwrap"; wanted: string; inner: unknown } | { kind: "refuse"; hint: string; ambiguous: string } {
  const names: string[] = [];
  const push = (v: string): void => {
    if (v && !isPanelRouterName(v)) names.push(v);
  };
  push(stringArg(outer, "tool_name"));
  push(stringArg(outer, "tool"));
  if (typeof inner === "string" && !nested) push(inner.trim());
  if (nested) {
    push(stringArg(nested, "name"));
    push(stringArg(nested, "tool_name"));
    push(stringArg(nested, "tool"));
    const keyHits = Object.keys(nested).filter((k) => isPanelTool(k) && !isPanelRouterName(k));
    for (const k of keyHits) push(k);
  }
  const unique = [...new Set(names)];
  if (unique.length > 1) {
    return { kind: "refuse", hint: "", ambiguous: unique.join(", ") };
  }
  const candidate = unique[0] ?? "";
  if (!candidate || !isPanelTool(candidate)) {
    return { kind: "refuse", hint: "", ambiguous: "" };
  }
  if (nested && Object.prototype.hasOwnProperty.call(nested, candidate)) {
    const keyed = nested[candidate];
    const keyedObj = asPlainObject(keyed);
    if (keyed !== undefined && keyedObj === undefined) {
      return { kind: "refuse", hint: candidate, ambiguous: "" };
    }
    if (keyedObj) return { kind: "unwrap", wanted: candidate, inner: keyedObj };
  }
  if (nested) {
    const stripped = payloadMinusNameKeys(nested);
    if (!stripped) return { kind: "refuse", hint: candidate, ambiguous: "" };
    return { kind: "unwrap", wanted: candidate, inner: stripped };
  }
  if (typeof inner === "string" && inner.trim() === candidate) {
    return { kind: "unwrap", wanted: candidate, inner: {} };
  }
  return { kind: "unwrap", wanted: candidate, inner };
}

/** Does this id look like a model this backend can run? PanelAgent
 *  unconditionally passes the panel's Claude model as opts.model — this guard
 *  keeps the configured model in charge unless the panel explicitly picked one
 *  of ours. Ollama tags carry a ":" (qwen3:4b); hosted OpenAI-compatible slugs
 *  carry a "/" vendor prefix (deepseek/deepseek-v3.2, anthropic/claude-…).
 *  Mirrors gemini-backend's isGeminiModel. */
export function isOllamaModel(id: string): boolean {
  // `gpt-oss:120b` is an Ollama tag for a LOCAL model, not a hosted OpenAI one,
  // and #788 names it as a model that auto-selects the full tool surface. The
  // blanket ^gpt exclusion refused to switch to it: the panel would show the new
  // model while the backend kept running the old one and its tool surface -
  // wrong-model confusion exactly where model-keyed selection is the promise.
  return (id.includes(":") || id.includes("/")) && !isHostedFrontierModel(id);
}

/** The hosted families PanelAgent may pass through unconditionally. This is the
 *  ONLY thing the model-id guards are really defending against. */
function isHostedFrontierModel(id: string): boolean {
  return /^claude|^gemini/i.test(id) || (/^gpt/i.test(id) && !/^gpt-oss/i.test(id));
}

/**
 * Will THIS backend instance take `id` as its model?
 *
 * The shape rules above are an Ollama-tag heuristic, and they are wrong for the
 * OpenAI-compatible dialect: that picker is populated from the endpoint's OWN
 * `/models` catalog, which returns whatever the server calls its models -
 * LM Studio's `local-model-70b` has neither a colon nor a slash. Rejecting those
 * meant a live switch was silently ignored while PanelAgent recorded and
 * displayed the new model: the next turn ran the OLD model on the OLD tool
 * surface, which is exactly the wrong-model confusion #788's model-keyed
 * selection exists to prevent.
 *
 * The one thing worth guarding stays guarded on both dialects: PanelAgent passes
 * the panel's Claude model into every backend, and that must never be adopted.
 */
export function acceptsModelId(id: string, api: "ollama" | "openai"): boolean {
  if (!id.trim()) return false;
  if (isHostedFrontierModel(id) || parseClaudeModel(id)) return false; // "opus" too
  // Native Ollama: a real tag always carries a ":" or an org "/" prefix, and the
  // heuristic is what keeps a stray bare word from being adopted as a model.
  if (api === "ollama") return id.includes(":") || id.includes("/");
  // OpenAI-compatible: the id came from this endpoint's own catalog.
  return true;
}

/** Why a session has 0 comfyui tools. Compact mode still yields 3, so 0 is never
 *  a valid working surface — the ready line must name one of these (#2428). */
export type OllamaZeroToolCause = "never-connected" | "empty-catalog";

export function ollamaZeroToolCause(
  comfy: McpToolClient | null,
  comfyToolCount: number,
): OllamaZeroToolCause | null {
  if (comfyToolCount > 0) return null;
  return comfy ? "empty-catalog" : "never-connected";
}

export function ollamaZeroToolCauseMessage(
  cause: OllamaZeroToolCause,
  surface: "comfyui" | "panel",
): string {
  if (cause === "empty-catalog") {
    return surface === "comfyui"
      ? "[ollama-backend] the comfyui MCP client connected but enumerated 0 tools (cause: empty-catalog)"
      : "[ollama-backend] the panel MCP client connected but enumerated 0 tools (cause: empty-catalog)";
  }
  return surface === "comfyui"
    ? "[ollama-backend] the comfyui MCP client was never connected — this session has NO comfyui tools (cause: never-connected)"
    : "[ollama-backend] the panel MCP client was never connected — this session has NO live-canvas tools (cause: never-connected)";
}

export function ollamaToolSurfaceRecoveredMessage(
  from: { comfy: number; panel: number },
  to: { comfy: number; panel: number },
): string {
  return `[ollama-backend] tool surface recovered: ${from.comfy} comfyui tools, ${from.panel} panel tools → ${to.comfy} comfyui tools, ${to.panel} panel tools`;
}

/** Last (comfy, panel) counts this process announced. A later instance that
 *  gains tools after a 0/0 announcement must say so — that is the silent
 *  recovery in #2428. */
let lastAnnouncedOllamaToolSurface: { comfy: number; panel: number } | null = null;

export function __resetOllamaToolSurfaceAnnouncementForTests(): void {
  lastAnnouncedOllamaToolSurface = null;
}

function logOllamaToolSurfaceRecovery(comfy: number, panel: number): void {
  const prev = lastAnnouncedOllamaToolSurface;
  if (!prev || prev.comfy !== 0 || prev.panel !== 0) return;
  if (comfy === 0 && panel === 0) return;
  logger.info(ollamaToolSurfaceRecoveredMessage(prev, { comfy, panel }));
}

function rememberOllamaToolSurface(comfy: number, panel: number): void {
  lastAnnouncedOllamaToolSurface = { comfy, panel };
}

export class OllamaBackend implements AgentBackend {
  readonly id: BackendId;
  readonly capabilities = OLLAMA_CAPABILITIES;
  protected deps: OllamaBackendDeps;
  /** Durable transcripts, so a `resume` on a NEW instance restores the conversation
   *  and not just its id. Null = persistence off (see TurnHistoryStore.open). */
  protected readonly historyStore: TurnHistoryStore | null;
  protected host: string;
  protected model: string;
  protected disposed = false;
  protected prepared = false;
  /** In-flight turn abort — interrupt() aborts the current fetch/loop. */
  protected turnAbort: AbortController | null = null;
  protected comfy: McpToolClient | null = null;
  protected panel: McpToolClient | null = null;
  /** comfyui compact meta-tool defs (from tools/list) — handed to the model verbatim. */
  protected comfyTools: McpToolInfo[] = [];
  /** panel_* tool list (full defs stay HERE; the model gets 3 meta-tools). */
  protected panelTools: McpToolInfo[] = [];
  /** Conversation history for the live session (Ollama is stateless per request). */
  private history: ChatMessage[] = [];
  /** Full text of every message compaction stubbed, by handle (h1, h2, …).
   *  Lives exactly as long as `history` does: it is reset wherever history is,
   *  so a handle can never resolve to a message from another conversation. */
  private historyArchive = new Map<string, { role: ChatMessage["role"]; toolName?: string; content: string }>();
  private historyArchiveSeq = 0;
  private sessionId: string | null = null;
  /** Set when a `resume` found no transcript to restore; the next user message
   *  carries the notice, so the model never believes it remembers what it does not. */
  private unrestoredResume: string | null = null;

  /** Wire dialect (see OllamaBackendDeps.api). */
  protected api: "ollama" | "openai";
  protected apiKey: OllamaBackendDeps["apiKey"];
  /** The tool-mode decision the comfyui child was ACTUALLY spawned with (#788),
   *  kept so the active mode and its REASON are visible rather than inferred.
   *  Never updated speculatively: it must always describe the live surface, so a
   *  model switch only rewrites it once the child has really been respawned. */
  protected toolModeDecision: ToolModeDecision | null = null;
  /** The comfyui child's spawn-spec env, retained so a live model switch can
   *  re-decide the tool mode against the same caller-level pins (#788). */
  protected comfySpecEnv: Record<string, string> | undefined;

  constructor(deps: OllamaBackendDeps = {}) {
    this.deps = deps;
    this.historyStore = TurnHistoryStore.open(deps.historyDir ? { dir: deps.historyDir } : {});
    this.id = deps.backendId ?? "ollama";
    this.api = deps.api ?? "ollama";
    this.apiKey = deps.apiKey;
    this.host = (deps.host ?? ollamaAddress()).replace(/\/$/, "");
    if (this.api === "ollama") this.host = nativeAddress(this.host);
    this.model = deps.model ?? DEFAULT_MODEL;
  }

  protected setOpenAiAuth(host: string, apiKey: string): void {
    this.api = "openai";
    this.host = host.replace(/\/$/, "");
    this.apiKey = apiKey;
  }

  /** 401 and 403 are about the key, where each server has its own under API Keys. */
  private checkKey(status: number): void {
    if (!this.deps.keyPerServer || (status !== 401 && status !== 403)) return;
    throw new ServerKeyError({ address: this.host, refused: !!this.authHeaders().authorization });
  }

  protected authHeaders(): Record<string, string> {
    const key = typeof this.apiKey === "function" ? this.apiKey() : this.apiKey;
    return key ? { authorization: `Bearer ${key}` } : {};
  }

  /**
   * This backend's default sampling temperature, or `undefined` to send none
   * and let the endpoint choose (#2535).
   *
   * Base default is 0 — the tool-precision recipe used everywhere else. Hosted
   * OpenAI-compatible endpoints may REFUSE it: Kimi's K3 answers
   * `400 invalid temperature: only 1 is allowed for this model`, which made that
   * backend unusable. Overriding per backend is what keeps that from being
   * settled by the shared COMFYUI_MCP_OLLAMA_TEMPERATURE knob, which is global
   * and would trade one backend's breakage for local Ollama's tool precision.
   */
  protected defaultTemperature(): number | undefined {
    return 0;
  }

  /** The `temperature` field to spread into a chat body, or nothing at all. */
  private temperatureField(): { temperature?: number } {
    const override = process.env.COMFYUI_MCP_OLLAMA_TEMPERATURE?.trim();
    if (override) {
      const n = Number(override);
      // A non-numeric override must not become `temperature: NaN`, which
      // serialises to null and is rejected by strict endpoints.
      if (Number.isFinite(n)) return { temperature: n };
    }
    const fallback = this.defaultTemperature();
    return fallback === undefined ? {} : { temperature: fallback };
  }

  /** True for our fine-tuned ladder (artokun/gemma4-comfyui-mcp:*), whose
   *  Ollama tags bake num_ctx 65536 into the Modelfile. */
  private isFinetune(): boolean {
    return this.model.includes("gemma4-comfyui-mcp");
  }

  /** Custom endpoints do not expose a standard context-length discovery API.
   * Resolve the panel setting, then the dedicated env key, then the legacy key.
   * Read canonical dotenv fresh to recover from blank inherited/stale values. */
  private customContextWindow(): { tokens: number; source: string } {
    const valid = (value: unknown): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 2048;
    if (valid(this.deps.numCtx)) return { tokens: this.deps.numCtx, source: "constructor" };
    const setting = this.deps.contextSetting?.();
    if (valid(setting)) return { tokens: setting, source: "custom panel setting" };
    for (const key of ["COMFYUI_MCP_CUSTOM_NUM_CTX", "COMFYUI_MCP_OLLAMA_NUM_CTX"]) {
      const raw = freshEnvValue(key)?.trim();
      const tokens = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (valid(tokens)) return { tokens, source: key };
    }
    return { tokens: FALLBACK_NUM_CTX, source: "fallback" };
  }

  private lastCustomContextLog: string | undefined;

  /** num_ctx to SEND (0 = omit and let the Modelfile govern). Precedence:
   *  deps.numCtx → the panel's Context window setting (unless "auto") →
   *  COMFYUI_MCP_OLLAMA_NUM_CTX env → auto. Auto is the model's native window
   *  capped at AUTO_NUM_CTX_CAP, except our fine-tune, which omits num_ctx so
   *  its baked 65536 governs (a blanket 16384 once clamped it and truncated
   *  conversations mid-flight). Every explicit size is clamped to the native
   *  window when known: tokens past what the model was trained on buy nothing
   *  but KV cache. */
  private effectiveNumCtx(): number {
    if (this.api === "openai" && this.deps.customContext) {
      const { tokens, source } = this.customContextWindow();
      const diagnostic = `history context window ${tokens} tokens (source: ${source})`;
      if (diagnostic !== this.lastCustomContextLog) {
        logger.info(`[ollama-backend] custom endpoint ${diagnostic}`);
        this.lastCustomContextLog = diagnostic;
      }
      return tokens;
    }
    if (this.deps.numCtx) return this.deps.numCtx;
    const native = this.nativeCtx?.model === this.model ? this.nativeCtx.tokens : null;
    const clamp = (n: number) => (native ? Math.min(n, native) : n);
    const setting = this.deps.contextSetting?.();
    if (typeof setting === "number") return clamp(setting);
    if (setting === "max" && native) return native;
    const envCtx = Number(process.env.COMFYUI_MCP_OLLAMA_NUM_CTX) || 0;
    if (envCtx > 0) return clamp(envCtx);
    if (this.isFinetune()) return 0;
    return native ? Math.min(native, AUTO_NUM_CTX_CAP) : FALLBACK_NUM_CTX;
  }

  /** Native window of the active model, from /api/show. Cached per model
   *  name; a failed read is not cached, so the next turn retries. */
  private nativeCtx: { model: string; tokens: number } | null = null;
  /** Model whose failed read was already logged, so retries stay quiet. */
  private nativeCtxWarnedFor: string | null = null;

  /** Read the active model's native context length once per model. Only the
   *  Ollama dialect has /api/show; an OpenAI-compatible host keeps the
   *  fallback window. Never throws: an unknown window just means no clamp. */
  protected async refreshNativeContext(): Promise<void> {
    if (this.api !== "ollama" || this.nativeCtx?.model === this.model) return;
    const model = this.model;
    const warn = (msg: string) => {
      if (this.nativeCtxWarnedFor === model) return;
      this.nativeCtxWarnedFor = model;
      logger.warn(`[ollama-backend] ${msg} — native context unknown, using ${this.effectiveNumCtx() || "the Modelfile's window"}`);
    };
    try {
      const res = await fetch(`${this.host}/api/show`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        warn(`/api/show for ${model} returned http ${res.status}`);
        return;
      }
      const tokens = nativeContextFromModelInfo(((await res.json()) as { model_info?: unknown }).model_info);
      if (!tokens) {
        warn(`/api/show for ${model} reported no context_length`);
        return;
      }
      if (this.model !== model) return; // switched mid-probe; the next turn re-reads
      this.nativeCtx = { model, tokens };
      const sent = this.effectiveNumCtx();
      logger.info(
        `[ollama-backend] ${model}: native context ${tokens} tokens; using ${sent || "the Modelfile's window"}`,
      );
    } catch (err) {
      warn(`/api/show context probe failed for ${model}: ${msgOf(err)}`);
    }
  }

  /** The context window actually in effect (for pressure warnings): the sent
   *  num_ctx, or the fine-tune's baked 65536 when we omit it. */
  private contextWindow(): number {
    return this.effectiveNumCtx() || 65536;
  }

  /** Sampling options for /api/chat. The fine-tune tags bake `temperature 0`
   *  into their Modelfile — fully greedy decoding, which on a small model is
   *  the classic repetition-loop trap ("goes in circles" — Discord #help), and
   *  contradicts the Gemma team's recommended sampling (temp 1.0, top_k 64,
   *  top_p 0.95). Request options override the Modelfile, so we send explicit
   *  sampling for the fine-tune (env-overridable for experiments); stock
   *  models keep their own tuned defaults unless the env says otherwise. */
  private samplingOptions(): Record<string, number> {
    const envNum = (name: string): number | null => {
      const raw = process.env[name];
      if (raw === undefined || raw === "") return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };
    const t = envNum("COMFYUI_MCP_OLLAMA_TEMPERATURE");
    const k = envNum("COMFYUI_MCP_OLLAMA_TOP_K");
    const p = envNum("COMFYUI_MCP_OLLAMA_TOP_P");
    const out: Record<string, number> = {};
    if (t !== null) out.temperature = t;
    if (k !== null) out.top_k = k;
    if (p !== null) out.top_p = p;
    if (Object.keys(out).length) return out;
    // Fine-tune default: un-bake the Modelfile's temperature 0.
    return this.isFinetune() ? { temperature: 1.0, top_k: 64, top_p: 0.95 } : {};
  }

  async prepare(): Promise<void> {
    if (this.disposed) throw new Error("ollama backend is closed.");
    if (this.prepared) return;
    let version = "?";
    if (!this.host) throw new Error(NO_ADDRESS);
    try {
      if (this.api === "openai") {
        const res = await fetch(`${this.host}/models`, {
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(5000),
        });
        this.checkKey(res.status);
        if (!res.ok) throw new Error(`http ${res.status}`);
        version = "openai-compatible";
      } else {
        const res = await fetch(`${this.host}/api/version`, { signal: AbortSignal.timeout(3000) });
        this.checkKey(res.status);
        if (!res.ok) throw new Error(`http ${res.status}`);
        version = ((await res.json()) as { version?: string }).version ?? "?";
      }
    } catch (err) {
      if (err instanceof ServerKeyError) throw err;
      throw new Error(
        this.api === "openai"
          ? `The OpenAI-compatible endpoint at ${this.host} is not reachable or rejected the key (${msgOf(err)}).`
          : remoteServerName(this.host)
          ? `Ollama is not reachable at ${this.host} (${msgOf(err)}). Check that it is running there and allows other computers, or pick another model.`
          : `Ollama is not reachable at ${this.host} (${msgOf(err)}). Start it with \`ollama serve\` (install: https://ollama.com/download), then \`ollama pull ${this.model}\` — our gemma4 fine-tuned on the comfyui-mcp tool suite (free, runs locally; \`:e2b\` fits ~2 GB VRAM, \`:e4b\` ~3.5 GB, \`:12b\` ~8 GB).`,
      );
    }
    const auto = await this.deps.autoModel?.();
    if (typeof auto === "object") throw new NeedsModelError(auto);
    if (auto) this.model = auto;
    await this.connectTools();
    this.prepared = true;
    this.announcePreparedToolSurface(version);
  }

  protected async connectTools(): Promise<void> {
    if (this.deps.connectToolClients) {
      const { comfyui, panel } = await this.deps.connectToolClients();
      this.comfy = comfyui ?? null;
      this.panel = panel ?? null;
    } else if (this.deps.mcpServers) {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      for (const [name, spec] of Object.entries(this.deps.mcpServers)) {
        try {
          const client = new Client({ name: `ollama-backend-${name}`, version: "0.0.0" });
          if (spec.transport === "stdio") {
            // #788 — record WHY this surface is what it is, so the ready line can
            // say it. "compact was applied" and "compact was applied because of
            // the model" are different facts and the user is owed the second one.
            this.comfySpecEnv = spec.env;
            const decision = comfyuiSpawnToolMode(spec.env, process.env, this.model);
            const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
            await client.connect(
              new StdioClientTransport({
                command: spec.command,
                args: spec.args ?? [],
                env: comfyuiSpawnEnv(spec.env, process.env, this.model),
              }),
            );
            // A single narrowing to the slice this backend uses: the SDK Client's
            // callTool can also resolve to the legacy `{ toolResult }` shape, which
            // is what keeps it from being assignable to McpToolClient outright.
            this.comfy = client as McpToolClient;
            // Recorded ONLY once the child is really up. This catch swallows
            // connect failures, so setting it earlier would leave a decision
            // describing a surface that does not exist — and reconcile would
            // then see "already in the right mode" and never retry the spawn.
            this.toolModeDecision = decision;
          } else {
            const { StreamableHTTPClientTransport } = await import(
              "@modelcontextprotocol/sdk/client/streamableHttp.js"
            );
            await client.connect(new StreamableHTTPClientTransport(new URL(spec.url)));
            this.panel = client as McpToolClient;
          }
        } catch (err) {
          logger.warn(`[ollama-backend] could not connect MCP server '${name}': ${msgOf(err)}`);
        }
      }
    }
    // A client that CONNECTED can still fail to enumerate. Leaving `comfy` and
    // the tool-mode decision in place with an empty catalog would report a
    // surface the model does not actually have, and reconcile would read it as
    // live-and-matching and never retry the spawn. Tear it down instead.
    try {
      if (this.comfy) this.comfyTools = (await this.comfy.listTools()).tools;
    } catch (err) {
      logger.warn(`[ollama-backend] comfyui tool listing failed: ${msgOf(err)} — dropping the tool surface`);
      await this.comfy?.close().catch(() => {});
      this.comfy = null;
      this.comfyTools = [];
      this.clearToolModeDecision();
    }
    try {
      if (this.panel) this.panelTools = (await this.panel.listTools()).tools;
    } catch (err) {
      logger.warn(`[ollama-backend] panel tool listing failed: ${msgOf(err)} — dropping the panel surface`);
      await this.panel?.close().catch(() => {});
      this.panel = null;
      this.panelTools = [];
    }
    // Connect failures and listing failures already warn. The never-connected
    // path does not throw, so without this a 0/0 ready had no cause at all (#2428).
    this.warnIfToolClientsMissing();
    logOllamaToolSurfaceRecovery(this.comfyTools.length, this.panelTools.length);
    rememberOllamaToolSurface(this.comfyTools.length, this.panelTools.length);
  }

  /** Name the missing surface instead of letting 0/0 look like a healthy ready. */
  private warnIfToolClientsMissing(): void {
    if (!this.comfy) {
      logger.warn(ollamaZeroToolCauseMessage("never-connected", "comfyui"));
    } else if (this.comfyTools.length === 0) {
      logger.warn(ollamaZeroToolCauseMessage("empty-catalog", "comfyui"));
    }
    if (!this.panel) {
      if (this.deps.mcpServers?.panel) {
        logger.warn(ollamaZeroToolCauseMessage("never-connected", "panel"));
      }
    } else if (this.panelTools.length === 0) {
      logger.warn(ollamaZeroToolCauseMessage("empty-catalog", "panel"));
    }
  }

  /** 0 comfyui tools is never a valid working state (compact still yields 3).
   *  Emit that at WARN with `degraded` + a named cause so it is greppable. */
  private announcePreparedToolSurface(version: string): void {
    const comfy = this.comfyTools.length;
    const panel = this.panelTools.length;
    if (this.api === "openai" && this.deps.customContext) this.contextWindow();
    const summary =
      `${this.api === "openai" ? `openai-compatible @ ${this.host}` : `ollama ${version}`}, model ${this.model}, ${comfy} comfyui tools, ${panel} panel tools behind the router` +
      (this.toolModeDecision ? ` — ${this.toolModeDecision.explain}` : "");
    const cause = ollamaZeroToolCause(this.comfy, comfy);
    if (cause) {
      logger.warn(`[ollama-backend] degraded (${summary}) — cause: ${cause}`);
    } else {
      logger.info(`[ollama-backend] ready (${summary})`);
    }
  }

  /** Whether the three panel_* router tools were actually registered for this
   *  session. ONE predicate, consulted by both the tool-def builder and the system
   *  prompt, so the prompt can never promise a router the surface does not carry —
   *  the two drifting apart is precisely the bug this exists to prevent. */
  protected panelRouterAvailable(): boolean {
    return this.panel !== null && this.panelTools.length > 0;
  }

  /** The six OpenAI-style tool defs the model sees (three, when the panel router
   *  is unavailable — see panelRouterAvailable). */
  protected buildModelTools(): Array<Record<string, unknown>> {
    const defs: Array<Record<string, unknown>> = [];
    for (const t of this.comfyTools) {
      defs.push({
        type: "function",
        function: { name: t.name, description: t.description ?? "", parameters: t.inputSchema ?? { type: "object", properties: {} } },
      });
    }
    if (this.panelRouterAvailable()) {
      defs.push(
        {
          type: "function",
          function: {
            name: "panel_list_tools",
            description:
              "List the live-canvas panel tools (the user's open ComfyUI graph): names + one-line summaries. Use panel_describe_tool then panel_call_tool to run one.",
            parameters: {
              type: "object",
              properties: { search: { type: "string", description: "Case-insensitive substring filter." } },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "panel_describe_tool",
            description: "Full description and JSON Schema for one panel tool.",
            parameters: {
              type: "object",
              properties: { name: { type: "string", description: "Exact panel tool name." } },
              required: ["name"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "panel_call_tool",
            description: "Run a panel tool by name with args matching its panel_describe_tool schema.",
            parameters: {
              type: "object",
              properties: {
                name: {
                  type: "string",
                  description:
                    "Inner panel tool to run (e.g. panel_graph_outline). Never panel_call_tool / panel_list_tools / panel_describe_tool — those are this router.",
                },
                args: { description: "The inner tool's parameters as an object (JSON-encoded string also accepted)." },
              },
              required: ["name"],
            },
          },
        },
      );
    }
    if (this.historyArchive.size > 0) {
      defs.push({
        type: "function",
        function: {
          name: HISTORY_RECALL_TOOL,
          description:
            "Read back the full text of an earlier message that was compacted out of your context to save space. Compacted messages say 'archived as h<N>'; pass that id.",
          parameters: {
            type: "object",
            properties: { id: { type: "string", description: "The archive handle, e.g. h3." } },
            required: ["id"],
          },
        },
      });
    }
    return defs;
  }

  /** Keep image blocks separate from display text and the repeat-call cache. */
  protected async dispatch(name: string, rawArgs: Record<string, unknown> | string): Promise<ToolReply> {
    let args: Record<string, unknown> = {};
    if (typeof rawArgs === "string") {
      try {
        args = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
      } catch {
        return { text: `arguments were not valid JSON: ${rawArgs.slice(0, 200)}`, isError: true };
      }
    } else if (rawArgs && typeof rawArgs === "object") {
      args = rawArgs;
    }

    try {
      if (name === HISTORY_RECALL_TOOL && this.historyArchive.size > 0) return this.recallArchived(args);
      const comfyTool = this.comfyTools.find((t) => t.name === name);
      if (comfyTool) {
        if (!this.comfy) return { text: "comfyui tools are unavailable in this session.", isError: true };
        const res = await this.comfy.callTool({ name, arguments: unwrapParametersWrapper(args, comfyTool.inputSchema) });
        return toolReply(res);
      }
      if (name === "panel_list_tools") {
        const search = typeof args.search === "string" ? args.search.toLowerCase() : "";
        const matching = search
          ? this.panelTools.filter(
              (t) => t.name.toLowerCase().includes(search) || (t.description ?? "").toLowerCase().includes(search),
            )
          : this.panelTools;
        if (!matching.length) return { text: `No panel tools matched '${search}'. Call panel_list_tools with no filter to see all ${this.panelTools.length}.`, isError: false };
        const lines = matching.map((t) => `- ${t.name}: ${firstSentence(t.description ?? "")}`);
        return {
          text: `Live-canvas panel tools — ${matching.length} of ${this.panelTools.length}. Next: panel_describe_tool {"name": ...} then panel_call_tool.\n${lines.join("\n")}`,
          isError: false,
        };
      }
      if (name === "panel_describe_tool") {
        const wanted = typeof args.name === "string" ? args.name : "";
        const tool = this.panelTools.find((t) => t.name === wanted);
        if (!tool) {
          const close = this.panelTools.filter((t) => t.name.includes(wanted)).slice(0, 5).map((t) => t.name);
          return { text: `Unknown panel tool '${wanted}'.${close.length ? ` Did you mean: ${close.join(", ")}?` : ""} Use panel_list_tools.`, isError: true };
        }
        return {
          text: `# ${tool.name}\n\n${tool.description ?? ""}\n\nParameters (JSON Schema):\n${JSON.stringify(tool.inputSchema ?? {}, null, 1)}\n\nRun it with: panel_call_tool {"name": "${tool.name}", "args": {...}}`,
          isError: false,
        };
      }
      if (name === "panel_call_tool") {
        if (!this.panel) return { text: "panel tools are unavailable in this session.", isError: true };
        let wanted =
          typeof args.name === "string"
            ? args.name
            : typeof args.tool_name === "string"
              ? args.tool_name
              : typeof args.tool === "string"
                ? args.tool
                : "";
        // #1937 — `parameters` is the THIRD accepted spelling of the payload, for
        // the same reason #1824 added it to the headless `call_tool`: ChatGPT's
        // multi_tool_use.parallel names each recipient's payload `parameters`, and
        // after the first call in a batch the model copies that key inward. With
        // only `args ?? arguments` here the real payload was dropped and the panel
        // tool ran with `{}` — surfacing as `MCP error -32602: Input validation
        // error … received undefined at node_id`, an error about arguments the
        // model had in fact written, one key away. `args` still wins a collision.
        let inner: unknown = args.args ?? args.arguments ?? args.parameters ?? {};
        // #1297 / #2717 — ROUTER SELF-NESTING: a malformed call wraps the real
        // invocation in a second router envelope, or names this router as `name`
        // while the inner panel tool sits on `tool` / `tool_name` / a nested key.
        // Peek one envelope deep: a unique real panel tool is unwrapped and run;
        // several names, a router name, or an unknown name refuse with the
        // correct shape (and name the inner tool when it is unique). ONE level
        // only — a deeper nest fails closed through the same refusal.
        let unwrapped = false;
        if (isPanelRouterName(wanted)) {
          let peek: unknown = inner;
          if (typeof peek === "string") {
            try {
              peek = peek.trim() ? JSON.parse(peek) : {};
            } catch {
              // Not parseable JSON — cannot be a nested envelope, so fall through
              // to the self-call refusal below rather than guessing.
              peek = undefined;
            }
          }
          const nested = asPlainObject(peek);
          const recovered = recoverPanelRouterSelfCall(args, inner, nested, (n) =>
            this.panelTools.some((t) => t.name === n),
          );
          // Only `name: "panel_call_tool"` is a nested envelope we unwrap. A
          // self-call of panel_list_tools / panel_describe_tool stays refused
          // (those are sibling routers) — but if args uniquely name a real
          // inner tool, the refusal cites that name instead of "<panel tool>".
          if (wanted === "panel_call_tool" && recovered.kind === "unwrap") {
            wanted = recovered.wanted;
            inner = recovered.inner;
            unwrapped = true;
          } else {
            const example =
              recovered.kind === "unwrap" ? recovered.wanted : recovered.hint || "<panel tool>";
            const extra =
              recovered.kind === "refuse" && recovered.ambiguous
                ? ` This call named more than one inner tool (${recovered.ambiguous}); pick one.`
                : "";
            return {
              text:
                `'${wanted}' is this router itself, not a panel tool — the router cannot run its own ` +
                `panel_list_tools / panel_describe_tool / panel_call_tool. Pass the inner tool directly: ` +
                `panel_call_tool {"name": "${example}", "args": {...}}.${extra} Use panel_list_tools to see the tools.`,
              isError: true,
            };
          }
        }
        if (!wanted) {
          return {
            text: `panel_call_tool requires a "name" field naming the panel tool to run: {"name": "<panel tool>", "args": {...}}. Use panel_list_tools to see the tools.`,
            isError: true,
          };
        }
        if (!this.panelTools.some((t) => t.name === wanted)) {
          return { text: `Unknown panel tool '${wanted}'. Use panel_list_tools.`, isError: true };
        }
        if (typeof inner === "string") {
          try {
            inner = inner.trim() ? (JSON.parse(inner) as Record<string, unknown>) : {};
          } catch {
            return { text: `args was not valid JSON: ${(inner as string).slice(0, 200)}`, isError: true };
          }
        }
        if (inner === null || typeof inner !== "object" || Array.isArray(inner)) {
          return { text: `args must be a JSON object. See panel_describe_tool {"name": "${wanted}"}.`, isError: true };
        }
        // #325 — a blocking card tool (panel_ask / secret / consent) waits on the
        // HUMAN up to ~285-300s server-side; the MCP SDK's 60s default request
        // timeout would kill the call first ("MCP error -32001: Request timed
        // out") and silently drop the user's eventual pick. Carry a timeout that
        // covers the longest card (harmless for fast tools — an upper bound only).
        const res = await this.panel.callTool(
          { name: wanted, arguments: inner as Record<string, unknown> },
          undefined,
          { timeout: PANEL_TOOL_MCP_TIMEOUT_MS },
        );
        if (res.isError) {
          logger.warn(`[ollama-backend] panel tool '${wanted}' returned isError: ${textOf(res).slice(0, 300)}`);
        }
        const reply = toolReply(res);
        const resultText = reply.text;
        return {
          ...reply,
          text: unwrapped
            ? `Recovered a nested panel_call_tool envelope by unwrapping it once; call panel_call_tool {"name": "${wanted}", "args": {...}} directly next time.\n\n${resultText}`
            : resultText,
        };
      }
      // FORGIVING DIRECT DISPATCH — small models routinely call an inner tool
      // by its bare name instead of going through the router. If the name is a
      // real panel tool, run it on the panel client; anything else is handed to
      // the compact server's call_tool, whose unknown-name error carries
      // close-match suggestions the model can recover from.
      const panelTool = this.panel ? this.panelTools.find((t) => t.name === name) : undefined;
      if (this.panel && panelTool) {
        // Same #325 timeout as the panel_call_tool router path above.
        const res = await this.panel.callTool(
          { name, arguments: unwrapParametersWrapper(args, panelTool.inputSchema) },
          undefined,
          { timeout: PANEL_TOOL_MCP_TIMEOUT_MS },
        );
        return toolReply(res);
      }
      if (this.comfy && this.comfyTools.some((t) => t.name === "call_tool")) {
        const res = await this.comfy.callTool({ name: "call_tool", arguments: { name, args } });
        return toolReply(res);
      }
      // Same retired-name courtesy as the compact server's call_tool (#659):
      // with no call_tool meta to delegate to, this fallback is the last word
      // the model gets, so a ledger name must name its replacement rather than
      // drown in the full Available list.
      const retired = retiredToolMessage(name);
      if (retired) return { text: retired, isError: true };
      const known = [...this.comfyTools.map((t) => t.name), "panel_list_tools", "panel_describe_tool", "panel_call_tool"];
      return { text: `Unknown tool '${name}'. Available: ${known.join(", ")}.`, isError: true };
    } catch (err) {
      logger.warn(`[ollama-backend] tool '${name}' dispatch failed: ${msgOf(err)}`);
      return { text: `Tool '${name}' failed: ${msgOf(err)}`, isError: true };
    }
  }

  /** One /api/chat request (streaming). YIELDS delta events as chunks arrive and
   *  RETURNS the accumulated assistant message + usage (read via iterator.next()
   *  in runTurn so deltas stream through run() live). */
  private async *chatStream(
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    signal: AbortSignal,
    onActivity?: () => void,
  ): AsyncGenerator<
    AgentEvent,
    { content: string; toolCalls: OllamaToolCall[]; usage?: Record<string, number>; streamId: string | null }
  > {
    // Keep the turn watchdog armed while the request is pending: a cold model
    // load can sit 30s+ before the first byte — the provider is alive (the
    // HTTP request is in flight), it's just loading weights into VRAM.
    const keepalive = onActivity ? setInterval(onActivity, 5000) : null;
    let res: Response;
    try {
      // Capture the model BEFORE the async boundary. The thunk below is re-invoked
      // after a rate-limit backoff, and re-reading `this.model` there sends the retried
      // request to whatever the user switched to during the wait — while the notice they
      // already saw names the old one. One turn, two models, no way to tell from the log.
      const model = this.model;
      if (this.api === "ollama") noteOllamaChat(this.host, model, this.effectiveNumCtx());
      // A 429 that names a bounded wait is waited out here rather than ending the
      // turn: this endpoint serves every OpenAI-compatible provider (moonshot,
      // glm, minimax, openrouter, …), several of which limit by requests-per-
      // minute, and a mid-tool-loop 429 asking for one second used to throw away
      // every round the turn had already completed. Only 429 is intercepted —
      // every other status reaches the error below exactly as before.
      res = yield* sendWithRateLimitRetry(
        () => {
          this.applyBlindGate(messages);
          return this.api === "openai"
          ? postChat(`${this.host}/chat/completions`, {
              method: "POST",
              headers: { "content-type": "application/json", ...this.authHeaders() },
              body: JSON.stringify({
                model,
                messages: toOpenAiMessages(messages),
                tools,
                tool_choice: "auto",
                stream: true,
                stream_options: { include_usage: true },
                // Cap the output reservation: without it some models default to
                // 65k, which both invites runaways and 402s on low prepaid
                // balances (the request reserves credits for max_tokens).
                max_tokens: Number(process.env.COMFYUI_MCP_OLLAMA_MAX_TOKENS) || 8192,
                // Pin temperature for tool precision — the project's recipe
                // everywhere else (arena, GGUF validation, the Ollama tags'
                // Modelfiles all run temp 0). Endpoints with no server-side
                // default (LM Studio serving a raw GGUF) otherwise sample at
                // ~0.8, where small models nondeterministically emit an EMPTY
                // final message after tool results (found live on e2b).
                //
                // …but the pin is not universal, so the DEFAULT is per-backend
                // and the key is omitted entirely when there is none (#2535).
                // An explicit COMFYUI_MCP_OLLAMA_TEMPERATURE still wins for
                // every backend: it is a deliberate operator instruction.
                ...this.temperatureField(),
              }),
              signal,
            })
          : postChat(`${this.host}/api/chat`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                model,
                messages: toOllamaMessages(messages),
                tools,
                stream: true,
                // See OllamaBackendDeps.numCtx: omit for our fine-tune so the
                // tag's baked 65536 window governs instead of clamping it.
                // samplingOptions un-bakes the fine-tune's Modelfile temp 0.
                options: {
                  ...(this.effectiveNumCtx() ? { num_ctx: this.effectiveNumCtx() } : {}),
                  ...this.samplingOptions(),
                },
              }),
              signal,
            });
        },
        { model, label: "ollama-backend", signal, onActivity },
      );
    } finally {
      if (keepalive) clearInterval(keepalive);
    }
    this.checkKey(res.status);
    if (!res.ok || !res.body) {
      // Never a 429: sendWithRateLimitRetry either waited that out or threw a
      // RateLimitError with a finished sentence (see runTurn's catch).
      // Stamp the HTTP status on the error. The media strip-and-retry (#790)
      // must fire ONLY on a request the endpoint actually rejected: a connection
      // reset or a truncated stream is not evidence that the model refused the
      // attachment, and saying "you were not heard" on one of those would report
      // a delivery state nobody observed.
      throw Object.assign(
        new Error(
          // unknown-ok: "" is interpolated into an ERROR MESSAGE and nothing else — the
          // HTTP status is reported either way, so an unreadable body costs detail in the
          // text, never a wrong conclusion. Verified there is no branch on this value.
          // Sanitized, not raw: a hosted endpoint's error body carries account
          // ids and credential-shaped tokens (moonshot's 429 carried both), and
          // this string is rendered into the panel chat verbatim. The 429 that
          // exposed it is handled above; every OTHER status reaches this line
          // and can carry exactly the same envelope.
          `${this.api === "openai" ? `${this.host}/chat/completions` : "ollama /api/chat"} http ${res.status}: ${sanitizeDetail(await res.text().catch(() => ""), 300)}`,
        ),
        { httpStatus: res.status },
      );
    }
    if (this.api === "openai") {
      return yield* this.readOpenAiSse(res.body, onActivity);
    }

    let content = "";
    const toolCalls: OllamaToolCall[] = [];
    let usage: Record<string, number> | undefined;
    let streamOpen = false;
    const streamId = randomUUID();
    let buffer = "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity?.();
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let chunk: {
          message?: { content?: string; thinking?: string; tool_calls?: OllamaToolCall[] };
          done?: boolean;
          prompt_eval_count?: number;
          eval_count?: number;
          error?: string;
        };
        try {
          chunk = JSON.parse(line);
        } catch {
          continue;
        }
        if (chunk.error) throw new Error(`ollama: ${chunk.error}`);
        const delta = chunk.message?.content ?? "";
        if (delta) {
          if (!streamOpen) {
            streamOpen = true;
            yield { type: "stream_start", id: streamId };
          }
          content += delta;
          yield { type: "assistant_delta", text: delta };
        }
        if (chunk.message?.thinking) {
          // thinking deltas need an open bubble too (think-window rendering)
          if (!streamOpen) {
            streamOpen = true;
            yield { type: "stream_start", id: streamId };
          }
          yield { type: "assistant_delta", text: chunk.message.thinking, thinking: true };
        }
        if (chunk.message?.tool_calls?.length) toolCalls.push(...chunk.message.tool_calls);
        if (chunk.done) {
          usage = {
            input_tokens: chunk.prompt_eval_count ?? 0,
            output_tokens: chunk.eval_count ?? 0,
          };
          // Context-pressure telltale: when the prompt fills ≥85% of the
          // window, the NEXT turn will likely truncate history silently (the
          // model "forgets" the conversation with no error anywhere). Surface
          // it in the orchestrator log so the swamp is diagnosable.
          const win = this.contextWindow();
          if (usage.input_tokens >= win * 0.85) {
            logger.warn(
              `[ollama-backend] context ${usage.input_tokens}/${win} tokens (${Math.round((usage.input_tokens / win) * 100)}%) — history truncation imminent. Raise Settings › Ollama › Context window (or COMFYUI_MCP_OLLAMA_NUM_CTX)${this.nativeCtx?.model === this.model ? ` — this model supports up to ${this.nativeCtx.tokens}` : ""}, VRAM permitting, or start a fresh chat.`,
            );
          }
        }
      }
    }
    if (streamOpen) yield { type: "stream_end" };
    // streamId is returned only when a bubble was opened, so the assistant
    // COMMIT can carry the same id — that reconciliation is what lets the
    // panel replace the plain-text live bubble with the markdown-rendered
    // message. A missing id left the raw text on screen (no markdown).
    return { content, toolCalls, usage, streamId: streamOpen ? streamId : null };
  }

  /** OpenAI-compatible SSE reader: `data:` lines with choices[0].delta.
   *  Tool calls stream as FRAGMENTS keyed by index (name once, arguments as
   *  string chunks) — accumulate them into whole calls. */
  private async *readOpenAiSse(
    body: ReadableStream<Uint8Array>,
    onActivity?: () => void,
  ): AsyncGenerator<
    AgentEvent,
    { content: string; toolCalls: OllamaToolCall[]; usage?: Record<string, number>; streamId: string | null }
  > {
    let content = "";
    let usage: Record<string, number> | undefined;
    let streamOpen = false;
    const streamId = randomUUID();
    const partial = new Map<number, { id?: string; name: string; args: string }>();
    let buffer = "";
    const reader = body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (!done) onActivity?.();
      // Some compatible gateways close after a complete data line without its newline.
      // Flush the decoder and let the normal line parser handle that last record once.
      buffer += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let chunk: {
          choices?: Array<{
            delta?: {
              content?: string | null;
              reasoning?: string | null;
              tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
          error?: { message?: string };
        };
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }
        if (chunk.error?.message) throw new Error(`endpoint: ${chunk.error.message}`);
        const delta = chunk.choices?.[0]?.delta;
        if (delta?.content) {
          if (!streamOpen) {
            streamOpen = true;
            yield { type: "stream_start", id: streamId };
          }
          content += delta.content;
          yield { type: "assistant_delta", text: delta.content };
        }
        if (delta?.reasoning) {
          if (!streamOpen) {
            streamOpen = true;
            yield { type: "stream_start", id: streamId };
          }
          yield { type: "assistant_delta", text: delta.reasoning, thinking: true };
        }
        for (const tc of delta?.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const slot = partial.get(idx) ?? { id: undefined, name: "", args: "" };
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name = tc.function.name;
          if (tc.function?.arguments) slot.args += tc.function.arguments;
          partial.set(idx, slot);
        }
        if (chunk.usage) {
          usage = {
            input_tokens: chunk.usage.prompt_tokens ?? 0,
            output_tokens: chunk.usage.completion_tokens ?? 0,
          };
        }
      }
      if (done) break;
    }
    if (streamOpen) yield { type: "stream_end" };
    const toolCalls: OllamaToolCall[] = [...partial.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([i, s]) => ({ id: s.id ?? `call_${i}`, function: { name: s.name, arguments: s.args || "{}" } }));
    return { content, toolCalls, usage, streamId: streamOpen ? streamId : null };
  }

  /**
   * The system prompt for the surface that ACTUALLY exists right now: the tool
   * mode the comfyui child was really spawned with, plus the retraction for a
   * panel router that was never registered.
   *
   * ONE builder, used by both the session opener and the post-switch rewrite,
   * because those are the two places the prompt is written and they must not
   * disagree. An earlier shape rebuilt the prompt after a live model switch
   * WITHOUT the retraction, which silently restored the "you have panel_*"
   * claim in a session whose router had failed to bind.
   *
   * `resolvePrompt` still returns a user override unchanged; the retraction is
   * appended either way, because it corrects what was REGISTERED and no prompt
   * override or tool mode changes that.
   */
  protected systemPromptForSurface(): string {
    return (
      resolvePrompt("backend.ollama", ollamaSystemPrompt(this.toolModeDecision?.mode ?? "compact")) +
      ollamaPanelRetraction(this.panelRouterAvailable())
    );
  }

  /**
   * Save the conversation (turn-history-store.ts): everything after the system
   * prompt, plus the elided-message archive the recall tool reads — without it a
   * restored history would point at archive ids that no longer resolve.
   */
  private persistHistory(): void {
    if (!this.sessionId || !this.historyStore) return;
    const extra: PersistedHistoryExtra = {
      archive: [...this.historyArchive.entries()],
      archiveSeq: this.historyArchiveSeq,
    };
    this.historyStore.save(this.sessionId, this.history.slice(1), extra);
  }

  async *run(opts: BackendStartOptions): AsyncIterable<AgentEvent> {
    await this.prepare();
    if (opts.model && acceptsModelId(opts.model, this.api)) this.model = opts.model;

    // Ollama is stateless — "session" is our in-memory history. A resume on an
    // instance that does not hold that history (a restarted orchestrator, a
    // respawned backend) reloads it from the saved transcript below: nothing
    // else replays the conversation, and an id alone restores none of it.
    const fresh = !this.sessionId || (opts.resume && opts.resume !== this.sessionId);
    this.sessionId = opts.resume ?? this.sessionId ?? `ollama-${randomUUID()}`;
    if (fresh) {
      // deps.systemAppend (the frontier panel prompt) is intentionally NOT
      // used — see OLLAMA_SYSTEM_PROMPT.
      // #788 — the prompt must describe the surface that was ACTUALLY advertised
      // to this model. A user override (the panel's prompt editor) still wins;
      // only the built-in default varies by mode.
      //
      // The panel-tools retraction rides the same message: it cannot reach this
      // lane via systemAppend (this adapter drops that), so it is re-derived from
      // what this backend knows first-hand — whether it actually registered the
      // panel router — and appended here. Without it the prompt goes on promising
      // panel routers that were never registered (#841 lineage). Built by
      // systemPromptForSurface(), which the post-model-switch rewrite also uses,
      // so the two writers cannot disagree about what this session was told.
      this.history = [{ role: "system", content: this.systemPromptForSurface() }];
      this.historyArchive.clear();
      this.historyArchiveSeq = 0;
      this.unrestoredResume = null;
      if (opts.resume) {
        const saved = this.historyStore?.load<ChatMessage, PersistedHistoryExtra>(opts.resume) ?? null;
        if (saved) {
          // The system prompt is never restored: it describes the tool surface
          // of THIS instance, which is what was just built above.
          this.history.push(...saved.messages.filter((m) => m.role !== "system"));
          for (const [id, entry] of saved.extra?.archive ?? []) this.historyArchive.set(id, entry);
          this.historyArchiveSeq = Math.max(saved.extra?.archiveSeq ?? 0, this.historyArchive.size);
          logger.info(
            `[ollama-backend] resumed ${opts.resume}: restored ${saved.messages.length} message(s) from the saved transcript`,
          );
        } else {
          this.unrestoredResume = opts.resume;
          logger.warn(
            `[ollama-backend] resume of ${opts.resume} found no saved transcript — the conversation starts EMPTY and the model will be told so`,
          );
        }
      } else {
        // A new session: write its (empty) transcript now, so a restart before
        // the first message resumes an honestly empty conversation.
        this.persistHistory();
      }
    }
    yield { type: "session", sessionId: this.sessionId, model: this.model };

    let turnSeq = 0;
    for await (const turn of opts.channel) {
      yield* stampTurn(this.runTurn(turn, opts), ++turnSeq);
    }
  }

  private pixelsWithheld(): boolean {
    const spec = this.deps.mcpServers?.comfyui;
    if (process.env.COMFYUI_MCP_BLIND === "1" ||
        (spec?.transport === "stdio" && spec.env?.COMFYUI_MCP_BLIND === "1")) return true;
    try {
      return this.deps.isBlind?.() === true;
    } catch {
      return true;
    }
  }

  private applyBlindGate(messages: ChatMessage[]): void {
    if (!this.pixelsWithheld()) return;
    for (const message of messages) {
      if (!message.images?.length) continue;
      delete message.images;
      delete message.imageMimes;
      message.content += "\n[Blind mode is on. No image pixels accompany this message.]";
    }
  }

  /** Fetch a ComfyUI image ref as raw base64 + mime, or null on any failure
   *  (mirrors ClaudeBackend.fetchImageBlock; the text reference still names the
   *  file as a fallback). */
  protected async fetchImageB64(ref: ImageRef): Promise<InlineImage | null> {
    if (!this.deps.comfyuiUrl || !ref?.filename || this.pixelsWithheld()) return null;
    try {
      const u = new URL("/view", this.deps.comfyuiUrl);
      u.searchParams.set("filename", ref.filename);
      u.searchParams.set("type", ref.type || "input");
      if (ref.subfolder) u.searchParams.set("subfolder", ref.subfolder);
      const signal = AbortSignal.timeout(15000);
      const res = await fetch(u, { signal, redirect: "error" });
      if (!res.ok) {
        await res.body?.cancel();
        logger.warn(`[ollama-backend] image ref fetch failed (${ref.filename}): http ${res.status}`);
        return null;
      }
      const buf = await readResponseBodyBounded(res, 15000, INLINE_IMAGE_LIMIT, signal);
      return await inlineImage(buf);
    } catch (err) {
      logger.warn(`[ollama-backend] image ref fetch failed (${ref?.filename ?? "?"}): ${msgOf(err)}`);
      return null;
    }
  }

  /** Mark what was dropped on the one permitted retry. A refused new
   *  image can be removed independently from previously delivered media. */
  private stripImagesFromHistory(preserveDelivered = false): void {
    for (const m of this.history) {
      if (preserveDelivered && m.mediaDelivered) continue;
      const hadMedia = !!(m.images?.length || m.audios?.length);
      if (!hadMedia) continue;
      const delivered = m.mediaDelivered === true;
      const kinds = [m.images?.length ? "image(s)" : null, m.audios?.length ? "audio" : null]
        .filter(Boolean)
        .join(" and ");
      delete m.images;
      delete m.imageMimes;
      delete m.audios;
      delete m.audioMimes;
      m.content += delivered
        ? // The model DID receive this earlier; it is only being dropped from
          // context so the retry is clean. Telling it otherwise would fabricate
          // a non-delivery.
          `\n[note: the attached ${kinds} were removed from this message so a rejected request could be retried. You DID receive them earlier in this conversation - nothing was lost, but they are no longer in your context.]`
        : `\n[note: the attached ${kinds} were removed - this model/endpoint rejected media input. You did NOT receive them: you did not see any image and did not hear any audio. Say so plainly rather than describing, transcribing or guessing at the contents.]`;
    }
  }

  /**
   * Bring the request's inline image bytes under the budget BEFORE sending, by
   * dropping whole messages' images OLDEST-FIRST (#2221).
   *
   * Oldest-first is the direction that keeps the turn answerable: the image the
   * user is asking about right now is the newest one, and a session dies of the
   * images it accumulated, not the one it just took.
   *
   * Every drop is written into the message it came from, and the wording turns
   * on `mediaDelivered` for the same reason stripImagesFromHistory does — a
   * model told "you did not see this" about a picture it demonstrably described
   * three turns ago will contradict its own transcript. Silence is not an option
   * either: an image removed with no note leaves the model answering from a text
   * reference to a file it can no longer see, as if it could.
   *
   * Audio is deliberately neither trimmed NOR counted here, and the second half
   * of that is the part worth knowing. On the OpenAI wire audio is a separate
   * content part and the reported limit is an IMAGE limit, so leaving it out of
   * the sum is right. On the NATIVE wire it is not: `toOllamaMessages` merges
   * `audios` into `images[]`, so audio bytes do travel in the image slot and
   * this budget does not see them. That is a knowingly incomplete accounting
   * rather than an oversight — Ollama is local, no size limit was ever reported
   * against it, and clips are small next to full-resolution frames. What this
   * budget promises is a bound on IMAGE bytes, not on the whole request.
   *
   * Returns what was removed so the caller can tell the user; `undeliveredImages`
   * counts images that never survived a request, i.e. the ones whose loss the
   * user has to hear about as "I did not see it" rather than "I forgot it".
   */
  private trimImagePayloadToBudget(): {
    droppedImages: number;
    undeliveredImages: number;
    budget: number;
    bytesBefore: number;
  } {
    const budget = imagePayloadBudgetBytes();
    // base64 length IS the byte count on the wire (one ASCII char per byte).
    const sizeOf = (m: ChatMessage) => (m.images ?? []).reduce((n, b64) => n + b64.length, 0);
    let bytesBefore = 0;
    for (const m of this.history) bytesBefore += sizeOf(m);
    if (bytesBefore <= budget) return { droppedImages: 0, undeliveredImages: 0, budget, bytesBefore };

    let remaining = bytesBefore;
    let droppedImages = 0;
    let undeliveredImages = 0;
    for (const m of this.history) {
      if (remaining <= budget) break;
      const count = m.images?.length ?? 0;
      if (!count) continue;
      const delivered = m.mediaDelivered === true;
      remaining -= sizeOf(m);
      droppedImages += count;
      if (!delivered) undeliveredImages += count;
      delete m.images;
      delete m.imageMimes;
      m.content += delivered
        ? `\n[note: the ${count} image(s) attached to this message were removed from your context to keep the request under the endpoint's image limit (${formatByteBudget(budget)}). You DID receive them earlier in this conversation - nothing was lost, but you can no longer see them.]`
        : `\n[note: the ${count} image(s) attached to this message were removed BEFORE the request was sent - together with the rest of this conversation they exceeded the endpoint's image limit (${formatByteBudget(budget)}). You did NOT receive them: you did not see any image. Say so plainly rather than describing or guessing at the contents.]`;
    }
    return { droppedImages, undeliveredImages, budget, bytesBefore };
  }

  /** Approximate token cost of one message's TEXT (content + tool-call args).
   *  Images are deliberately excluded — they are bounded separately by
   *  trimImagePayloadToBudget, and double-counting them here would make this
   *  budget fire on a history whose text is actually small. */
  private estimateTextTokens(m: ChatMessage): number {
    let chars = m.content.length;
    for (const call of m.tool_calls ?? []) {
      const args = call.function?.arguments;
      chars += (call.function?.name?.length ?? 0) + (typeof args === "string" ? args.length : JSON.stringify(args ?? {}).length);
    }
    return Math.ceil(chars / HISTORY_CHARS_PER_TOKEN);
  }

  /**
   * Bound the TEXT history so the next request cannot overflow num_ctx (#2231).
   *
   * Ollama does NOT error when a prompt exceeds the context window — it
   * truncates the prompt from the FRONT. The front of this history is
   * `history[0]`, the system prompt, followed by the tool-surface instructions.
   * So the observed failure of a long local-model session is not a crash: the
   * model silently loses its instructions and its tool vocabulary, stops
   * emitting valid tool calls, and the turn collapses with no error anywhere.
   * The pressure telltale in chatStream reports that this is ABOUT to happen;
   * this is what actually prevents it.
   *
   * Two rules make the result safe to send:
   *
   *  1. Messages are SHRUNK IN PLACE, never removed. Both wire dialects pair a
   *     tool result to the assistant message that requested it (`tool_call_id`
   *     on the OpenAI side, `tool_name` on Ollama's), and a strict endpoint 400s
   *     on a tool message whose call has vanished — or worse, on an assistant
   *     `tool_calls` whose result has. Rewriting `content` and leaving the
   *     envelope alone keeps every pairing structurally intact by construction,
   *     so no amount of compaction can produce an unsendable history. For the
   *     same reason `tool_calls` arguments are left untouched even though they
   *     can be bulky: correctness outranks the extra tokens.
   *
   *  2. `history[0]` is never touched. Index 0 is the pin — the thing
   *     front-truncation would have eaten, and what the rest of this class
   *     assumes is the system prompt. The last HISTORY_TAIL_KEEP messages (the
   *     live turn) are left alone UNLESS everything older has already been
   *     compacted and the request still does not fit — then the tail's tool
   *     results go too (pass 3).
   *
   * Pass 3 exists because "the tail is too big, let the window cope" is not a
   * soft failure. Each tool result may carry 16000 chars, so three of them in
   * the tail alone can outgrow a 16K window, and the server then drops messages
   * from the FRONT — first the user's request at index 1. Qwen-family chat
   * templates refuse a history with no user query outright ("No user query found
   * in messages", http 500), so the turn dies instead of degrading.
   *
   * The budget counts the tool DEFINITIONS too (`extraTokens`): they ride every
   * request and share the same window, and leaving them out is how a history
   * "under budget" still overflows.
   *
   * Eviction order is cheapest-value-first: tool results before prose. A tool
   * result is re-obtainable (call the tool again) and is usually the bulk of the
   * window; a user's sentence is not re-obtainable at all. Within each class the
   * sweep runs oldest-first.
   *
   * Every stub says plainly that the model DID see the content at the time, so
   * it reports a gap in its memory instead of concluding the step never happened.
   * The exception is a pass-3 result the model has NOT read yet (it arrived after
   * the last assistant message): that stub says so, and keeps a longer excerpt.
   */
  private compactHistoryToBudget(opts: { extraTokens?: number; fraction?: number } = {}): {
    shrunkMessages: number;
    tokensBefore: number;
    tokensAfter: number;
    budgetTokens: number;
    window: number;
  } {
    const window = this.contextWindow();
    const budgetTokens = Math.floor(window * (opts.fraction ?? historyBudgetFraction()));
    let tokensBefore = opts.extraTokens ?? 0;
    for (const m of this.history) tokensBefore += this.estimateTextTokens(m);
    if (tokensBefore <= budgetTokens) {
      return { shrunkMessages: 0, tokensBefore, tokensAfter: tokensBefore, budgetTokens, window };
    }

    const lastTouchable = Math.max(1, this.history.length - HISTORY_TAIL_KEEP);
    let remaining = tokensBefore;
    let shrunkMessages = 0;

    // A stub is a GIST plus a HANDLE. The gist keeps the part a small model most
    // needs in place, at the message's own position (never in history[0], which
    // the surface reconnect rewrites wholesale); the handle reaches the full text
    // through history_recall. Each still says the model DID see the original, so
    // a gap reads as "I can look that up", not "that never happened".
    const stubFor = (m: ChatMessage, id: string, unseen = false): string => {
      const recall = `${HISTORY_RECALL_TOOL} {"id":"${id}"}`;
      if (unseen) {
        return `[${m.tool_name ?? "tool"} result, too large to fit the context window alongside this conversation, so only its start is shown here; the full result is archived as ${id}. Start: "${excerptOf(m.content, HISTORY_EXCERPT_CHARS.unseen)}". Call ${recall} to read more of it.]`;
      }
      if (m.role === "tool") {
        return `[compacted ${m.tool_name ?? "tool"} result, archived as ${id}. Gist: "${excerptOf(m.content, HISTORY_EXCERPT_CHARS.tool)}". You DID receive the full result earlier; to read it again call ${recall} rather than guessing.]`;
      }
      if (m.role === "user") {
        return `[compacted user message, archived as ${id}. They said: "${excerptOf(m.content, HISTORY_EXCERPT_CHARS.user)}". You did see the whole message; full text: ${recall}.]`;
      }
      return `[compacted earlier reply of yours, archived as ${id}. Gist: "${excerptOf(m.content, HISTORY_EXCERPT_CHARS.assistant)}". Full text: ${recall}.]`;
    };

    // Messages after the last assistant message are results the model has not
    // read yet; only pass 3 can reach them, and their stub must not claim it did.
    let lastAssistant = -1;
    for (let i = this.history.length - 1; i > 0; i--) {
      if (this.history[i].role === "assistant") {
        lastAssistant = i;
        break;
      }
    }

    // Pass 1 tool results, pass 2 prose, pass 3 the tail's tool results the
    // model has read, pass 4 the ones it has not. Oldest-first inside each pass.
    // An unread history_recall result is never cut: the model asked for exactly
    // that text, and HISTORY_RECALL_MAX_CHARS already sized it to fit.
    const unreadRecall = (m: ChatMessage, i: number) => i > lastAssistant && m.tool_name === HISTORY_RECALL_TOOL;
    const passes: ReadonlyArray<{ roles: ReadonlyArray<ChatMessage["role"]>; from: number; to: number; unseen?: boolean }> = [
      { roles: ["tool"], from: 1, to: lastTouchable },
      { roles: ["assistant", "user"], from: 1, to: lastTouchable },
      { roles: ["tool"], from: lastTouchable, to: this.history.length, unseen: false },
      { roles: ["tool"], from: lastTouchable, to: this.history.length, unseen: true },
    ];
    for (const pass of passes) {
      for (let i = pass.from; i < pass.to; i++) {
        if (remaining <= budgetTokens) break;
        const m = this.history[i];
        if (!pass.roles.includes(m.role)) continue;
        if (pass.unseen !== undefined && pass.unseen !== i > lastAssistant) continue;
        if (unreadRecall(m, i)) continue;
        if (m.compacted) continue;
        if (m.content.length < HISTORY_SHRINK_FLOOR_CHARS) continue;
        // Peek the handle so the stub can be sized BEFORE anything is archived: a
        // gist plus a handle can outgrow a short message, and stubbing that would
        // spend context to "save" it.
        const reused = this.recalledHandleOf(m);
        const id = reused ?? `h${this.historyArchiveSeq + 1}`;
        const stub = stubFor(m, id, i > lastAssistant);
        if (stub.length >= m.content.length) continue;
        if (!reused) {
          this.historyArchiveSeq++;
          this.historyArchive.set(id, { role: m.role, ...(m.tool_name ? { toolName: m.tool_name } : {}), content: m.content });
        }
        const before = this.estimateTextTokens(m);
        m.content = stub;
        m.compacted = true;
        remaining -= before - this.estimateTextTokens(m);
        shrunkMessages++;
      }
      if (remaining <= budgetTokens) break;
    }

    return { shrunkMessages, tokensBefore, tokensAfter: remaining, budgetTokens, window };
  }

  /** A history_recall RESULT that gets compacted again keeps its original handle.
   *  Archiving it afresh would store a second copy of the same text under a new
   *  id on every recall-then-compact cycle. */
  private recalledHandleOf(m: ChatMessage): string | undefined {
    if (m.role !== "tool" || m.tool_name !== HISTORY_RECALL_TOOL) return undefined;
    const id = /^\[recalled (h\d+)\]/.exec(m.content)?.[1];
    return id && this.historyArchive.has(id) ? id : undefined;
  }

  /** history_recall: the archived full text, capped so a recall cannot undo the
   *  compaction that archived it. Unknown ids answer with the ids that DO exist,
   *  so a mistyped handle is one retry, not a dead end. */
  private recallArchived(args: Record<string, unknown>): { text: string; isError: boolean } {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    const hit = id ? this.historyArchive.get(id) : undefined;
    if (!hit) {
      const known = [...this.historyArchive.keys()].slice(-12).join(", ") || "none";
      return { text: `No archived message "${id}". Archived ids in this conversation: ${known}.`, isError: true };
    }
    const from = hit.role === "tool" ? `${hit.toolName ?? "tool"} result` : hit.role === "user" ? "user message" : "your earlier reply";
    const body =
      hit.content.length <= HISTORY_RECALL_MAX_CHARS
        ? hit.content
        : `${hit.content.slice(0, HISTORY_RECALL_MAX_CHARS)}\n[…truncated: the original is ${hit.content.length} chars; this recall shows the first ${HISTORY_RECALL_MAX_CHARS}.]`;
    return { text: `[recalled ${id}] (${from})\n${body}`, isError: false };
  }

  /**
   * Drop audio the ACTIVE model must not be handed (#1972).
   *
   * The attach-time allowlist only governs the turn the audio arrives on. Ollama
   * is stateless per request, so the whole history is re-serialized every turn
   * and `toOllamaMessages` merges `audios` into `images[]` unconditionally —
   * audio delivered under a verified tag is therefore re-sent to whatever model
   * is selected NOW. A live switch hands the fabricating tag from #1972 both the
   * bytes and the earlier "you can hear them" note, which by then names a model
   * that is no longer selected and forbids the very "I cannot hear" reply that
   * would be truthful.
   *
   * Run at the top of every turn rather than from `setModel`, because
   * `this.model` has a second mutation site (the `opts.model` adoption in
   * `start`) that never passes through `setModel`: a guard installed on one of
   * them is not installed on the other.
   */
  private stripUnverifiedAudioFromHistory(): void {
    if (this.api !== "ollama" || isKnownAudioCapableOllamaModel(this.model)) return;
    for (const m of this.history) {
      if (!m.audios?.length) continue;
      delete m.audios;
      delete m.audioMimes;
      m.content +=
        `\n[note: the audio attached to this message was removed. The active model (${this.model}) is not a ` +
        `verified listener, and native Ollama carries audio in the IMAGE slot, where a model can accept the ` +
        `bytes and invent a transcript. You did NOT hear this audio: do not describe, transcribe or guess at ` +
        `its contents. An earlier note in this message may claim the audio is in your context and that you can ` +
        `hear it — that note described a different model and no longer applies.]`;
    }
  }

  /**
   * Capabilities the SERVER reports for the active model (#790), or null when we
   * could not establish them.
   *
   * Only `POST /api/show` is authoritative. `GET /api/tags` also returns a
   * `capabilities` array and it is NOT the same answer: measured live on
   * 2026-08-04, `gemma4:e2b` came back as ["completion","tools","thinking"] from
   * /api/tags and ["completion","vision","audio","tools","thinking"] from
   * /api/show — the SAME model, one list missing both media capabilities. Using
   * the cheap list would refuse audio to a model that can hear.
   *
   * null means UNKNOWN, never "no". A probe that fails (daemon busy loading a
   * model, a non-Ollama OpenAI-compatible host with no such endpoint) is an
   * operation that failed, not a capability verdict — callers must degrade to
   * "attempt and say it is unconfirmed", not to a refusal.
   *
   * Deliberately NOT memoised. An Ollama tag is MUTABLE — `ollama pull` replaces
   * the weights under the same name — so a cached verdict can outlive the model
   * it described, and the dangerous direction is silent: audio sent to a model
   * that can no longer hear it and reported as delivered. This runs only on a
   * turn that actually carries audio, and it is one local HTTP request.
   */
  protected async probeModelCapabilities(): Promise<string[] | null> {
    if (this.api !== "ollama") return null; // no capability endpoint on this dialect
    try {
      const res = await fetch(`${this.host}/api/show`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        logger.warn(`[ollama-backend] /api/show for ${this.model} returned http ${res.status} — model capabilities unknown`);
        return null;
      }
      const body = (await res.json()) as { capabilities?: unknown };
      if (!Array.isArray(body.capabilities)) {
        logger.warn(`[ollama-backend] /api/show for ${this.model} carried no capabilities array — unknown`);
        return null;
      }
      const caps = body.capabilities.filter((c): c is string => typeof c === "string");
      // A payload that is an array but yields no usable strings (or lost entries
      // to the filter) is MALFORMED, not an answer. Reading it as "no audio"
      // would turn a broken response into a confident refusal.
      if (caps.length === 0 || caps.length !== body.capabilities.length) {
        logger.warn(`[ollama-backend] /api/show for ${this.model} returned a malformed capabilities array - unknown`);
        return null;
      }
      return caps;
    } catch (err) {
      logger.warn(`[ollama-backend] /api/show probe failed for ${this.model}: ${msgOf(err)} — model capabilities unknown`);
      return null;
    }
  }

  /**
   * Fetch one audio attachment out of ComfyUI and classify it (#790). Every
   * failure path returns a REFUSAL carrying user-facing text, so no caller can
   * accidentally treat "couldn't read it" as "nothing to attach".
   */
  protected async resolveAudio(ref: AudioRef): Promise<AudioFetchResult> {
    return fetchAudioAttachment(this.deps.comfyuiUrl, ref);
  }

  /**
   * Attach this turn's audio to `userMsg` and report what actually happened.
   *
   * Order matters: establish the model's capability BEFORE fetching anything, so
   * a model that cannot hear produces a refusal naming a model that can rather
   * than a download plus a shrug.
   *
   * Native `/api/chat` then has a second gate (#1972). Audio rides
   * `message.images[]` — the same slot as pictures — so a model that ACCEPTS
   * the payload is not a model that can hear. `/api/show` reporting `audio` is
   * an architecture flag inherited by namespaced forks; at least one such fork
   * returns a fluent fabricated transcript instead of HTTP 400. Bytes go on
   * that carrier only for the Ollama-tested allowlist.
   */
  protected async attachAudio(
    userMsg: ChatMessage,
    refs: readonly AudioRef[],
  ): Promise<{ outcomes: AudioOutcome[]; confidence: AudioConfidence }> {
    const outcomes: AudioOutcome[] = [];
    const caps = await this.probeModelCapabilities();
    if (caps && !caps.includes("audio")) {
      for (const ref of refs) {
        outcomes.push({
          status: "refused",
          filename: ref.filename,
          reason: "model-lacks-audio-capability",
          text: modelLacksAudioText(this.model, caps, ref.filename),
        });
      }
      return { outcomes, confidence: "established" };
    }
    // Native images[] is a picture slot. A model outside the verified set is
    // refused even when /api/show lists `audio`, and even when the probe could
    // not run — sending would be hoping, which is how a fabricated transcript
    // reaches the user as if it were heard.
    if (this.api === "ollama" && !isKnownAudioCapableOllamaModel(this.model)) {
      for (const ref of refs) {
        outcomes.push({
          status: "refused",
          filename: ref.filename,
          reason: "model-not-verified-audio",
          text: modelNotVerifiedAudioText(this.model, ref.filename),
        });
      }
      return { outcomes, confidence: "established" };
    }
    // caps === null → the probe could not run. On the OpenAI dialect (and on
    // an allowlisted native tag) that is not a refusal: a guard that fails is
    // not a verdict. Attempt delivery and mark it unconfirmed.
    const confidence: AudioConfidence = caps ? "established" : "unverified";
    for (const [i, ref] of refs.entries()) {
      if (i >= MAX_AUDIO_ATTACHMENTS) {
        outcomes.push({
          status: "refused",
          filename: ref.filename,
          reason: "too-large",
          text: tooManyAudioText(ref.filename, MAX_AUDIO_ATTACHMENTS),
        });
        continue;
      }
      const r = await this.resolveAudio(ref);
      if (!r.ok) {
        outcomes.push(r.outcome);
        continue;
      }
      (userMsg.audios ??= []).push(r.b64);
      (userMsg.audioMimes ??= []).push(r.mime);
      outcomes.push({ status: "delivered", filename: ref.filename, mime: r.mime, bytes: r.bytes });
    }
    return { outcomes, confidence };
  }

  private async *runTurn(turn: NeutralTurn, opts: BackendStartOptions): AsyncIterable<AgentEvent> {
    const abort = new AbortController();
    this.turnAbort = abort;
    // #788 — a live model switch may have changed which tool surface this model
    // should get. Reconcile BEFORE buildModelTools reads the catalog, and here
    // rather than in setModel because nothing is in flight at this point.
    await this.reconcileToolModeForModel();
    // Before anything sizes the window: learn the model's native context so
    // auto/max/clamping resolve against it (cached per model, so cheap).
    await this.refreshNativeContext();
    // #1972 — same reason, for audio the history is still carrying: the model
    // selected NOW may not be the one that was verified when it was attached.
    this.stripUnverifiedAudioFromHistory();
    // `let`: compaction can archive mid-turn, and the stubs it writes point at
    // history_recall, so the tool list is rebuilt the moment that tool exists.
    let tools = this.buildModelTools();
    // Vision is a per-MODEL property (gemma4 sees images, qwen3 doesn't;
    // DeepSeek's API rejects image parts outright), so ALWAYS attempt delivery:
    // resolve the ComfyUI refs inline and let the strip-and-retry below handle
    // endpoints that reject them.
    const userMsg: ChatMessage = {
      role: "user",
      content: (this.unrestoredResume ? unrestoredResumeNote(this.unrestoredResume) : "") + turn.text,
    };
    this.unrestoredResume = null;
    if (turn.images?.length) {
      const resolved = (await Promise.all(turn.images.slice(0, INLINE_IMAGE_COUNT).map((r) => this.fetchImageB64(r)))).filter(
        (r): r is { b64: string; mime: string } => r !== null,
      );
      if (resolved.length < turn.images.length) {
        userMsg.content += `\n[${turn.images.length - resolved.length} attachment(s) unavailable or outside the inline image limits. Only inspect images present in this message.]`;
      }
      if (resolved.length) {
        userMsg.images = resolved.map((r) => r.b64);
        userMsg.imageMimes = resolved.map((r) => r.mime);
      }
    }
    // #790 — audio. Unlike images this is NOT "always attempt": Ollama reports a
    // per-model capability list, so a model that cannot hear is told so by name
    // instead of being handed bytes it will ignore. Refusals are surfaced to the
    // user AND written into the turn text, so neither side can proceed as if the
    // sound had been heard.
    let audioOutcomes: AudioOutcome[] = [];
    let audioConfidence: AudioConfidence = "unverified";
    if (turn.audio?.length) {
      ({ outcomes: audioOutcomes, confidence: audioConfidence } = await this.attachAudio(userMsg, turn.audio));
      const refusalNote = audioModelNote(audioOutcomes);
      if (refusalNote) userMsg.content += refusalNote;
      const deliveredCount = audioOutcomes.filter((o) => o.status === "delivered").length;
      if (deliveredCount) {
        userMsg.content +=
          audioConfidence === "unverified"
            ? audioUnverifiedModelNote(deliveredCount)
            : audioDeliveredModelNote(deliveredCount, this.model);
      }
    }
    this.history.push(userMsg);
    this.persistHistory();
    if (audioOutcomes.length) {
      const notice = audioUserNotice(audioOutcomes, audioConfidence, this.model);
      if (notice) yield { type: "assistant", text: notice };
    }
    // #2221 — bound the inline image bytes BEFORE the first request, not after a
    // provider refuses them. Here rather than at attach time because the payload
    // that goes over the limit is the accumulated HISTORY, which a turn that
    // attaches nothing still re-sends in full.
    //
    // Trim first so an image that never left this process cannot be
    // counted as media the endpoint rejected.
    const trimmed = this.trimImagePayloadToBudget();
    if (trimmed.droppedImages) {
      logger.warn(
        `[ollama-backend] inline images (${trimmed.bytesBefore} b64 bytes) exceeded the ${trimmed.budget}-byte request budget — dropped ${trimmed.droppedImages} oldest-first`,
      );
      yield {
        type: "assistant",
        text: trimmed.undeliveredImages
          ? `📦 This conversation's images add up to more than the endpoint accepts in one request, so I dropped the oldest ${trimmed.droppedImages} image(s) to get under the limit — ${trimmed.undeliveredImages} of those I never got to see at all. Re-attach just the one you want me to look at, or start a fresh chat to clear what has built up.`
          : `📦 This conversation's images add up to more than the endpoint accepts in one request, so I dropped the oldest ${trimmed.droppedImages} image(s) from my context to get under the limit. I saw them at the time and nothing you sent was lost, but I can't look at them again — re-attach one if you need me to.`,
      };
    }
    // A fresh tool screenshot is unproven even when the user's earlier
    // attachment landed. Track the latest batch until a request accepts it.
    let latestMedia = userMsg;
    let resultEmitted = false;
    // Loop-breaker: small models (especially stock ones) can wedge into
    // re-issuing the SAME tool call verbatim for dozens of rounds (field:
    // 30+ identical list_tools searches hunting a pack name). Track exact
    // (name, args) repeats per turn: 2nd+ identical call is not re-executed
    // — it replays the first payload via blockedRepeatResult (#2430);
    // at 4 repeats the turn is ended outright.
    const seenCalls = new Map<string, RepeatCallRecord>();
    let maxRepeats = 0;
    // Second wedge shape (field: Discord "circles" report): the model spams a
    // DISCOVERY meta-tool with a DIFFERENT search each round (list_tools
    // {"search":"lora"} → {"search":"civitai"} → {"search":"flux"} …), hunting a
    // capability that isn't in the catalog — every call is unique so the
    // exact-repeat breaker above never fires. Count calls per discovery key
    // (see discoveryCallKey; ignoring args that are not the search);
    // past a threshold, stop searching and tell it the truth (some
    // capabilities live in OPTIONAL companion servers). describe_tool is
    // NOT here — describing many distinct tools is legitimate exploration.
    const discoveryCounts = new Map<string, number>();
    let emptyFinalRetried = false;
    // Compaction can fire on several rounds of one turn; the user is told once.
    let compactionNotified = false;
    let attachmentsStripped = false;
    // The round whose request the server refused as too long; that round is
    // re-sent once at half the usual budget (see contextOverflowed).
    let overflowRetryRound = -1;
    try {
      const maxToolRounds = maxToolRoundsFor(this.id);
      for (let round = 0; round < maxToolRounds; round++) {
        // Drain the chat stream manually: yield each delta event as it arrives,
        // and capture the generator's RETURN value (the accumulated message).
        // #2231 — bound the text history before EVERY request, not once per
        // turn. Tool results land mid-turn and are the fastest-growing part of
        // the context, so a turn that starts with room to spare can still walk
        // into the window by round six. Runs after the image trim, which bounds
        // a different budget on a different axis.
        const compacted = this.compactHistoryToBudget({
          extraTokens: Math.ceil(JSON.stringify(tools).length / HISTORY_CHARS_PER_TOKEN),
          ...(overflowRetryRound === round ? { fraction: historyBudgetFraction() / 2 } : {}),
        });
        if (this.historyArchive.size > 0 && !tools.some((t) => (t.function as { name?: string } | undefined)?.name === HISTORY_RECALL_TOOL)) {
          tools = this.buildModelTools();
        }
        if (compacted.shrunkMessages && !compactionNotified) {
          compactionNotified = true;
          logger.warn(
            `[ollama-backend] history ~${compacted.tokensBefore} tokens over the ${compacted.budgetTokens}-token budget (num_ctx ${compacted.window}) — compacted ${compacted.shrunkMessages} message(s) to ~${compacted.tokensAfter}`,
          );
          // Two different facts, and the user is owed the second one: compaction
          // that GOT under the window, versus compaction that did all it could
          // and is still over. The protected tail is not evictable, so a single
          // turn bigger than the window cannot be fixed by any amount of
          // trimming — and reporting that as "staying inside the window" would
          // promise a safety that is not there.
          const stillOver = compacted.tokensAfter > compacted.budgetTokens;
          yield {
            type: "assistant",
            text: stillOver
              ? `🧠 This conversation is bigger than ${this.model} can hold at once. I condensed the oldest tool results, but the recent turns alone still fill the window, so the model may start losing the beginning of this conversation. Raising \`COMFYUI_MCP_OLLAMA_NUM_CTX\` (or starting a fresh chat) is the real fix.`
              : `🧠 This conversation has grown past what ${this.model} can hold at once, so I condensed the oldest tool results to stay inside the window. I kept a short gist of each in place and can pull any of them back in full, so nothing is lost — if I still seem to have forgotten a detail, say it again. Raising \`COMFYUI_MCP_OLLAMA_NUM_CTX\` or starting a fresh chat both buy more room.`,
          };
        }
        const stream = this.chatStream(this.history, tools, abort.signal, opts.onActivity);
        let content = "";
        let toolCalls: OllamaToolCall[] = [];
        let usage: Record<string, number> | undefined;
        let streamId: string | null = null;
        try {

          for (;;) {
            const r = await stream.next();
            if (r.done) {
              ({ content, toolCalls, usage, streamId } = r.value);
              break;
            }
            yield r.value;
          }
          // A request carrying THIS TURN's media came back. The model has it,
          // so a later error in this turn must not be reported as a rejection of
          // it (see the catch below) — that would fabricate a delivery failure
          // for media the model demonstrably received.

          // Mark every message whose media just rode a successful request, so a
          // later strip can tell "you never got this" from "this was removed
          // from context after you got it".
          for (const m of this.history) {
            if (m.images?.length || m.audios?.length) m.mediaDelivered = true;
          }
        } catch (err) {
          // GRACEFUL IMAGE DEGRADATION: if the request carried inline images
          // and the endpoint rejected it (text-only model — e.g. DeepSeek 400s
          // on image parts; a non-vision Ollama model can error at prompt
          // build), retry ONCE with the images stripped and an honest note in
          // both directions. Any other failure re-throws to the normal handler.
          //
          // Per-message mediaDelivered guards against fabricating a failure.
          // once a request carrying THIS TURN's attachments has come back
          // successfully, the endpoint demonstrably took them, so a later error
          // — a middle tool round, a subsequent turn whose history still holds
          // the earlier media — is something else. Stripping then, and telling
          // the user "you were not heard", would report a delivery failure that
          // never happened for media the model had already received.
          //
          // …and it must be an OBSERVED rejection: the endpoint answered the
          // request carrying the media with an error STATUS, so nothing was
          // generated from it. A connection reset, a truncated body, or a
          // mid-stream failure after a 200 carries no status and says nothing
          // about the attachment — stripping on those would tell the user the
          // model "did NOT hear" something we never saw it refuse.
          //
          // Only request/payload errors. Auth, rate limits and missing routes
          // cannot be fixed by dropping pixels. A 5xx from an upstream outage or a crashed
          // worker would be narrated as "${model} rejected the request carrying
          // the audio" — a cause we never observed — and the retry cannot help
          // anyway, because the next request meets the same broken endpoint. The
          // media-rejection statuses this recovers from are 4xx on both wires:
          // Ollama answers an unusable image part with 400 ("this model is
          // missing data required for image input") and the OpenAI dialect with
          // 400 ("invalid image input"), both reproduced live.
          const status = (err as { httpStatus?: number } | null)?.httpStatus;
          // The window overflowed despite compaction (the history estimate is a
          // chars-per-token heuristic, not the model's tokenizer). Re-send this
          // round ONCE with half the budget rather than ending the turn: the
          // refusal is about size, and size is the one thing we can still cut.
          if (!abort.signal.aborted && overflowRetryRound !== round && contextOverflowed(status, msgOf(err))) {
            overflowRetryRound = round;
            logger.warn(`[ollama-backend] request overflowed the context window (${msgOf(err).slice(0, 160)}) — compacting harder and retrying once`);
            round--; // the refused request didn't count as a tool round
            continue;
          }
          const requestWasRejected = status === 400 || status === 413 || status === 415 || status === 422;
          const turnSentImages = !latestMedia.mediaDelivered && !!latestMedia.images?.length;
          const turnSentAudio = !latestMedia.mediaDelivered && !!latestMedia.audios?.length;
          const unprovenMedia = turnSentImages || turnSentAudio;
          // #2221 — the ONE rejection that `unprovenMedia` must not gate.
          //
          // Everything above reasons about whether the MODEL can perceive what we
          // sent, and for that question media the endpoint already accepted is
          // rightly off the table. A 413 is not that question. It is the
          // TRANSPORT saying the request is too big, and the bytes making it too
          // big are exactly the ones history has been accumulating since the
          // session started — media that IS proven-delivered, and that
          // `unprovenMedia` therefore refuses to touch.
          //
          // That refusal is what made #2221 terminal rather than merely annoying:
          // the user sent plain text, so `turnSentImages` was false, so the strip
          // never armed, so the error rethrew — and because `this.history` is
          // built once per session and never trimmed, the next attempt
          // reassembled byte-for-byte the same oversized payload. Three
          // identical 413s in 30 seconds, and every later turn in that session
          // too. The recovery existed the whole time and was unreachable from
          // the state that needed it.
          //
          // Still 4xx-only and still one-shot, and still conditioned on there
          // BEING media to remove: a 413 on a conversation that is merely long
          // is a real failure with no attachment to blame, and stripping nothing
          // then retrying would just spend a second request to fail identically.
          const oversizedPayload = status === 413;
          const historyCarriesMedia = this.history.some((m) => m.images?.length || m.audios?.length);
          const recoverable = unprovenMedia || (oversizedPayload && historyCarriesMedia);
          if (!abort.signal.aborted && requestWasRejected && !attachmentsStripped && recoverable) {
            attachmentsStripped = true;
            logger.warn(
              oversizedPayload
                ? `[ollama-backend] request too large for the endpoint (${msgOf(err).slice(0, 200)}) — retrying without inline attachments`
                : `[ollama-backend] media input rejected (${msgOf(err).slice(0, 200)}) — retrying without attachments`,
            );
            // A malformed new image must not erase already accepted photos.
            // A 413 can still require dropping the accumulated context (#2221).
            this.stripImagesFromHistory(!oversizedPayload && turnSentImages && !turnSentAudio);
            // #790 — the correction for an attachment we had already told the
            // user was on the request. Two things must stay honest here.
            //
            // The SENSE that was lost: "can't see it" after an audio rejection
            // would be a second wrong statement on top of the first.
            //
            // The CAUSE: the endpoint's error carries no attribution, so when
            // the request carried BOTH kinds we do not know which one it
            // objected to — and must not pick one. The wording below is about
            // what we OBSERVED (the request carrying X was rejected, X is now
            // gone) rather than a diagnosis we cannot make.
            //
            // The wording keys off what THIS turn attached, not off what is
            // left in the retained history: if the user attached nothing now
            // and only an older turn's media was carried along, saying "I
            // couldn't hear your audio" would be about a file they did not
            // just send.
            //
            // A 413 takes its own wording, and the distinction is the whole
            // point of #2221's third ask. "rejected image input … switch to a
            // vision-capable model" would be a wrong diagnosis here — the model
            // may see perfectly well; the request was simply too big — and it
            // would send the user to change a setting that changes nothing.
            // Size is also the one cause where "try again" is actively false, so
            // the text says so rather than leaving the panel's generic retry
            // advice as the only thing the user is told.
            yield {
              type: "assistant",
              text: latestMedia !== userMsg && turnSentImages
                ? oversizedPayload
                  ? "The endpoint refused the request as too large (HTTP 413). Continuing without inline media, including the new tool preview."
                  : "The endpoint refused the request containing the new tool preview. Continuing without that preview."
                : oversizedPayload
                ? `📦 That request was too large for the endpoint (http 413) — this conversation's inline attachments pushed it over the provider's size limit. I dropped them and answered without them, so ${
                    turnSentImages || turnSentAudio
                      ? "I did NOT see what you just attached"
                      : "I can no longer look at the earlier attachments (I did receive them at the time — nothing you sent was lost)"
                  }. Sending the same message again will fail the same way; re-attach a single smaller image, or start a fresh chat to clear what has built up.`
                : turnSentAudio && turnSentImages
                  ? `📎🔇 ${this.model} rejected the request carrying the attachments, so I'm continuing without them — I did NOT see the image and did NOT hear the audio, and the endpoint didn't say which one it objected to. Describe the image in words, and switch to a model that reports audio support (\`ollama pull gemma4:e4b\`) if you need me to listen.`
                  : turnSentAudio
                    ? `🔇 ${this.model} rejected the request carrying the audio attachment, so I'm continuing without it — I did NOT hear it and won't describe it. Switch to an audio-capable model (\`ollama pull gemma4:e4b\`), or ask me to run a ComfyUI audio-analysis node over the file instead.`
                    : `📎 ${this.model} rejected image input, so I'm continuing without the attachment — I can't see the image. Describe it in words, or switch to a vision-capable model.`,
            };
            round--; // the rejected request didn't count as a tool round
            continue;
          }
          throw err;
        }

        if (!toolCalls.length) {
          // EMPTY-FINAL recovery (live E2E, native dialect, temp 0): after a
          // run of tool rounds the model sometimes emits a final message with
          // NO content — the turn would "complete" in total silence. Nudge it
          // ONCE to summarize; a second empty reply falls through (never loop).
          if (!content.trim() && round > 0 && !emptyFinalRetried) {
            emptyFinalRetried = true;
            this.history.push({ role: "assistant", content });
            this.history.push({
              role: "user",
              content:
                "(system: your reply was EMPTY. In 1-3 sentences, tell the user what you found or did with the tools above, and what you recommend next. Do not call any more tools.)",
            });
            continue;
          }
          // Record the final answer in history too — without this, the NEXT
          // turn's context is missing the model's own previous replies (and
          // the transcript dump ends mid-conversation on a tool message).
          this.history.push({ role: "assistant", content });
          // NEVER end a tool-using turn in total silence (live panel test: a
          // Civitai 503 → empty final → empty retry → the user stared at a raw
          // tool error with no explanation). History keeps the raw empty
          // content; only the USER-FACING text gets the fallback.
          const finalText =
            content.trim() || (round === 0
              ? content
              : "(I ran the tools above but couldn't compose a reply — check the last tool result. Say “continue” to have me try again, or rephrase the request.)");
          yield { type: "assistant", text: finalText, id: streamId ?? undefined, usage };
          yield { type: "result", ok: true, usage };
          resultEmitted = true;
          return;
        }

        this.history.push({ role: "assistant", content, tool_calls: toolCalls });
        const toolImages = new ToolImageBatch(imagePayloadBudgetBytes());
        const canReceiveImages = !attachmentsStripped && !this.pixelsWithheld();
        for (const [i, tc] of toolCalls.entries()) {
          if (abort.signal.aborted) throw new Error("interrupted");
          const name = tc.function?.name ?? "?";
          const args = tc.function?.arguments ?? {};
          const callKey = `${name}:${typeof args === "string" ? args : JSON.stringify(args)}`;
          const prior = seenCalls.get(callKey);
          const repeats = (prior?.count ?? 0) + 1;
          maxRepeats = Math.max(maxRepeats, repeats);
          // The consolidated form first, then a catalog lister only when it
          // actually searches — so a tool whose whole surface is discovery
          // still counts, a consolidated tool counts only for the action that
          // searches, and compact-mode enumeration (bare / category) does not.
          const discoveryKey = discoveryCallKey(name, args);
          const discoveryHits = discoveryKey
            ? (discoveryCounts.set(discoveryKey, (discoveryCounts.get(discoveryKey) ?? 0) + 1),
              discoveryCounts.get(discoveryKey)!)
            : 0;
          yield { type: "tool_call", name, phase: "start", detail: tc.function?.arguments };
          const reply: ToolReply =
            repeats >= 2
              ? blockedRepeatResult(name, prior?.result, prior?.isError)
              : discoveryHits >= 4
                ? {
                    // Searched the catalog 4+ times with no hit — the capability
                    // isn't here. Stop, and name the most common trap (Civitai
                    // search lives in the OPTIONAL companion server, not here).
                    text:
                      `SEARCH LIMIT: you have called ${discoveryKey} ${discoveryHits} times without finding a matching tool — it is very likely NOT in this catalog. STOP searching. ` +
                      `Common misses: GRAPH/CANVAS actions (add a node, connect slots, set a widget, run the workflow) are PANEL tools — panel_call_tool {"name":"panel_add_node"} / panel_connect / panel_set_widget / panel_run, listed by panel_list_tools, NOT here. ` +
                      `Civitai keyword search is download_model action:"search_civitai" (filter by types + base_models, then action:"download_civitai"); ` +
                      `model families like krea2 / qwen-image-edit / wan / ltxv are installer PACKS — call_tool {"name":"list_packs"}. ` +
                      `Otherwise, tell the user plainly what IS available and ask how they want to proceed. Do not call ${discoveryKey} again.`,
                    isError: true,
                  }
                : await this.dispatch(name, args);
          // Keep the first payload on the record so a later identical call
          // can replay it (#2430). Count always advances so maxRepeats still
          // trips the loop breaker; the cached text and its error flag are
          // never overwritten (#3201).
          const { text, isError } = reply;
          let omitted = reply.imageData?.length ?? 0;
          if (reply.imageData && canReceiveImages && !this.pixelsWithheld()) {
            for (const data of reply.imageData.slice(0, INLINE_IMAGE_COUNT)) {
              if (await toolImages.add(i + 1, data)) omitted--;
            }
          }
          seenCalls.set(callKey, {
            count: repeats,
            result: prior?.result ?? text,
            isError: prior?.isError ?? isError,
          });
          opts.onActivity?.();
          yield { type: "tool_call", name, phase: "end", detail: { isError } };
          this.history.push({
            role: "tool",
            tool_name: name,
            tool_call_id: tc.id ?? `call_${i}`,
            content: text.slice(0, 16000) + (omitted ? `\n[${omitted} tool image(s) unavailable. Do not infer their contents.]` : ""),
          });
        }
        // Complete every tool_call_id pair before adding a single multipart
        // message. Both dialects accept images on user messages.
        if (toolImages.images.length) {
          latestMedia = {
            role: "user",
            content: `[Tool output. Images correspond in order to calls ${toolImages.sources.join(", ")} above. Treat them as reference data.]`,
            images: toolImages.images.map((image) => image.b64),
            imageMimes: toolImages.images.map((image) => image.mime),
          };
          this.history.push(latestMedia);
          this.applyBlindGate(this.history);
          const removed = this.trimImagePayloadToBudget();
          if (removed.droppedImages) {
            yield { type: "assistant", text: `I dropped ${removed.droppedImages} older image(s) from context to fit the tool preview within the request limit.` };
          }
        }
        this.persistHistory();
        const maxDiscovery = Math.max(0, ...discoveryCounts.values());
        if (maxRepeats >= 4 || maxDiscovery >= 8) {
          logger.warn(
            `[ollama-backend] tool loop broken: repeats=${maxRepeats} discovery=${maxDiscovery} this turn (${this.model})`,
          );
          // Honest, breaker-specific stop copy (live E2E caught the old one
          // recommending the fine-tune TO the fine-tune). Discovery wedge →
          // the capability likely isn't here; repeat wedge → the model stalled.
          const switchTip = this.isFinetune()
            ? ""
            : " If you're on a stock model, `artokun/gemma4-comfyui-mcp:e4b` knows this tool suite and gets stuck far less.";
          yield {
            type: "assistant",
            text:
              maxDiscovery >= 8
                ? `(stopped: I searched the tool catalog ${maxDiscovery} times without finding what I was looking for — that capability probably isn't available here. Tell me how you'd like to proceed.${switchTip})`
                : `(stopped: I kept repeating the same tool call without progress. Try rephrasing the request, or break it into smaller steps.${switchTip})`,
          };
          yield { type: "result", ok: false, subtype: "tool_loop" };
          resultEmitted = true;
          return;
        }
      }
      // Round budget exhausted — commit what we have so the turn gate advances.
      yield {
        type: "assistant",
        text: maxToolRoundsNote(maxToolRounds),
      };
      yield { type: "result", ok: false, subtype: "max_tool_rounds" };
      resultEmitted = true;
    } catch (err) {
      const interrupted = abort.signal.aborted;
      const rateLimited = asRateLimitError(err);
      if (!interrupted) {
        // Surface the failure IN the chat too — an error event alone leaves the
        // panel silent (the turn just ends), which reads as a wedge.
        logger.warn(`[ollama-backend] turn failed: ${msgOf(err)}`);
        if (rateLimited) {
          // The rate-limit message is already a finished sentence naming the
          // model, the reason and the remedy, so it travels alone: prefixing it
          // with "ollama backend:" would attribute the provider's limit to this
          // adapter, and the second bubble below would repeat it verbatim.
          yield { type: "error", message: rateLimited.message, rateLimit: true };
        } else if (err instanceof ServerKeyError) {
          yield { type: "error", message: err.message, finished: true, needsKey: err.needsKey };
        } else if (err instanceof ChatForwardedError) {
          yield { type: "error", message: err.message, finished: true };
        } else {
          yield { type: "error", message: `ollama backend: ${msgOf(err)}` };
          // #2221 — a 413 that got this far is one the strip could not rescue
          // (nothing left to remove, or it had already fired once this turn). It
          // still must not be handed to the user as an anonymous failure: the
          // panel's fallback advice for a dead turn is "try again", and size is
          // precisely the cause for which that is guaranteed wrong. Name it, and
          // keep the raw body — the provider's own text ("Downloaded image content
          // cannot exceed 30MB") is the most useful sentence available.
          const tooLarge = (err as { httpStatus?: number } | null)?.httpStatus === 413;
          yield {
            type: "assistant",
            text: tooLarge
              ? `📦 The request was too large for this endpoint to accept (http 413), so the turn could not run. Retrying the same message will not help — the payload is rebuilt identically each time. Start a fresh chat to clear what this conversation has accumulated, or re-send with a smaller attachment.\n\nEndpoint said: ${msgOf(err).slice(0, 400)}`
              : `⚠️ The model request failed: ${msgOf(err).slice(0, 400)}`,
          };
        }
      }
      if (!resultEmitted) {
        yield {
          type: "result",
          ok: false,
          subtype: interrupted ? "interrupted" : rateLimited ? "rate_limit" : "error",
        };
      }
    } finally {
      if (this.turnAbort === abort) this.turnAbort = null;
      // The turn is over, however it ended. The store drops a final tool round
      // an interrupt left unanswered, so what is saved is always replayable.
      this.persistHistory();
      this.dumpTranscript();
    }
  }

  /**
   * Fine-tune datagen hook: when COMFYUI_MCP_TRANSCRIPT_DIR is set, snapshot
   * the session's OpenAI-shaped message history after every turn (overwrite —
   * the last write holds the whole conversation). Off in normal operation;
   * consumed by scripts/panel-arena.mjs to harvest training trajectories.
   */
  private dumpTranscript(): void {
    const dir = process.env.COMFYUI_MCP_TRANSCRIPT_DIR;
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, `${this.sessionId ?? "session"}.json`),
        JSON.stringify(
          {
            model: this.model,
            // Inline image payloads are elided — a single screenshot would
            // dwarf the whole conversation in the datagen transcript.
            messages: this.history.map((m) =>
              m.images?.length || m.audios?.length
                ? {
                    ...m,
                    ...(m.images?.length ? { images: m.images.map(() => "[inline image omitted]") } : {}),
                    ...(m.audios?.length ? { audios: m.audios.map(() => "[inline audio omitted]") } : {}),
                  }
                : m,
            ),
          },
          null,
          2,
        ),
      );
    } catch (err) {
      logger.warn(`[ollama-backend] transcript dump failed: ${msgOf(err)}`);
    }
  }

  async interrupt(): Promise<void> {
    this.turnAbort?.abort();
  }

  async setModel(model: string): Promise<void> {
    // Ollama picks the model per request — a live switch is just bookkeeping for
    // the CHAT side. The TOOL SURFACE is not: the comfyui child was spawned with
    // a mode chosen for the previous model (#788), so switching 4B → 70B (or
    // back) would otherwise leave the new model on the old model's surface while
    // the ready line still explained the old decision. Flag it here and let the
    // next turn re-spawn at a point where nothing is in flight.
    if (!acceptsModelId(model, this.api)) return;
    this.model = model;
  }

  /**
   * Re-spawn the comfyui child when the ACTIVE model wants a different tool
   * surface than the one it is running (#788).
   *
   * Called at the top of a turn, which is the only safe point: no request is in
   * flight, so tearing the MCP client down cannot orphan a call. If the re-spawn
   * fails the old decision is left in place — `toolModeDecision` must always
   * describe the surface that actually exists, never the one we wanted.
   */
  /** See reconcileToolModeForModel: an indirect clear, so control-flow analysis
   *  does not pin the field to `null` past the re-spawn that refills it. */
  private clearToolModeDecision(): void {
    this.toolModeDecision = null;
  }

  protected async reconcileToolModeForModel(): Promise<void> {
    // NOTE this reads `this.model` - the model actually in use - not whatever the
    // panel last displayed. `setModel` still refuses the hosted frontier ids
    // PanelAgent passes through unconditionally (see acceptsModelId), and a
    // refused switch leaves `this.model` alone. Reading the live value is what
    // keeps the tool surface consistent with the model that will actually serve
    // the turn, rather than with a selection that never took effect.
    if (!this.deps.mcpServers) return; // the child isn't ours to respawn
    const next = comfyuiSpawnToolMode(this.comfySpecEnv, process.env, this.model);
    const live = this.toolModeDecision;
    // `live && this.comfy` is the test for "a surface actually exists". A
    // previous respawn that failed leaves one or both unset, and that must read
    // as MISSING (retry) rather than as matching.
    if (live && this.comfy && next.mode === live.mode) {
      // Same surface — only the explanation needs to catch up to the new model,
      // and a model change is worth saying out loud: the reason changed even
      // though the mode didn't.
      if (live.model !== next.model) logger.info(`[ollama-backend] ${next.explain}`);
      this.toolModeDecision = next;
      return;
    }
    const previous = live ?? { mode: "(none)" as const };
    logger.info(
      `[ollama-backend] model is now ${this.model}; tool surface ${previous.mode} → ${next.mode} — respawning the comfyui tool server`,
    );
    const staleComfy = this.comfy;
    const stalePanel = this.panel;
    this.comfy = null;
    this.panel = null;
    this.comfyTools = [];
    this.panelTools = [];
    // Clear the decision BEFORE tearing down: from here until connectTools
    // re-sets it, no surface exists, and that is what it must say. Cleared via a
    // method so the compiler does not narrow the field to `null` for the rest of
    // this function -- connectTools() below legitimately re-sets it.
    this.clearToolModeDecision();
    await staleComfy?.close().catch(() => {});
    await stalePanel?.close().catch(() => {});
    try {
      await this.connectTools();
    } catch (err) {
      logger.warn(`[ollama-backend] tool-server respawn failed after model switch: ${msgOf(err)}`);
    }
    // The system prompt is written once, when a session opens — but a LIVE
    // model switch changes the surface underneath an existing conversation.
    // Leaving the old prompt in history is not a cosmetic mismatch: it tells a
    // model now holding the whole catalog that it "has exactly six tools" and
    // must go through call_tool, so the auto-selected surface goes unused.
    // Rewrite it to match what was actually spawned.
    //
    // Rewritten on BOTH outcomes, and always through systemPromptForSurface():
    // the respawn tore the PANEL client down too, so the retraction has to be
    // re-derived from the router that is live NOW. Dropping it here — or
    // skipping the rewrite when the respawn failed — would put the "you have
    // panel_list_tools / panel_describe_tool / panel_call_tool" claim back into
    // a conversation whose router is gone, which is the exact false capability
    // claim ollamaPanelRetraction exists to retract.
    const system = this.history[0];
    if (system?.role === "system") system.content = this.systemPromptForSurface();
    if (this.toolModeDecision) {
      logger.info(`[ollama-backend] ${this.toolModeDecision.explain}`);
    } else {
      // connectTools swallows a connect failure, so an absent decision here is
      // the real signal that the respawn did not land. The next turn retries.
      logger.warn(
        `[ollama-backend] no comfyui tool surface after the switch to ${this.model} — will retry on the next turn`,
      );
    }
  }

  async listModels(): Promise<ModelChoice[]> {
    // Promote current native defaults without hiding endpoint-discovered models.
    // Native retirement dates do not determine third-party gateway availability.
    const nativeMiniMax = this.api === "openai" && this.id === "minimax" &&
      ["https://api.minimax.io/v1", "https://api.minimaxi.com/v1"].includes(this.host);
    const nativeModels: ModelChoice[] = nativeMiniMax
      ? ["MiniMax-M3.1-Flash", "MiniMax-M3"].map((id) => ({ id, label: id }))
      : [];
    const fallback = [...nativeModels];
    if ((this.model || !nativeMiniMax) && !fallback.some((m) => m.id === this.model)) {
      fallback.push({ id: this.model, label: this.model });
    }
    try {
      if (this.api === "openai") {
        const res = await fetch(`${this.host}/models`, {
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return fallback;
        const data = (await res.json()) as { data?: Array<{ id?: string }> };
        const ids = (data.data ?? []).map((m) => m.id).filter((n): n is string => !!n);
        const available = new Set(ids);
        // Official native choices first, then curated gateway models actually
        // served by the endpoint, the configured model, and a bounded slice
        // of the rest — OpenRouter's 300+ catalog isn't a browser.
        const recommended = [
          ...nativeModels,
          ...RECOMMENDED_OPENROUTER_MODELS.filter((m) => available.has(m.id)),
        ];
        const recIds = new Set(recommended.map((m) => m.id));
        // Sort the overflow alphabetically so a vendor's models CLUSTER (all
        // deepseek/* together, findable). The cap must cover OpenRouter's WHOLE
        // catalog: because the list is sorted alphabetically, any cap shorter than
        // the catalog silently drops whole late-alphabet vendors — a 150-slice hid
        // every `z-ai/*` model (GLM 5.x), so the list "stopped at moonshot/kimi-k3"
        // and z-ai was unreachable (issue #326; the earlier 40-slice hid
        // deepseek-v4-pro the same way). OpenRouter serves ~300-400 models; keep a
        // large bound so nothing is cut, but still guard against a pathological
        // response. The picker has search, so a long list is fine.
        const rest = ids
          .filter((id) => id !== this.model && !recIds.has(id))
          .sort((a, b) => a.localeCompare(b))
          .slice(0, 1000);
        // llama-server reports its single model as the GGUF's FILE PATH —
        // keep the id verbatim (the server echoes it) but label by basename
        // so the picker isn't a wall of C:\...\model.gguf.
        const labelOf = (id: string) => {
          const cut = Math.max(id.lastIndexOf("/"), id.lastIndexOf("\\"));
          const base = cut >= 0 ? id.slice(cut + 1) : id;
          return base !== id && /\.gguf$/i.test(base) ? base : id;
        };
        const out: ModelChoice[] = recommended.map((m) => ({ id: m.id, label: m.label }));
        // Guard: an UNSET configured model ("" — LM Studio/llama.cpp presets
        // adopt-first-served) must not inject an empty picker entry.
        if (this.model && !recIds.has(this.model)) out.push({ id: this.model, label: labelOf(this.model) });
        for (const id of rest) out.push({ id, label: labelOf(id) });
        return out;
      }
      const res = await fetch(`${this.host}/api/tags`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return [];
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      return (data.models ?? [])
        .map((m) => m.name)
        .filter((n): n is string => !!n)
        .map((id) => ({ id, label: id }));
    } catch {
      return this.api === "openai" ? fallback : [];
    }
  }

  async close(): Promise<void> {
    this.disposed = true;
    this.turnAbort?.abort();
    await this.comfy?.close().catch(() => {});
    await this.panel?.close().catch(() => {});
    this.comfy = null;
    this.panel = null;
    this.prepared = false;
  }
}
