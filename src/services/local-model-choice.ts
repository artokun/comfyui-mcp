// Which model a local server can really answer with. A server that runs is not enough:
// the first message fails when the model we would ask for isn't installed.
//
// The person's own choice is never replaced, only reported as missing. Without a choice
// we take our default, or else an installed chat model that can use tools.
import { totalmem } from "node:os";
import { logger } from "../utils/logger.js";

/** Our fine-tune, and the model used when nobody chose one. */
export const DEFAULT_OLLAMA_MODEL = "artokun/gemma4-comfyui-mcp:e4b";
const OUR_MODELS = "artokun/gemma4-comfyui-mcp:";

export type LocalModelState =
  /** Ready with `model`. `insteadOf` is our default when that one isn't installed. */
  | { kind: "ready"; model: string; insteadOf?: string }
  /** The person's choice isn't installed. `installed` are the chat models that are. */
  | { kind: "missing"; model: string; installed: string[] }
  /** The server answers, but has no chat model. */
  | { kind: "none" }
  /** Chat models are installed, but none can use tools. */
  | { kind: "no-tools"; installed: string[] }
  /** Only models that run on Ollama's servers. Those are never picked for the person. */
  | { kind: "cloud-only"; installed: string[] }
  /** The server didn't answer, or not in a form we know. */
  | { kind: "unknown" };

export interface LocalModelQuery {
  address: string;
  /** The person's choice: environment, saved setting or the panel's model menu. */
  chosen?: string;
  /** Models the person pinned in the panel's settings, tried first. */
  preferred?: string[];
  /** Nobody chose it, but a conversation runs on it. Kept for as long as it is installed. */
  inUse?: string;
  timeoutMs?: number;
  /** This computer's memory in bytes. */
  memory?: number;
  fetchImpl?: typeof fetch;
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
    if (!q.chosen && q.inUse && all.some((m) => m.name === q.inUse)) {
      return { kind: "ready", model: q.inUse, ...(hasWanted ? {} : { insteadOf: wanted }) };
    }
    if (hasWanted) return { kind: "ready", model: wanted };
    if (!all.length) return { kind: "none" };

    const local = all.filter((m) => !m.remote_host).map((m) => m.name);
    // Another computer doesn't say how much memory it has. More than this fits on few cards.
    const memory = onThisComputer(q.address) ? (q.memory ?? totalmem()) : 24e9;
    const inMemory = await loadedNow(q);
    const tooBig = new Set(all.filter((m) => (m.size ?? 0) > memory).map((m) => m.name));
    const rank = (name: string) => {
      const pinned = q.preferred?.indexOf(name) ?? -1;
      return pinned >= 0 ? pinned - 1000 : inMemory.has(name) ? -2 : tooBig.has(name) ? 1 : name.startsWith(OUR_MODELS) ? -1 : 0;
    };
    // One that is loaded answers at once. Otherwise Ollama's own order. A model that can't fit in memory comes last.
    const candidates = [...local].sort((a, b) => rank(a) - rank(b));
    const chat: string[] = [];
    let unsure: string | undefined;
    for (const model of candidates) {
      const { capabilities } = await showOllamaModel(model, q);
      if (capabilities && !capabilities.includes("completion")) continue; // embeddings, images, speech
      chat.push(model);
      if (q.chosen) continue;
      if (capabilities?.includes("tools")) return { kind: "ready", model, insteadOf: wanted };
      // An Ollama from before capabilities existed doesn't say. Better than a dead end.
      if (!capabilities) unsure ??= model;
    }
    const cloud = all.filter((m) => m.remote_host).map((m) => m.name);
    if (q.chosen) {
      const installed = [...chat, ...cloud];
      return installed.length ? { kind: "missing", model: q.chosen, installed } : { kind: "none" };
    }
    if (unsure) return { kind: "ready", model: unsure, insteadOf: wanted };
    if (cloud.length) return { kind: "cloud-only", installed: cloud };
    return chat.length ? { kind: "no-tools", installed: chat } : { kind: "none" };
  } catch (err) {
    return gaveUp("Ollama", err);
  }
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
