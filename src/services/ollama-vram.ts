// Free the local Ollama model's VRAM while ComfyUI generates.
//
// On a single-GPU box the local agent (Ollama) and ComfyUI fight for VRAM: a
// resident chat model can OOM a render, and a chat sent mid-render reloads the
// model on top of the running generation (the field report that motivated
// this). Ollama unloads a model immediately when a request carries
// `keep_alive: 0`, and re-loads it when a request carries a normal keep_alive —
// verified live: {keep_alive:0} → done_reason "unload" (/api/ps then empty),
// {keep_alive:"5m"} → done_reason "load" (model resident again).
//
// Everything here is BEST-EFFORT: any failure (Ollama down, timeout) is logged
// and swallowed — freeing/warming VRAM must never break a turn or a render.

import { logger } from "../utils/logger.js";
import { sameComputer } from "./local-vram.js";
import { ollamaAddress } from "./ollama-address.js";

/** Ollama's own API sits beside /v1, which a configured address may end in. */
const nativeApi = (host: string): string => ollamaAddress(host).replace(/\/v1$/i, "");

interface PsModel {
  name?: string;
  model?: string;
  size_vram?: number;
}

/** Models Ollama currently holds in VRAM (from /api/ps), or undefined when it doesn't say. */
async function loadedModels(host: string): Promise<string[] | undefined> {
  try {
    const res = await fetch(`${host}/api/ps`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { models?: PsModel[] };
    return (data.models ?? [])
      .filter((m) => (m.size_vram ?? 0) > 0)
      .map((m) => m.model || m.name || "")
      .filter(Boolean);
  } catch {
    return undefined;
  }
}

/** The model our chat uses, on the Ollama it uses, and the ComfyUI that renders. */
export interface OllamaHandoff {
  address: string;
  model: string;
  comfyuiUrl: string;
  /** --force-remote: a loopback ComfyUI address is really a port-forward. */
  forceRemote: boolean;
}

/** Someone else may be using an Ollama on another computer, and unloading there frees
 *  nothing for our render. Unclear counts as another computer. An Ollama
 *  forwarded to this computer, for example over SSH, still counts as here. */
const sharesGpu = (o: OllamaHandoff): boolean => sameComputer(o.address, o.comfyuiUrl, o.forceRemote) === "same";

/** Must a chat wait for the render? Yes, unless Ollama's address is on another computer. */
export const ollamaMaySlowRender = (o: OllamaHandoff): boolean =>
  sameComputer(o.address, o.comfyuiUrl, o.forceRemote) !== "other";

/** /api/ps always names the tag; a configured model may leave out ":latest". */
const tagged = (model: string): string => (/:[^/]*$/.test(model) ? model : `${model}:latest`).toLowerCase();

/** Per Ollama, the models our chat has asked for. After a switch to another model, Ollama
 *  keeps the previous one loaded for minutes. */
const usedModels = new Map<string, Set<string>>();

function addUsed(host: string, model: string): void {
  usedModels.set(host, (usedModels.get(host) ?? new Set()).add(tagged(model)));
}

/** The context size of our chat's last request, per Ollama and model. 0: it sent none. */
const chatContext = new Map<string, number>();
const contextKey = (host: string, model: string): string => `${host} ${tagged(model)}`;

/** Our chat is about to ask this model, with this `num_ctx` (0 when it sends none). */
export function noteOllamaChat(address: string, model: string, numCtx: number): void {
  const h = nativeApi(address);
  addUsed(h, model);
  chatContext.set(contextKey(h, model), numCtx);
}

/** Unload the models our chat has used, and no others, so a render gets their VRAM. True
 *  when Ollama unloaded at least one. */
export async function unloadOllamaForRender(handoff: OllamaHandoff): Promise<boolean> {
  if (!handoff.model || !sharesGpu(handoff)) return false;
  const h = nativeApi(handoff.address);
  // Start a new list before asking. A model that isn't loaded any more drops off it: if it
  // comes back, someone else loaded it. One our chat asks for in the meantime stays on it.
  const used = usedModels.get(h) ?? new Set<string>();
  usedModels.delete(h);
  const loaded = await loadedModels(h);
  if (!loaded) {
    for (const model of used) addUsed(h, model);
    return false;
  }
  const ours = new Set([...used, tagged(handoff.model)]);
  const unloaded = await Promise.all(
    loaded.filter((model) => ours.has(tagged(model))).map(async (model) => {
      const ok = await unload(h, model);
      if (!ok) addUsed(h, model); // try again at the next render
      return ok;
    }),
  );
  return unloaded.includes(true);
}

async function unload(host: string, model: string): Promise<boolean> {
  try {
    const res = await fetch(`${host}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: 0 }),
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) logger.info(`[ollama-vram] unloaded ${model} to free VRAM`);
    return res.ok;
  } catch (err) {
    logger.debug(`[ollama-vram] unload ${model} failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Re-load a model into VRAM (normal keep_alive) so the agent is responsive
 *  again the moment a render finishes — a no-prompt /api/generate just loads.
 *  Only where the model was unloaded for the render: loading it on another computer
 *  could push out what someone there is using. */
export async function warmOllama(handoff: OllamaHandoff, keepAlive: string = "10m"): Promise<boolean> {
  const { model } = handoff;
  if (!model || !sharesGpu(handoff)) return false;
  const h = nativeApi(handoff.address);
  addUsed(h, model);
  // Ollama loads a model anew when the context size differs, so ask for the chat's.
  const numCtx = chatContext.get(contextKey(h, model));
  try {
    const res = await fetch(`${h}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: keepAlive, ...(numCtx ? { options: { num_ctx: numCtx } } : {}) }),
      signal: AbortSignal.timeout(120000), // a cold load of a big model can take a while
    });
    if (res.ok) {
      logger.info(`[ollama-vram] warmed ${model} back into VRAM`);
      return true;
    }
  } catch (err) {
    logger.debug(
      `[ollama-vram] warm ${model} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return false;
}
