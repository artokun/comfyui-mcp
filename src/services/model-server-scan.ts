// Asks one address which models it has, for the server list in the panel's model picker.
// It only reads: nothing is saved, and the agent keeps the server it uses.
//
// The person types what they have at hand ("gpu-box", "10.0.0.5:11434", "https://host/v1").
// This works out the rest: the port, the scheme, and whether the server speaks Ollama's own
// API or the OpenAI-compatible one.

import { normalizeOllamaAddress, ollamaAddress } from "./ollama-address.js";

export type ModelServerApi = "ollama" | "openai";

export interface ScannedModel {
  id: string;
  /** Bytes on disk. */
  size?: number;
  /** As the server writes it, "7.6B". */
  params?: string;
  /** False when the server says the model can't use tools. The agent needs them. */
  tools?: boolean;
  /** It runs on Ollama's own servers, so the chat goes there. */
  cloud?: boolean;
}

export type ScanStatus =
  /** `models` has at least one chat model. */
  | "found"
  /** The server answers and has no chat model. */
  | "empty"
  /** 401 or 403. With `keySent`, the server didn't accept the key. */
  | "needs_key"
  /** Something answers, but it lists no models. */
  | "not_a_server"
  | "unreachable"
  /** The text can't be read as an address. */
  | "bad_address";

export interface ModelServerScan {
  status: ScanStatus;
  /** What to save when a model is picked: complete, with /v1 for the OpenAI-compatible API. */
  address: string;
  api: ModelServerApi;
  models: ScannedModel[];
  /** The server got a key. */
  keySent?: boolean;
}

