// Asks one address which models it has, for the server list in the panel's model picker.
// It only reads: nothing is saved, and the agent keeps the server it uses.
//
// The person types what they have at hand ("gpu-box", "10.0.0.5:11434", "https://host/v1").
// This works out the rest: the port, the scheme, and whether the server speaks Ollama's own
// API or the OpenAI-compatible one.

import { isRefusedHost } from "./model-server-gate.js";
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
  /** It is in the server's memory now, so it answers at once. */
  loaded?: boolean;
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

/** Why nothing answered. Each has its own remedy. */
export type UnreachableReason =
  /** The computer is there, but nothing listens for others on this port. */
  | "refused"
  /** No computer has this name. */
  | "no_host"
  /** Its certificate isn't trusted. */
  | "certificate"
  /** An address of one cable or one cloud machine. The bridge doesn't ask those. */
  | "link_local"
  | "no_answer";

export interface ModelServerScan {
  status: ScanStatus;
  reason?: UnreachableReason;
  /** What to save when a model is picked: complete, with /v1 for the OpenAI-compatible API. */
  address: string;
  api: ModelServerApi;
  /** It is an Ollama server, also when it is used over the OpenAI-compatible API. */
  ollama?: boolean;
  models: ScannedModel[];
  /** The server got a key. */
  keySent?: boolean;
}

export interface ScanOptions {
  /** The key that may go to this address, or none. provider-keys.ts decides. */
  keyFor?: (address: string) => string | undefined;
  timeoutMs?: number;
  /** For the whole scan, which asks a server up to three things. */
  deadlineMs?: number;
  /** Ends the scan early. */
  signal?: AbortSignal;
  /** How long a server that has answered waits for a likelier reading of the address. */
  settleMs?: number;
  fetchImpl?: typeof fetch;
  /** The IP addresses of a name. */
  resolve?: (name: string) => Promise<string[]>;
}

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_MODELS = 2000;
const MAX_NAME = 300;

/** What the person pasted, down to the address: a line that sets OLLAMA_HOST, a command with
 *  an address in it, quotes and stray spaces, the path of one request. */
