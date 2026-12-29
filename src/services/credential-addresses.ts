// The one place that decides which address a key or login may go to. It covers the
// credentials whose address can change while the bridge runs: the keys for Ollama and the
// Custom endpoint, the OpenRouter key, the login for ComfyUI and the Comfy API key.
//
// mayCarry() is the rule. Every request with one of these credentials asks it
// (credential-addresses.test.ts checks that none is read or sent anywhere else).

import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { comfyuiEnvFilePath, freshSecretValue, parseEnvFile } from "../env-file.js";
import { isSignInPage } from "../utils/fetch-following.js";
import { logger } from "../utils/logger.js";
import { normalizeOllamaAddress } from "./ollama-address.js";
import { assertNotWritingRealHomeInTests } from "./test-isolation-guard.js";

export const PROVIDER_KEYS = ["COMFYUI_MCP_OLLAMA_API_KEY", "COMFYUI_MCP_CUSTOM_API_KEY"] as const;
export const COMFYUI_LOGIN = [
  "COMFYUI_AUTH_TOKEN",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET",
  "COMFY_API_KEY",
] as const;
/** Not a login: the tunnel and the pairing key, with which a page can use the agent. Asked by
 *  the same rule, and it doesn't depend on whether a login is set. */
export const COMFYUI_PAIRING = "COMFYUI_PAIRING";
export type AddressedCredential =
  | typeof COMFYUI_PAIRING
  | "OPENROUTER_API_KEY"
  | (typeof PROVIDER_KEYS)[number]
  | (typeof COMFYUI_LOGIN)[number];

export const OPENROUTER_ORIGIN = "https://openrouter.ai";

/** Hosted services with an OpenAI-compatible API. Exact hosts, https on its usual port. */
const KNOWN_PROVIDERS = new Set(
  [
    "openrouter.ai",
    "api.openai.com",
    "api.deepseek.com",
    "api.together.ai",
    "api.together.xyz",
    "api.groq.com",
    "api.mistral.ai",
    "api.fireworks.ai",
    "api.cerebras.ai",
    "api.deepinfra.com",
    "api.x.ai",
    "ollama.com",
    "generativelanguage.googleapis.com",
    "router.huggingface.co",
    "integrate.api.nvidia.com",
    "api.perplexity.ai",
    "api.moonshot.ai",
    "api.moonshot.cn",
    "api.z.ai",
    "api.minimax.io",
    "api.minimaxi.com",
    "api.minimax.cn",
    "dashscope.aliyuncs.com",
    "dashscope-intl.aliyuncs.com",
    "api.siliconflow.com",
    "api.siliconflow.cn",
    "api.sambanova.ai",
    "api.novita.ai",
    "api.tokenfactory.nebius.com",
  ].map((host) => `https://${host}`),
);