export interface ScanOptions {
  /** A key the person has just entered. It goes to the address as it is written, and no
   *  other reading of it is tried. */
  key?: string;
  /** The key that may go to this address, or none. provider-keys.ts decides. */
  keyFor?: (address: string) => string | undefined;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_MODELS = 2000;
const MAX_NAME = 300;

/** The addresses the text can mean, the likeliest first. Always the host that was typed. */
export function addressCandidates(typed: string): string[] {
  const raw = typed.trim().replace(/^["']+|["']+$/g, "");
  if (!raw) return [ollamaAddress()];
  const first = normalizeOllamaAddress(raw);
  let url: URL;
  try {
    url = new URL(first);
  } catch {
    return [];
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) return [];
  const others: string[] = [];
  const hostTyped = /^(?:[a-z][a-z\d+.-]*:\/\/)?(?:[^/@]*@)?(\[[^\]]*\]|[^/:?#]*)(:\d+)?/i.exec(raw);
  const portTyped = !!hostTyped?.[2];
  if (!portTyped && raw.includes("://")) {
    // "http://gpu-box": port 80 as written, or Ollama's own.
    if (url.protocol === "http:") {
      const own = new URL(first);
      own.port = "11434";
      others.push(own.href.replace(/\/+$/, ""));
    }
  } else if (!portTyped && /[a-z]\.[a-z]/i.test(url.hostname)) {
    // "models.example.com": Ollama's port, or a web address behind https.
    const web = new URL(first);
    web.port = "";
    web.protocol = "https:";
    others.push(web.href.replace(/\/+$/, ""));
  }
  return [...new Set([first, ...others])];
}

const root = (address: string) => address.replace(/\/+$/, "").replace(/\/v1$/i, "");

type Answer = { kind: "json"; json: unknown } | { kind: "locked" } | { kind: "other" } | { kind: "silent" };

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    parts.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf-8"));
  } catch {
    return undefined;
  }
}

async function ask(url: string, key: string | undefined, options: ScanOptions): Promise<Answer> {
  try {
    const target = new URL(url);
    // fetch refuses an address with a user and password in it.
    const login = target.username || target.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}`).toString("base64")}`
      : undefined;
    target.username = "";
    target.password = "";
    const authorization = key ? `Bearer ${key}` : login;
    const response = await (options.fetchImpl ?? fetch)(target.href, {
      headers: { accept: "application/json", ...(authorization ? { authorization } : {}) },
      // Another address than the one that was typed isn't followed.
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? 6000),
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      return { kind: "locked" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { kind: "other" };
    }
    return { kind: "json", json: await readJson(response) };
  } catch {
    return { kind: "silent" };
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_NAME) : undefined;

/** Ollama's list. llama.cpp answers the same path with `data` beside `models`, but it can't
 *  chat over Ollama's API, so that one counts as OpenAI-compatible. */
function ollamaModels(json: unknown): ScannedModel[] | undefined {
  const { models, data } = (json ?? {}) as { models?: unknown; data?: unknown };
  if (!Array.isArray(models) || Array.isArray(data)) return undefined;
  return models.slice(0, MAX_MODELS).flatMap((entry): ScannedModel[] => {
    const m = (entry ?? {}) as { name?: unknown; size?: unknown; remote_host?: unknown; capabilities?: unknown; details?: { parameter_size?: unknown } };
    const id = text(m.name);
    if (!id) return [];
    const can = Array.isArray(m.capabilities) && m.capabilities.length ? m.capabilities : undefined;
    if (can && !can.includes("completion")) return []; // embeddings, images, speech
    const params = text(m.details?.parameter_size);
    return [{
      id,
      ...(typeof m.size === "number" && m.size > 0 && !m.remote_host ? { size: m.size } : {}),
      ...(params ? { params } : {}),
      ...(can ? { tools: can.includes("tools") } : {}),
      ...(m.remote_host ? { cloud: true } : {}),
    }];
  });
}

function openAiModels(json: unknown): ScannedModel[] | undefined {
  const { data } = (json ?? {}) as { data?: unknown };
  if (!Array.isArray(data)) return undefined;
  return data.slice(0, MAX_MODELS).flatMap((entry): ScannedModel[] => {
    const id = text((entry as { id?: unknown } | null)?.id);
    return id && !/^text-embedding-/i.test(id) ? [{ id }] : [];
  });
}

async function scanOne(address: string, options: ScanOptions): Promise<ModelServerScan> {
  const base = root(address);
  const listed = (api: ModelServerApi, models: ScannedModel[]): ModelServerScan => ({
    status: models.length ? "found" : "empty",
    address: api === "openai" ? `${base}/v1` : base,
    api,
    models,
  });
  const own = await ask(`${base}/api/tags`, undefined, options);
  if (own.kind === "silent") return { status: "unreachable", address: base, api: "ollama", models: [] };
  const native = own.kind === "json" ? ollamaModels(own.json) : undefined;
  if (native) return listed("ollama", native);

  // The agent sends a key only over the OpenAI-compatible API, so a server that asks for one
  // is used through that.
  const key = options.key || options.keyFor?.(`${base}/v1`);
  const compatible = await ask(`${base}/v1/models`, key, options);
  const models = compatible.kind === "json" ? openAiModels(compatible.json) : undefined;
  if (models) return { ...listed("openai", models), ...(key ? { keySent: true } : {}) };
  const status = own.kind === "locked" || compatible.kind === "locked" ? "needs_key" : "not_a_server";
  return {
    status,
    address: status === "needs_key" ? `${base}/v1` : base,
    api: status === "needs_key" ? "openai" : "ollama",
    models: [],
    ...(status === "needs_key" ? { keySent: !!key } : {}),
  };
}

const BEST: readonly ScanStatus[] = ["found", "needs_key", "empty", "not_a_server", "unreachable"];

/** Never throws. An empty `typed` is the server the agent uses when no address is saved. */
export async function scanModelServer(typed: string, options: ScanOptions = {}): Promise<ModelServerScan> {
  const candidates = addressCandidates(typed).slice(0, options.key ? 1 : undefined);
  if (!candidates.length) return { status: "bad_address", address: typed.trim(), api: "ollama", models: [] };
  const scans = await Promise.all(candidates.map((address) => scanOne(address, options)));
  for (const status of BEST) {
    const found = scans.find((scan) => scan.status === status);
    if (found) return found;
  }
  return scans[0];
}
