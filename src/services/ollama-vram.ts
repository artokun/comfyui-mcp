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

/** Our chat is about to load this model. */
export function noteOllamaModelUsed(address: string, model: string): void {
  const h = nativeApi(address);
  usedModels.set(h, (usedModels.get(h) ?? new Set()).add(tagged(model)));
}

/** Unload the models our chat has used, and no others, so a render gets their VRAM. True
 *  when Ollama unloaded at least one. */
export async function unloadOllamaForRender(handoff: OllamaHandoff): Promise<boolean> {
  if (!handoff.model || !sharesGpu(handoff)) return false;
  const h = nativeApi(handoff.address);
  const loaded = await loadedModels(h);
  if (!loaded) return false;
  const used = usedModels.get(h) ?? new Set<string>();
  const ours = new Set([...used, tagged(handoff.model)]);
  // What is gone by now is no longer ours: if it comes back, someone else loaded it.
  used.clear();
  const unloaded = await Promise.all(
    loaded.filter((model) => ours.has(tagged(model))).map(async (model) => {
      const ok = await unload(h, model);
      if (!ok) noteOllamaModelUsed(h, model); // try again at the next render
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
  noteOllamaModelUsed(h, model);
  try {
    const res = await fetch(`${h}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: keepAlive }),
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