export function originOf(address: string | URL | undefined): string | undefined {
  try {
    const url = new URL(String(address));
    if (url.protocol === "ws:") url.protocol = "http:";
    if (url.protocol === "wss:") url.protocol = "https:";
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

let isOwnAddress: (host: string) => boolean = () => false;
/** config.ts knows the IP addresses of this computer. */
export function setOwnAddressCheck(check: (host: string) => boolean): void {
  isOwnAddress = check;
}

function isThisComputer(origin: string): boolean {
  const { hostname } = new URL(origin);
  return hostname === "localhost" || hostname === "[::1]" || hostname === "0.0.0.0" || hostname === "[::]" || /^127\.\d+\.\d+\.\d+$/.test(hostname) || isOwnAddress(hostname);
}

let named: { origin: string; name: string } | undefined;
/** What the person calls the server in use. Shown in the chat, so without markup. */
export function nameServer(address: string, name: unknown): void {
  const origin = originOf(address);
  const plain = typeof name === "string" ? name.replace(/\s+/g, " ").replace(/[\p{C}\x60*_[\]<>|\\]/gu, "").trim().slice(0, 60) : "";
  named = origin && plain ? { origin, name: plain } : undefined;
}

/** What the person calls a server that isn't this computer, or its host, with the port unless
 *  that is Ollama's. */
export function remoteServerName(address: string): string | undefined {
  const origin = originOf(address);
  if (!origin || isThisComputer(origin)) return undefined;
  if (named?.origin === origin) return named.name;
  const { host, hostname, port } = new URL(origin);
  return port === "11434" ? hostname : host;
}

// ── Addresses from the environment and the command line ─────────────────────

const START_ENV = "COMFYUI_MCP_START_COMFYUI_ORIGIN";
const comfyuiStart = new Set<string>();
let unknownStart: string | undefined;

/** Did the bridge before 1.3.0 that restarted into this one leave open who set this address?
 *  A normal start answers it. */
export const startIsUnknown = (address: string): boolean => unknownStart !== undefined && originOf(address) === unknownStart;

/** Was this process started by a bridge, which says in the chat what isn't sent? */
export const bridgeTellsAboutLogin = (): boolean => process.env[START_ENV] !== undefined;

/** COMFYUI_URL follows the target while the bridge runs, and children and the next bridge
 *  inherit it. This tells them which origin it had at the start: "<origin of COMFYUI_URL>
 *  <origins from the start, separated by commas>". It counts only beside that COMFYUI_URL. */
export function comfyuiStartEnv(comfyuiUrl = process.env.COMFYUI_URL): Record<string, string> {
  return { [START_ENV]: `${originOf(comfyuiUrl) ?? "-"} ${[...comfyuiStart].join(",")}` };
}

/** config.ts, when it has resolved the ComfyUI this process starts with. */
export function noteComfyuiStart(address: string, fromCommandLine: boolean): void {
  comfyuiStart.clear();
  unknownStart = undefined;
  const origin = originOf(address);
  const inherited = process.env[START_ENV]?.split(" ");
  const url = originOf(process.env.COMFYUI_URL);
  if (fromCommandLine) {
    if (origin) comfyuiStart.add(origin);
  } else if (inherited && inherited[0] === (url ?? "-")) {
    for (const start of inherited[1]?.split(",") ?? []) if (originOf(start) === start) comfyuiStart.add(start);
  } else if (origin && !(url && Number(process.env.COMFYUI_MCP_RESTART_GEN) > 0 && originOf(parseEnvFile()?.COMFYUI_URL) !== url)) {
    comfyuiStart.add(origin);
  } else {
    // A bridge before 1.3.0 restarted itself and doesn't say whether its COMFYUI_URL is the
    // one it was started with.
    unknownStart = origin;
  }
}

/** `connect <comfyui-url>`, which is read after config.ts was loaded. */
export function addComfyuiStart(address: string): void {
  const origin = originOf(address);
  if (origin) comfyuiStart.add(origin);
}

function startOrigins(name: AddressedCredential): Array<string | undefined> {
  if (name === "COMFYUI_MCP_CUSTOM_API_KEY") return [originOf(process.env.COMFYUI_MCP_CUSTOM_BASE_URL)];
  if (name === "COMFYUI_MCP_OLLAMA_API_KEY") {
    return [process.env.COMFYUI_MCP_OLLAMA_BASE_URL, process.env.OLLAMA_HOST].map((v) =>
      v?.trim() ? originOf(normalizeOllamaAddress(v)) : undefined,
    );
  }
  return [...comfyuiStart];
}

// ── The record ──────────────────────────────────────────────────────────────

interface Entry {
  /** Salted hash of the credential. Another one, also one written into the .env by hand,
   *  starts with an empty entry. */
  hash: string;
  /** Where the credential may go: entered for it, or confirmed by the person. */
  origins: string[];
  /** Where the person was told that it isn't sent. */
  told: string[];
}
/** Lies beside the keys with the same permissions and never holds one. */
interface AddressRecord {
  salt: string;
  credentials: Partial<Record<string, Entry>>;
  /** Ids of pods that RunPod listed for the person's own key. */
  pods: string[];
}

export function credentialAddressesPath(): string {
  return join(dirname(comfyuiEnvFilePath()), "credential-addresses.json");
}

/** Used when the file can't be written: what the person said applies until the bridge ends. */
let unsaved: AddressRecord | undefined;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** A file that can't be read or understood confirms nothing. */
function readRecord(): AddressRecord {
  if (unsaved) return structuredClone(unsaved);
  const record: AddressRecord = { salt: "", credentials: {}, pods: [] };
  try {
    const parsed = JSON.parse(readFileSync(credentialAddressesPath(), "utf-8")) as Partial<AddressRecord> | null;
    for (const [name, entry] of Object.entries(parsed?.credentials ?? {})) {
      record.credentials[name] = { hash: String(entry?.hash), origins: strings(entry?.origins), told: strings(entry?.told) };
    }
    if (typeof parsed?.salt === "string") record.salt = parsed.salt;
    record.pods = strings(parsed?.pods);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn(`[credential-addresses] ${credentialAddressesPath()} can't be read, so no address in it counts.`);
    }
  }
  return record;
}

function change(edit: (record: AddressRecord) => void): void {
  const record = readRecord();
  record.salt ||= randomBytes(16).toString("hex");
  edit(record);
  const path = credentialAddressesPath();
  assertNotWritingRealHomeInTests(path, "the addresses of the keys");
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ version: 1, ...record }, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    unsaved = undefined;
    try {
      chmodSync(path, 0o600); // no-op on Windows ACLs
    } catch {
      /* the file was created with these permissions */
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    unsaved = record;
    logger.warn(
      `[credential-addresses] could not write ${path}: ${err instanceof Error ? err.message : String(err)}. ` +
        "The change applies until the bridge ends.",
    );
  }
}

