// Which model a local server can really answer with. A server that runs is not enough:
// the first message fails when the model we would ask for isn't installed.
//
// The person's own choice is never replaced, only reported as missing. Without a choice
// ("Auto") `autoOrder` decides.
import { totalmem } from "node:os";
import { logger } from "../utils/logger.js";
import type { ScannedModel } from "./model-server-scan.js";

/** Our fine-tune, and the model used when nobody chose one. */
export const DEFAULT_OLLAMA_MODEL = "artokun/gemma4-comfyui-mcp:e4b";
const OUR_MODELS = "artokun/gemma4-comfyui-mcp:";

/** Auto loads nothing bigger than this. It fits on few cards, and loading it pushes out the
 *  model that others on that server use. */
const AUTO_MAX_BYTES = 20e9;
/** One that doesn't show its size counts as large. */
const isLarge = (m: { size?: number }) => !((m.size ?? Infinity) <= AUTO_MAX_BYTES);

export type LocalModelState =
  /** Ready with `model`. `insteadOf` is our default when that one isn't installed on this
   *  computer. `big`: Auto uses it only because it is loaded. */
  | { kind: "ready"; model: string; insteadOf?: string; big?: true }
  /** The person's choice isn't installed. `installed` are the chat models that are. */
  | { kind: "missing"; model: string; installed: string[] }
  /** The server answers, but has no chat model. */
  | { kind: "none" }
  /** Chat models are installed, but none can use tools. */
  | { kind: "no-tools"; installed: string[] }
  /** Only models that run on Ollama's servers. Those are never picked for the person. */
  | { kind: "cloud-only"; installed: string[] }
  /** Only models that Auto doesn't load, because they are too large or their size isn't known.
   *  `offer` is the one to suggest: the smallest, or the only one. */
  | { kind: "too-big"; installed: string[]; offer?: { model: string; size?: number } }
  /** The server didn't answer, or not in a form we know. */
  | { kind: "unknown" };

export interface LocalModelQuery {
  address: string;
  /** The person's choice: environment, saved setting or the panel's model menu. */
  chosen?: string;
  /** Models the person pinned in the panel's settings, tried first. */
  preferred?: string[];
  /** The model that was last used on this server. */
  lastUsed?: string;
  /** Nobody chose it, but a conversation runs on it. Kept for as long as it is installed. */
  inUse?: string;
  timeoutMs?: number;
  /** This computer's memory in bytes. */
  memory?: number;
  fetchImpl?: typeof fetch;
}

interface Candidate {
  name: string;
  size?: number;
  loaded?: boolean;
}

/** Auto's order: a model that is loaded, the one last used on this server, one the person
 *  pinned, our own, then the smallest. Without those that may not be loaded unasked: a large
 *  one, or one of unknown size, unless it is loaded already or the person has named it. */
export function autoOrder<T extends Candidate>(models: T[], q: { lastUsed?: string; preferred?: string[]; memory?: number } = {}): T[] {
  const named = [q.lastUsed, ...(q.preferred ?? [])];
  const rank = (m: T) =>
    m.loaded ? (m.name === q.lastUsed ? 0 : 1)
    : named.includes(m.name) ? 2 + named.indexOf(m.name)
    : (m.size ?? 0) > (q.memory ?? Infinity) ? 1e6 + 1
    : m.name === DEFAULT_OLLAMA_MODEL ? 1e6 - 1
    : m.name.startsWith(OUR_MODELS) ? 1e6 - 0.5
    : 1e6;
  return models
    .filter((m) => m.loaded || named.includes(m.name) || !isLarge(m))
    .sort((a, b) => rank(a) - rank(b) || (a.size ?? Infinity) - (b.size ?? Infinity) || 0);
}

function tooBigState(models: Candidate[]): LocalModelState {
  const [smallest] = models.filter((m) => m.size !== undefined).sort((a, b) => a.size! - b.size!);
  const offer = smallest ?? (models.length === 1 ? models[0] : undefined);
  return {
    kind: "too-big",
    installed: models.map((m) => m.name),
    ...(offer ? { offer: { model: offer.name, ...(offer.size === undefined ? {} : { size: offer.size }) } } : {}),
  };
}