export function pastedAddress(pasted: string): string {
  const line = /OLLAMA_HOST["']?\s*[=:]\s*["']?([^"'\s]+)/i.exec(pasted)?.[1] ?? /https?:\/\/[^\s"'`<>]+/i.exec(pasted)?.[0] ?? pasted;
  return line
    .replace(/^[\s"'`<(]+|[\s"'`>),;.]+$/g, "")
    .replace(/\s*:\s*(?=\d+(?:\/|$))/, ":")
    .replace(/^(\S+)\s+(?=\d{2,5}$)/, "$1:")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\/v1\/(?:models|chat\/completions|completions|embeddings)$/i, "/v1")
    .replace(/\/api(?:\/(?:tags|chat|generate|show|ps|version|embed|embeddings))?$/i, "");
}

/** On the person's own network, where plain http is usual. */
function isPrivateHost(host: string): boolean {
  if (host.startsWith("[")) return /^\[(?:::1|f[cd])/i.test(host);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    // 100.64.0.0/10 is Tailscale's.
    return /^(?:10|127)\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  }
  return !host.includes(".") || /\.(?:local|localdomain|lan|home|internal|intranet|corp|home\.arpa|ts\.net)$/i.test(host);
}

/** The addresses the text can mean, the likeliest first. Always the host that was typed. */
export function addressCandidates(typed: string): string[] {
  if (!typed.trim()) return [ollamaAddress()];
  const raw = pastedAddress(typed);
  // "Every address of this computer", which means something only to the server itself.
  if (/^(?:https?:\/\/)?(?:0\.0\.0\.0|\[::\]|::$)/i.test(raw)) return [];
  let url: URL;
  try {
    url = new URL(raw && normalizeOllamaAddress(raw));
  } catch {
    return [];
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) return [];
  // It would be saved with the address, and the chat can't use such an address either.
  if (url.username || url.password) return [];
  const at = (scheme: "http" | "https", port: string) => {
    const other = new URL(url.href);
    other.protocol = `${scheme}:`;
    other.port = port;
    return other.href.replace(/\/+$/, "");
  };
  const portTyped = /^(?:[a-z][a-z\d+.-]*:\/\/)?(?:[^/@]*@)?(?:\[[^\]]*\]|[^/:?#]*):(\d+)(?:\/|$)/i.exec(raw)?.[1];
  const own = isPrivateHost(url.hostname);
  let list: string[];
  if (raw.includes("://")) {
    // As it is written, or on Ollama's own port.
    const scheme = url.protocol === "https:" ? "https" : "http";
    list = portTyped ? [at(scheme, portTyped)] : [at(scheme, ""), at(scheme, "11434")];
  } else if (portTyped === "443") {
    list = [at("https", "")];
  } else if (portTyped) {
    list = own ? [at("http", portTyped), at("https", portTyped)] : [at("https", portTyped), at("http", portTyped)];
  } else if (own) {
    list = [at("http", "11434"), ...(url.hostname.endsWith(".ts.net") ? [at("https", "")] : []), at("http", "")];
  } else {
    list = [at("https", ""), at("https", "11434"), at("http", "11434")];
  }
  return [...new Set(list)];
}

const root = (address: string) => address.replace(/\/+$/, "").replace(/\/v1$/i, "");

type Answer = { kind: "json"; json: unknown } | { kind: "locked" } | { kind: "other" } | { kind: "silent"; reason: UnreachableReason };

/** fetch hides the cause; with several addresses for one name it hides several. */
function reasonOf(err: unknown): UnreachableReason {
  const { cause } = (err ?? {}) as { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } };
  const codes = [cause?.code, ...(cause?.errors ?? []).map((e) => e?.code)].map(String);
  if (codes.includes("ECONNREFUSED")) return "refused";
  if (codes.some((c) => c === "ENOTFOUND" || c === "EAI_AGAIN")) return "no_host";
  if (codes.some((c) => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(c))) return "certificate";
  return "no_answer";
}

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

async function ask(url: string, key: string | undefined, options: ScanOptions & { signal: AbortSignal }, timeoutMs = options.timeoutMs ?? 5000): Promise<Answer> {
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      // Another address than the one that was typed isn't followed.
      redirect: "manual",
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]),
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
  } catch (err) {
    return { kind: "silent", reason: reasonOf(err) };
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

/** Which models are in the server's memory. A proxy or an older Ollama may not say. */
async function loadedModels(base: string, key: string | undefined, options: ScanOptions & { signal: AbortSignal }): Promise<Set<string>> {
  const answer = await ask(`${base}/api/ps`, key, options, 1000);
  const { models } = ((answer.kind === "json" ? answer.json : undefined) ?? {}) as { models?: unknown };
  return new Set((Array.isArray(models) ? models : []).flatMap((m) => text((m as { name?: unknown } | null)?.name) ?? []));
}

async function scanOne(address: string, options: ScanOptions & { signal: AbortSignal }): Promise<ModelServerScan> {
  const base = root(address);
  const listed = (api: ModelServerApi, models: ScannedModel[], ollama: boolean): ModelServerScan => ({
    status: models.length ? "found" : "empty",
    address: api === "openai" ? `${base}/v1` : base,
    api,
    ...(ollama ? { ollama } : {}),
    models,
  });
  const withLoaded = (models: ScannedModel[], loaded: Set<string>) => models.map((m) => (loaded.has(m.id) ? { ...m, loaded: true } : m));

  const own = await ask(`${base}/api/tags`, undefined, options);
  if (own.kind === "silent") return { status: "unreachable", reason: own.reason, address: base, api: "ollama", models: [] };
  const native = own.kind === "json" ? ollamaModels(own.json) : undefined;
  if (native) return listed("ollama", withLoaded(native, await loadedModels(base, undefined, options)), true);

  // The agent sends a key only over the OpenAI-compatible API, so a server that asks for one
  // is used through that. Ollama's own list, when the key opens it, says more about a model.
  const key = options.keyFor?.(`${base}/v1`);
  const [compatible, detailed, loaded] = await Promise.all([
    ask(`${base}/v1/models`, key, options),
    own.kind === "locked" && key ? ask(`${base}/api/tags`, key, options) : undefined,
    own.kind === "locked" && key ? loadedModels(base, key, options) : new Set<string>(),
  ]);
  const models = compatible.kind === "json" ? openAiModels(compatible.json) : undefined;
  if (models) {
    const known = detailed?.kind === "json" ? ollamaModels(detailed.json) : undefined;
    return { ...listed("openai", known ? withLoaded(known, loaded) : models, !!known), ...(key ? { keySent: true } : {}) };
  }
  if (own.kind === "locked" || compatible.kind === "locked") {
    return { status: "needs_key", address: `${base}/v1`, api: "openai", models: [], keySent: !!key };
  }
  return { status: "not_a_server", address: base, api: "ollama", models: [] };
}

const BEST: readonly ScanStatus[] = ["found", "needs_key", "empty", "not_a_server", "unreachable"];

/** Never throws. An empty `typed` is the server the agent uses when no address is saved. */
export async function scanModelServer(typed: string, options: ScanOptions = {}): Promise<ModelServerScan> {
  const candidates = addressCandidates(typed);
  if (!candidates.length) return { status: "bad_address", address: "", api: "ollama", models: [] };
  const stop = new AbortController();
  const end = () => stop.abort();
  const deadline = setTimeout(end, options.deadlineMs ?? 6000);
  if (options.signal?.aborted) end();
  options.signal?.addEventListener("abort", end, { once: true });
  const finish = (scan: ModelServerScan): ModelServerScan => {
    clearTimeout(deadline);
    options.signal?.removeEventListener("abort", end);
    end();
    return scan;
  };
  const silent = (reason: UnreachableReason): ModelServerScan => ({ status: "unreachable", reason, address: root(candidates[0]), api: "ollama", models: [] });
  const ended = new Promise<"ended">((done) => {
    if (stop.signal.aborted) done("ended");
    stop.signal.addEventListener("abort", () => done("ended"), { once: true });
  });
  // A name that doesn't exist takes Windows almost 3 seconds and a Mac 5 for ".local". A
  // request would only look it up again.
  const refused = await Promise.race([ended, isRefusedHost(new URL(candidates[0]).hostname, options.resolve).catch(() => "no_host" as const)]);
  if (refused) return finish(silent(refused === "ended" ? "no_answer" : refused === true ? "link_local" : refused));
  const scans: ModelServerScan[] = [];
  // Another port of the same computer can stay silent for seconds. A server that has
  // answered doesn't wait for that, only a moment for a likelier address.
  await new Promise<void>((done) => {
    let left = candidates.length;
    candidates.forEach((address, i) => {
      void scanOne(address, { ...options, signal: stop.signal }).then((scan) => {
        scans[i] = scan;
        if (--left === 0) done();
        else if (["found", "needs_key", "empty"].includes(scan.status)) setTimeout(done, options.settleMs ?? 250);
      });
    });
  });
  const answered = scans.filter(Boolean);
  const best = BEST.flatMap((status) => answered.filter((scan) => scan.status === status))[0];
  if (best.status !== "unreachable") return finish(best);
  const untrusted = answered.find((scan) => scan.reason === "certificate");
  return finish(untrusted ?? best);
}