let comfyApiKey: () => string | undefined = () => undefined;
/** COMFY_API_KEY may also come from a file that only config.ts knows. */
export function setComfyApiKeyReader(read: () => string | undefined): void {
  comfyApiKey = read;
}

let comfyuiLogin: () => { names: AddressedCredential[]; address: string } = () => ({ names: [], address: "" });
/** The parts of the login for ComfyUI that are set, and the address of ComfyUI. config.ts knows both. */
export function setComfyuiLoginReader(read: typeof comfyuiLogin): void {
  comfyuiLogin = read;
}
export const readComfyuiLogin = (): ReturnType<typeof comfyuiLogin> => comfyuiLogin();

/** The value that would be sent now. */
function valueOf(name: string): string {
  if (name === COMFYUI_PAIRING) return "";
  const value =
    name === "COMFY_API_KEY"
      ? comfyApiKey()
      : (COMFYUI_LOGIN as readonly string[]).includes(name)
        ? freshSecretValue(name)
        : process.env[name];
  return value?.trim() ?? "";
}

function entryOf(record: AddressRecord, name: string): Entry {
  const hash = createHash("sha256").update(`${record.salt}\n${name}\n${valueOf(name)}`).digest("hex");
  const entry = record.credentials[name];
  return entry?.hash === hash ? entry : (record.credentials[name] = { hash, origins: [], told: [] });
}

/** The person confirmed `address` in the panel, for the credentials that are set now, and the
 *  bridge goes to `used`. It counts only if they saw the whole address: a missing scheme or
 *  port is filled in differently elsewhere. True when the address is new. */
export function confirmAddress(names: readonly AddressedCredential[], address: string, used = address): boolean {
  const origin = originOf(address);
  if (!origin || !/^https?:\/\/[^/\\]/i.test(address.trim()) || origin !== originOf(used)) return false;
  const record = readRecord();
  if (names.every((name) => entryOf(record, name).origins.includes(origin))) return false;
  change((r) => {
    for (const name of names) {
      const entry = entryOf(r, name);
      if (!entry.origins.includes(origin)) entry.origins.push(origin);
    }
  });
  logger.info(`[credential-addresses] ${origin} was confirmed for ${names.join(", ")}`);
  return true;
}

/** The person took the address away. The credential goes to no saved address any more. */
export function forgetAddresses(name: AddressedCredential): void {
  if (readRecord().credentials[name]?.origins.length) change((r) => void (r.credentials[name]!.origins = []));
}

const currentAddress = new Map<string, () => string | undefined>();
/** Where the credential would go now. Read when the person enters it. */
export function setCurrentAddress(names: readonly AddressedCredential[], read: () => string | undefined): void {
  for (const name of names) currentAddress.set(name, read);
}

type EnteredListener = (name: string, origin: string) => void;
const enteredListeners = new Set<EnteredListener>();
/** `origin` is "" when no address was set. */
export function onCredentialEntered(listener: EnteredListener): () => void {
  enteredListeners.add(listener);
  return () => enteredListeners.delete(listener);
}

/** The person has just entered this credential: it belongs to the address that is set now,
 *  and to no earlier one. Does nothing for a key whose address can't change. */
