// Which panel-agent backends share THIS machine's GPU with ComfyUI while a
// render runs — the single locality determination behind the VRAM handoff in
// orchestrator/index.ts (free the local model's VRAM where the server has an
// unload surface, HOLD chats until the render finishes, then warm back).
//
// "Local" = the backend's server answers on a LOOPBACK URL: same machine,
// same GPU. A remote host (e.g. COMFYUI_MCP_LLAMACPP_HOST=http://gpu-box:8080/v1)
// is someone else's VRAM and must NOT be gated — holding those chats would
// stall work for a contention that doesn't exist.
//
// Ollama can be configured to a network address, so its unload and re-warm use the
// stricter sameComputer() instead, and its chats wait unless that says "other".

import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { isLoopbackHost, isOwnHostAddress } from "../config.js";
import { knownAddresses, lookUp } from "./host-addresses.js";

/** Loopback-URL locality test (127/8, localhost, [::1], and IPv4-mapped IPv6),
 *  for explicit HTTP(S) URLs with any port or path. */
export function isLoopbackServerUrl(address: string): boolean {
  if (!/^https?:\/\//i.test(address)) return false;
  const url = URL.parse(address);
  return url !== null && isLoopbackRoute(url.hostname);
}

/** 172.16.0.0/12, where Docker and WSL number their virtual networks. A server there may
 *  well be on this computer although the address isn't one of ours. */
const isVirtualNetwork = (host: string): boolean => /^172\.(1[6-9]|2\d|3[01])\./.test(host);

/** The name in an address that can be looked up. Not one of https, which can be a proxy or
 *  tunnel in front of any computer, this one included. Nor a container's name for its host,
 *  such as host.docker.internal: its address isn't one of ours although the computer is. */
function nameToLookUp(url: URL): string | undefined {
  const host = url.hostname;
  if (url.protocol !== "http:" || isIP(bare(host)) || isOwnHostAddress(host) || /\.internal$/i.test(host)) return undefined;
  return host;
}
const bare = (host: string): string => host.replace(/^\[|\]$/g, "");

/** Debian and Ubuntu give a computer's own name 127.0.1.1. IPv4-mapped IPv6
 *  addresses route to the same IPv4 host and need the same locality treatment. */
const isLoopbackRoute = (host: string): boolean => {
  const value = bare(host).toLowerCase();
  if (value === "localhost" || value === "::1") return true;
  if (isIP(value) === 4) return value.startsWith("127.");
  if (isIP(value) !== 6 || !value.startsWith("::ffff:")) return false;
  const mapped = value.slice("::ffff:".length);
  if (isIP(mapped) === 4) return mapped.startsWith("127.");
  const halves = mapped.split(":");
  if (halves.length !== 2 || halves.some((part) => !/^[\da-f]{1,4}$/.test(part))) return false;
  const first = Number.parseInt(halves[0], 16);
  return first >>> 8 === 127;
};
// The same-computer check also treats wildcard binds as local. A server
// URL alone must never use a wildcard to confirm a restart or unload a model.
const isLoopback = (host: string): boolean => isLoopbackRoute(host) || isLoopbackHost(host);
const isHere = (host: string): boolean => isLoopback(host) || isOwnHostAddress(host);

/** Looks up the names in these addresses, so that sameComputer() knows them. */
export async function lookUpHosts(...addresses: string[]): Promise<void> {
  await Promise.all(addresses.map((address) => {
    const name = URL.canParse(address) ? nameToLookUp(new URL(address)) : undefined;
    return name && lookUp(name);
  }));
}

/**
 * Do two servers run on one computer? Only an answer the addresses prove counts:
 * - "same": both are this computer's own, or both name the same host over plain http.
 *   (An https name can be a proxy in front of several computers.)
 * - "other": one is this computer's own, the other an IP address that isn't.
 * - "unclear": the rest.
 * A host name counts like the IP addresses it stands for, once those are known. This never
 * waits for a lookup: until then, and when it fails, the name is unclear.
 */
export function sameComputer(a: string, b: string, loopbackIsForwarded = false): "same" | "other" | "unclear" {
  let urls: URL[];
  try {
    urls = [new URL(a), new URL(b)];
  } catch {
    return "unclear";
  }
  const hosts = urls.map((url) => {
    const name = nameToLookUp(url);
    return (name && knownAddresses(name)) || [bare(url.hostname)];
  });
  if (loopbackIsForwarded && hosts.flat().some(isLoopback)) return "unclear";
  const foreign = hosts.filter((h) => !h.every(isHere));
  if (foreign.length === 0) return "same";
  if (foreign.length === 1) {
    const elsewhere = foreign[0].every((h) => isIP(h) !== 0 && !isHere(h) && !isVirtualNetwork(h));
    return elsewhere && canListOwnAddresses() ? "other" : "unclear";
  }
  const oneHost = urls[0].hostname === urls[1].hostname || foreign[0].join() === foreign[1].join();
  return oneHost && urls.every((u) => u.protocol === "http:") ? "same" : "unclear";
}

/** Without the list of our own addresses, "not one of ours" proves nothing. */
function canListOwnAddresses(): boolean {
  try {
    return Object.keys(networkInterfaces()).length > 0;
  } catch {
    return false;
  }
}

/** True when the llama.cpp server (llama-server, or llama-swap in front of it)
 *  is local — its model holds VRAM on the GPU ComfyUI renders on. */
export function isLocalLlamacpp(host: string): boolean {
  return isLoopbackServerUrl(host);
}

/** Per-backend answers to "is this backend's LLM server local?" — computed at
 *  the gate from the live config (dialect + base URLs). */
export interface LocalVramLocality {
  /** Native-ollama dialect (an "openai"-dialect ollama backend points at a
   *  hosted OpenAI-compatible endpoint — not local VRAM). */
  ollama: boolean;
  lmstudio: boolean;
  llamacpp: boolean;
}

/** True when `backend`'s LLM shares the GPU ComfyUI renders on, so its chats
 *  are HELD while a render runs (and its model unloaded where the server has
 *  an unload surface). Any other backend — claude/codex/gemini/custom/… —
 *  never touches local VRAM. */
export function backendSharesRenderGpu(backend: string, local: LocalVramLocality): boolean {
  switch (backend) {
    case "ollama":
      return local.ollama;
    case "lmstudio":
      return local.lmstudio;
    case "llamacpp":
      return local.llamacpp;
    default:
      return false;
  }
}

/** Is the render-time VRAM handoff on? Default on; opt out with
 *  COMFYUI_MCP_PAUSE_LOCAL_ON_GEN=0 — the neutral name now that the handoff
 *  covers three backends. The legacy COMFYUI_MCP_OLLAMA_PAUSE_ON_GEN=0 is
 *  still honored when the new name is unset. */
export function pauseLocalOnGenEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.COMFYUI_MCP_PAUSE_LOCAL_ON_GEN ?? env.COMFYUI_MCP_OLLAMA_PAUSE_ON_GEN) !== "0";
}

/**
 * ONE hold notice per render, per recipient — not one per held message (#2290).
 *
 * The hold itself is announced at the moment a chat is withheld, but a person who types
 * three lines in a row during one render triggers that code path three times, and three
 * identical "a render is running" bubbles read worse than the silence they replaced. This
 * tracks which recipients have already been told about the render currently in flight.
 *
 * Scoped to the RECIPIENT (the tab the notice is pushed to), not to the shared conversation:
 * a second tab that sends its own message during the same render has been told nothing yet,
 * and "I've queued your message" is only true for whoever sent one.
 *
 * `reset()` marks a hold-episode boundary — the render ended (or a new one began), so the
 * next held message is a new wait and announces again.
 */
export class RenderHoldNotice {
  private readonly told = new Set<string>();

  /** True exactly once per recipient per hold episode: this caller should announce. */
  claim(recipient: string): boolean {
    if (this.told.has(recipient)) return false;
    this.told.add(recipient);
    return true;
  }

  /** A new hold episode starts (or the current one ended) — everyone is untold again. */
  reset(): void {
    this.told.clear();
  }
}
