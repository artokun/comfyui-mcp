// The model picker's servers, as the panel asks about them: look at one, add a key for one,
// remove one and take that back. Picking a model there is set_config's job.

import { MODEL_SERVER_FRAMES, NO_ANSWER, ScanQueue, type PanelPages } from "../services/model-server-gate.js";
import { clearModelServerKey, forgetModelServer, hasKeyEntry, keyEntries, modelServerId, modelServerKey, noteModelServerKey, restoreModelServer, saveModelServerKey, type KeyEntry } from "../services/model-server-keys.js";
import type { ModelServerScan } from "../services/model-server-scan.js";
import { maskSecret } from "../services/panel-secrets.js";
import { scanOllamaServer } from "../services/provider-keys.js";
import type { PanelEvent } from "../services/ui-bridge.js";
import { logger } from "../utils/logger.js";

const entryOf = (server: string): KeyEntry | undefined => keyEntries(maskSecret).find((e) => e.id === `ollama:${modelServerId(server)}`);

/** Saves or clears the key of one server, and asks that server whether it is the right one. */
export async function setServerKey(server: string, value: string, clear: boolean): Promise<{ ok: boolean; unusable?: boolean; masked?: string | null; state?: string; cleared?: boolean; error?: string }> {
  if (!clear && !/^[\x21-\x7e]+$/.test(value.trim())) {
    return { ok: false, unusable: true, error: "That isn't a key: it has a space, a line break or a special character in it. Nothing was saved." };
  }
  const ok = clear ? clearModelServerKey(server) || !modelServerKey(server) : saveModelServerKey(server, value);
  if (!clear) await scanOllamaServer(server);
  const entry = entryOf(server);
  return {
    ok,
    ...(clear ? { cleared: ok } : { masked: entry?.masked ?? null, state: entry?.state }),
    ...(ok ? {} : { error: "The file with the keys can't be changed, so this applies only until comfyui-mcp restarts." }),
  };
}

export function modelServerFrames(deps: {
  pages: PanelPages;
  /** Until a page that has just said hello is among them, if its ComfyUI answers. */
  settled: () => Promise<unknown>;
  push: (frame: { type: string; [key: string]: unknown }, tabId: string) => void;
  /** The person removed this server from the picker. */
  forgotten: (address: string) => void;
  scan?: (address: string, signal: AbortSignal) => Promise<ModelServerScan>;
}): (event: PanelEvent) => Promise<void> | undefined {
  const { pages, push, scan = scanOllamaServer } = deps;
  const queue = new ScanQueue();
  const running = new Map<string, AbortController>();

  /** Undefined for a frame of another kind. */
  return (event) => {
    const tabId = event.tab_id;
    if (!MODEL_SERVER_FRAMES.has(event.type) || !tabId) return undefined;
    const { cid, sent_by: sender } = event;
    const address = typeof event.address === "string" ? event.address.slice(0, 2048) : "";
    const reply = (type: string, body: object) => push({ type, ...(typeof cid === "string" ? { cid } : {}), ...body }, tabId);
    const id = `${tabId} ${String(cid)}`;
    return (async () => {
      if (event.type === "cancel_model_server_scan") {
        if (pages.has(sender)) running.get(id)?.abort();
        return;
      }
      const stop = new AbortController();
      if (event.type === "scan_model_server") running.set(id, stop);
      if (!pages.has(sender) && sender !== undefined) await deps.settled().catch(() => {});
      const allowed = pages.has(sender);

      if (event.type === "scan_model_server") {
        const found = allowed ? await queue.run(() => scan(address, stop.signal), stop.signal) : undefined;
        if (running.get(id) === stop) running.delete(id);
        if (stop.signal.aborted) return;
        reply("model_server_scan", found ?? NO_ANSWER);
        logger.info(`[panel-orchestrator] model server scan → ${found ? `${found.status} (${found.api}, ${found.models.length} model(s))` : `not asked (${allowed ? "too many" : "not from the panel"})`}`);
        return;
      }
      if (!allowed) return;
      if (event.type === "want_model_server_key") {
        // "Add key": the server gets its entry under API Keys, and the panel opens that.
        if (!hasKeyEntry(address)) noteModelServerKey(address, event.refused === true ? "refused" : "missing");
        reply("model_server_key_entry", { entry: entryOf(address) });
      } else if (event.type === "save_model_server_key") {
        // Where the browser can't reach this computer's own page for keys.
        const server = modelServerId(address);
        if (server) reply("model_server_key_entry", await setServerKey(server, String(event.value ?? ""), event.clear === true));
      } else if (event.type === "restore_model_server") {
        restoreModelServer(address);
      } else {
        forgetModelServer(address);
        deps.forgotten(address);
      }
    })();
  };
}