export function credentialEntered(name: string): void {
  const read = currentAddress.get(name);
  if (!read) return;
  const origin = originOf(read()) ?? "";
  change((r) => {
    delete r.credentials[name];
    if (origin) entryOf(r, name).origins.push(origin);
  });
  // After the caller has answered the panel.
  queueMicrotask(() => {
    for (const listener of enteredListeners) listener(name, origin);
  });
}

/** RunPod listed these pods for the person's own key. */
export function noteOwnPods(ids: readonly string[]): void {
  const known = readRecord().pods;
  const fresh = ids.filter((id) => /^[a-z0-9]+$/i.test(id) && !known.includes(id));
  if (fresh.length) change((r) => void (r.pods = [...r.pods, ...fresh].slice(-200)));
}

export function podIdOf(address: string | undefined): string | undefined {
  const origin = originOf(address);
  return origin && /^https:\/\/([a-z0-9]+)-\d+\.proxy\.runpod\.net$/.exec(origin)?.[1];
}

// ── The rule ────────────────────────────────────────────────────────────────

/** May this credential go to this address? */
export function mayCarry(name: AddressedCredential, address: string | URL | undefined): boolean {
  const origin = originOf(address);
  if (!origin) return false;
  if (name === "OPENROUTER_API_KEY") return origin === OPENROUTER_ORIGIN;
  if (isThisComputer(origin) || startOrigins(name).includes(origin)) return true;
  if ((PROVIDER_KEYS as readonly string[]).includes(name) && KNOWN_PROVIDERS.has(origin)) return true;
  const record = readRecord();
  if (entryOf(record, name).origins.includes(origin)) return true;
  const forComfyui = name === COMFYUI_PAIRING || (COMFYUI_LOGIN as readonly string[]).includes(name);
  const pod = forComfyui ? podIdOf(origin) : undefined;
  return pod !== undefined && record.pods.some((id) => id.toLowerCase() === pod);
}

/** Was this address set for the credential, at the start or by the person? Being on this
 *  computer isn't enough, unlike in `mayCarry`. */
export function isSetFor(name: AddressedCredential, address: string): boolean {
  const origin = originOf(address);
  return !!origin && (startOrigins(name).includes(origin) || entryOf(readRecord(), name).origins.includes(origin));
}

/** Of these credentials, those that aren't sent to this address and that the person hasn't
 *  been told about yet. They count as told from now on. */
export function takeUntold<T extends AddressedCredential>(names: readonly T[], address: string): T[] {
  const origin = originOf(address);
  if (!origin) return [];
  const record = readRecord();
  const untold = names.filter((name) => !mayCarry(name, origin) && !entryOf(record, name).told.includes(origin));
  if (untold.length) {
    change((r) => {
      for (const name of untold) {
        const entry = entryOf(r, name);
        entry.told = [...entry.told, origin].slice(-50);
      }
    });
    logger.info(`[credential-addresses] ${untold.join(", ")} isn't sent to ${origin}: not confirmed`);
  }
  return untold;
}

type RedirectListener = (from: string, to: string, signIn: boolean) => void;
const redirectListeners = new Set<RedirectListener>();
const redirectsSeen = new Map<string, Parameters<RedirectListener>>();
/** ComfyUI forwarded a request to another origin, where the login didn't go. `signIn`: to a
 *  sign-in page, so the login wasn't accepted. */
export function onLoginHeldAtRedirect(listener: RedirectListener): () => void {
  // ComfyUI may have been asked before anybody listens.
  for (const seen of redirectsSeen.values()) listener(...seen);
  redirectListeners.add(listener);
  return () => redirectListeners.delete(listener);
}
export function reportLoginHeldAtRedirect(from: string, to: string): void {
  const [a, b] = [originOf(from), originOf(to)];
  if (!a || !b || redirectsSeen.has(`${a} ${b}`)) return;
  const seen: Parameters<RedirectListener> = [a, b, isSignInPage(to)];
  redirectsSeen.set(`${a} ${b}`, seen);
  logger.info(`[credential-addresses] ${a} forwards to ${b}; the login isn't sent along`);
  for (const listener of redirectListeners) listener(...seen);
}

export function resetCredentialAddressesForTests(): void {
  unsaved = undefined;
  comfyuiStart.clear();
  unknownStart = undefined;
  redirectsSeen.clear();
  named = undefined;
}