/** Only then does this computer's memory say anything about the server's. */
function onThisComputer(address: string): boolean {
  try {
    return /^(localhost|127\.[\d.]+|\[::1\])$/i.test(new URL(address).hostname);
  } catch {
    return false;
  }
}

const root = (address: string) => address.replace(/\/+$/, "").replace(/\/v1$/i, "");

async function getJson(url: string, q: LocalModelQuery, body?: unknown): Promise<{ status: number; json: unknown }> {
  const response = await (q.fetchImpl ?? fetch)(url, {
    ...(body === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(q.timeoutMs ?? 5000),
  });
  return { status: response.status, json: response.ok ? await response.json() : null };
}

function gaveUp(server: string, err: unknown): LocalModelState {
  logger.debug(`[local-model] ${server} did not say which models it has: ${err instanceof Error ? err.message : String(err)}`);
  return { kind: "unknown" };
}

/** `/api/show` answers 404 for a model that isn't installed. It also knows cloud models
 *  and short names, which the `/api/tags` list doesn't spell out. */
async function showOllamaModel(model: string, q: LocalModelQuery): Promise<{ missing: boolean; capabilities?: string[] }> {
  const { status, json } = await getJson(`${root(q.address)}/api/show`, q, { model });
  const caps = (json as { capabilities?: unknown } | null)?.capabilities;
  return {
    missing: status === 404,
    ...(Array.isArray(caps) && caps.length ? { capabilities: caps.filter((c): c is string => typeof c === "string") } : {}),
  };
}

/** The models in the server's memory. An older Ollama doesn't say. */
async function loadedNow(q: LocalModelQuery): Promise<Set<string>> {
  try {
    const { json } = await getJson(`${root(q.address)}/api/ps`, { ...q, timeoutMs: 1000 });
    const models = (json as { models?: Array<{ name?: string }> } | null)?.models;
    return new Set((Array.isArray(models) ? models : []).flatMap((m) => m?.name ?? []));
  } catch {
    return new Set(); // only the order of preference gets lost
  }
}

export async function ollamaModelState(q: LocalModelQuery): Promise<LocalModelState> {
  try {
    const listed = (await getJson(`${root(q.address)}/api/tags`, q)).json as {
      models?: Array<{ name?: string; remote_host?: string; size?: number }>;
    } | null;
    if (!Array.isArray(listed?.models)) return { kind: "unknown" };
    const all = listed.models.filter((m): m is { name: string; remote_host?: string; size?: number } => !!m?.name);

    const wanted = q.chosen || DEFAULT_OLLAMA_MODEL;
    const hasWanted = all.some((m) => m.name === wanted) || !(await showOllamaModel(wanted, q)).missing;
    if (hasWanted && q.chosen) return { kind: "ready", model: wanted };
    const here = onThisComputer(q.address);
    const inMemory = q.chosen ? new Set<string>() : await loadedNow(q);
    const local = all.filter((m) => !m.remote_host).map((m) => ({ ...m, loaded: inMemory.has(m.name) }));
    const auto = autoOrder(local, { ...q, memory: here ? (q.memory ?? totalmem()) : undefined });
    const large = local.filter((m) => !auto.includes(m));
    const ready = (model: string): LocalModelState => ({
      kind: "ready",
      model,
      ...(hasWanted || !here ? {} : { insteadOf: wanted }),
      ...(isLarge(all.find((m) => m.name === model) ?? {}) ? { big: true as const } : {}),
    });
    if (!q.chosen && q.inUse && auto.some((m) => m.name === q.inUse)) return ready(q.inUse);
    // On this computer our own model is the default, whatever another program has loaded.
    if (!q.chosen && hasWanted && here) return ready(wanted);
    if (!all.length) return { kind: "none" };

    const chat: string[] = [];
    let unsure: string | undefined;
    for (const { name: model } of q.chosen ? [...auto, ...large] : auto) {
      const { capabilities } = await showOllamaModel(model, q);
      if (capabilities && !capabilities.includes("completion")) continue; // embeddings, images, speech
      chat.push(model);
      if (q.chosen) continue;
      if (capabilities?.includes("tools")) return ready(model);
      // An Ollama from before capabilities existed doesn't say. Better than a dead end.
      if (!capabilities) unsure ??= model;
    }
    const cloud = all.filter((m) => m.remote_host).map((m) => m.name);
    if (q.chosen) {
      const installed = [...chat, ...cloud];
      return installed.length ? { kind: "missing", model: q.chosen, installed } : { kind: "none" };
    }
    if (unsure) return ready(unsure);
    const tooBig: Candidate[] = [];
    for (const m of large) {
      const { name: model } = m;
      const { capabilities } = await showOllamaModel(model, q);
      if (!capabilities || (capabilities.includes("completion") && capabilities.includes("tools"))) tooBig.push(m);
      else if (capabilities.includes("completion")) chat.push(model);
    }
    if (tooBig.length) return tooBigState(tooBig);
    if (cloud.length) return { kind: "cloud-only", installed: cloud };
    return chat.length ? { kind: "no-tools", installed: chat } : { kind: "none" };
  } catch (err) {
    return gaveUp("Ollama", err);
  }
}

/** A server with only the OpenAI-compatible API, from what a scan found there. Most of them
 *  don't say how large a model is or which one is loaded. There the person picks once, and
 *  Auto goes back to that one. */
export function openaiModelState(models: ScannedModel[], q: Pick<LocalModelQuery, "chosen" | "inUse" | "lastUsed" | "preferred">): LocalModelState {
  if (q.chosen) return { kind: "ready", model: q.chosen };
  const usable = models.filter((m) => m.tools !== false && !m.cloud).map((m) => ({ ...m, name: m.id }));
  if (!usable.length) return { kind: "unknown" };
  const auto = autoOrder(usable, q);
  const used = auto.find((m) => m.name === q.inUse) ?? auto[0];
  return used
    ? { kind: "ready", model: used.name, ...(isLarge(used) ? { big: true as const } : {}) }
    : tooBigState(usable);
}

/** LM Studio gives every chat model at least basic tool use, so any will do. The ones
 *  made for tools come first, and one that is already loaded before the rest. */
export async function lmstudioModelState(q: LocalModelQuery): Promise<LocalModelState> {
  try {
    // What the server will answer for: every download, or only what is loaded when
    // loading on demand is switched off.
    const served = (await getJson(`${root(q.address)}/v1/models`, q)).json as { data?: Array<{ id?: string }> } | null;
    if (!Array.isArray(served?.data)) return { kind: "unknown" };
    const ids = served.data.map((m) => m?.id).filter((id): id is string => !!id);
    if (q.chosen && ids.includes(q.chosen)) return { kind: "ready", model: q.chosen };

    type Details = { id?: string; type?: string; state?: string; capabilities?: string[] };
    const details = await getJson(`${root(q.address)}/api/v0/models`, q)
      .then((r) => (r.json as { data?: Details[] } | null)?.data)
      // unknown-ok: without details every served model still counts as a chat model, except
      // by the name LM Studio gives embeddings. Only the order of preference gets lost.
      .catch(() => undefined);
    const known = new Map((Array.isArray(details) ? details : []).map((m) => [m.id, m]));
    const chat = ids.filter((id) => (known.get(id)?.type ?? (/^text-embedding-/i.test(id) ? "embeddings" : "llm")) !== "embeddings");
    if (!chat.length) return { kind: "none" };
    if (q.chosen) return { kind: "missing", model: q.chosen, installed: chat };
    if (q.inUse && chat.includes(q.inUse)) return { kind: "ready", model: q.inUse };
    const rank = (id: string) =>
      (known.get(id)?.capabilities?.includes("tool_use") ? 0 : 2) + (known.get(id)?.state === "loaded" ? 0 : 1);
    return { kind: "ready", model: [...chat].sort((a, b) => rank(a) - rank(b))[0] };
  } catch (err) {
    return gaveUp("LM Studio", err);
  }
}
