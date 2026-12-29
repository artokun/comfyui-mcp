// Ollama's address and the kind of API spoken there belong together: its own API is at the
// root, the OpenAI-style one under /v1. Both can come from the environment, from the saved
// settings or from a pick in the panel, so they are decided here, as a pair.

import { modelServerId } from "./model-server-keys.js";
import { chosenOllamaBaseUrl, DEFAULT_OLLAMA_ADDRESS, normalizeOllamaAddress, ollamaAddress } from "./ollama-address.js";
import type { OllamaAgentConfig } from "./panel-settings.js";

export type OllamaApi = "ollama" | "openai";
export interface OllamaEndpoint {
  api: OllamaApi;
  /** Undefined: this computer's Ollama, or the one in OLLAMA_HOST. */
  baseUrl: string | undefined;
}

const V1 = /\/v1\/*$/i;
/** Ollama's own API is never under /v1. */
export const nativeAddress = (address: string): string => address.replace(V1, "");

const pinnedAddress = () => process.env.COMFYUI_MCP_OLLAMA_BASE_URL?.trim() || undefined;
const pinnedApi = (): OllamaApi | undefined => {
  const api = process.env.COMFYUI_MCP_OLLAMA_API;
  return api ? (api === "openai" ? "openai" : "ollama") : undefined;
};
/** Without the address from the environment, which `ollamaAddress` would answer with. */
const unpinned = (address: string | undefined): string =>
  normalizeOllamaAddress(address?.trim() || process.env.OLLAMA_HOST?.trim() || DEFAULT_OLLAMA_ADDRESS);
const sameServer = (a: string, b: string): boolean => a === b || (modelServerId(a) ?? a) === (modelServerId(b) ?? b);

/** What the bridge starts with. What was saved for another server than the one in the
 *  environment says nothing about that one. */
export function savedOllamaEndpoint(saved: OllamaAgentConfig = {}): OllamaEndpoint & { model: string | undefined } {
  const pinned = pinnedAddress();
  const isFor = (address: string | undefined) => !pinned || !address?.trim() || sameServer(unpinned(address), unpinned(pinned));
  const savedApi = isFor(saved.baseUrl) ? saved.api : pinned && V1.test(pinned) ? "openai" : "ollama";
  const api = pinnedApi() ?? (savedApi === "openai" ? "openai" : "ollama");
  const baseUrl = chosenOllamaBaseUrl(saved.baseUrl);
  return {
    api,
    baseUrl: baseUrl && !pinned && api === "ollama" ? nativeAddress(baseUrl) : baseUrl,
    model: isFor(saved.modelAt) ? saved.model : undefined,
  };
}

/** The panel asks for an API and an address: with a model that was picked there (`pick`), or
 *  because its settings say so, which it repeats all the time. The answer is what to use, or
 *  the setting in the environment that rules it out. */
export function askedOllamaEndpoint(
  now: OllamaEndpoint,
  asked: { api?: OllamaApi; baseUrl?: string; pick: boolean },
): OllamaEndpoint | { pinnedBy: "COMFYUI_MCP_OLLAMA_BASE_URL" | "COMFYUI_MCP_OLLAMA_API" } {
  const address = asked.baseUrl?.trim() || undefined;
  const names = asked.baseUrl !== undefined && (!!address || asked.pick);
  const same = names && sameServer(unpinned(address), ollamaAddress(now.baseUrl));
  const fixedApi = pinnedApi();
  const api = asked.api ?? now.api;
  const pinned = pinnedAddress();
  if (pinned) {
    if (names && !same) return { pinnedBy: "COMFYUI_MCP_OLLAMA_BASE_URL" };
    // The panel's settings say "ollama" until someone changes them. Without an address that
    // doesn't mean the server in the environment.
    const unsaid = !names && api === "ollama" && V1.test(pinned);
    return { api: fixedApi ?? (unsaid ? now.api : api), baseUrl: now.baseUrl };
  }
  const base = asked.baseUrl === undefined ? now.baseUrl : address;
  if (fixedApi === "ollama" && api === "openai" && address && !same) return { pinnedBy: "COMFYUI_MCP_OLLAMA_API" };
  if ((fixedApi ?? api) === "ollama") return { api: "ollama", baseUrl: base && nativeAddress(base) };
  if (asked.api === "ollama" && names && !V1.test(base ?? "")) {
    // The environment says OpenAI-style, and Ollama speaks that as well.
    if (same && V1.test(now.baseUrl ?? "")) return { api: "openai", baseUrl: now.baseUrl };
    if (asked.pick) return { api: "openai", baseUrl: `${unpinned(base)}/v1` };
  }
  return { api: "openai", baseUrl: base };
}
