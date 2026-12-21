// Free the local llama.cpp model's VRAM while ComfyUI renders — the llama.cpp
// sibling of ollama-vram.ts / lmstudio-lifecycle.ts.
//
// A single-model llama-server (`-m model.gguf`) has no unload surface, so for
// it the render handoff stays HOLD-ONLY (chats are held, nothing is freed).
// llama-server's ROUTER mode (launched without a model; multi-model) does:
//
//   GET  /models          → { data: [{ id, status: { value: "loaded" | "unloaded" | … } }] }
//   POST /models/unload   ← { "model": "<id>" }   → { "success": true }
//   POST /models/load     ← { "model": "<id>" }   → { "success": true }
//
// (ggml-org/llama.cpp tools/server/README.md, "Using multiple models" /
// router mode.) Endpoints hang off the server ROOT, not /v1.
//
// Detection: GET /models listing entries that carry a `status` object means
// router mode. A single-model server answers 404 (or lists entries without a
// status). A 404/405 on the unload POST itself also counts as "no router" —
// both degrade to hold-only, logged ONCE per host. A probe that FAILS (server
// down, timeout) is "unknown", not "no": it is not cached, and the next render
// probes again.
//
// Custom OpenAI-compatible servers that implement the same endpoints at other
// paths can be pointed at them with the optional `unloadUrl` / `loadUrl`
// llamacpp settings; when set they are used instead of the derived router
// paths (and the GET /models probe is skipped).
//
// Everything here is BEST-EFFORT: nothing throws into the render path.

import { logger } from "../utils/logger.js";
import { isLoopbackServerUrl } from "./local-vram.js";

/** Optional settings override for servers that put load/unload elsewhere. */
export interface LlamacppUnloadOverrides {
  /** Full URL that accepts POST {"model": id} and unloads it. */
  unloadUrl?: string;
  /** Full URL that accepts POST {"model": id} and loads (warms) it. */
  loadUrl?: string;
}

/** Can this server unload/load models? `unknown` = the probe itself failed. */
export type LlamacppRouterSupport = "yes" | "no" | "unknown";

/** What the pre-render unload did. Only `unloaded` should be followed by a warm. */
export type LlamacppUnloadResult =
  | { state: "unloaded"; models: string[] }
  /** The server has no unload surface → hold-only (today's behaviour). */
  | { state: "unsupported" }
  /** Not attempted: remote host, nothing loaded, or no model to name. */
  | { state: "skipped"; reason: string }
  /** Attempted but could not tell / did not succeed → hold-only for this render. */
  | { state: "failed"; reason: string };

/** The REST root (strip a trailing /v1 — native endpoints hang off the root). */
export function llamacppServerRoot(host: string): string {
  return host.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Per-host cache of a DEFINITE "no router" answer, so the hold-only fallback is
 *  logged once and the server is not re-probed every render. "yes" is not
 *  cached: a router can be restarted as a single-model server at any time, and
 *  the GET /models probe is cheap. "unknown" is never cached. */
const unsupportedHosts = new Set<string>();

/** Test seam: forget cached "unsupported" answers. */
export function resetLlamacppRouterCache(): void {
  unsupportedHosts.clear();
}

function markUnsupported(root: string, why: string): void {
  if (unsupportedHosts.has(root)) return;
  unsupportedHosts.add(root);
  logger.info(
    `[llamacpp-vram] ${root} has no model unload surface (${why}) — render handoff stays hold-only ` +
      `(launch llama-server in router mode, or set llamacpp unloadUrl/loadUrl, to free VRAM during renders)`,
  );
}

/** Origin + path only, for logs (a user-supplied URL may carry query secrets). */
function safeUrl(u: string): string {
  try {
    const p = new URL(u);
    return `${p.origin}${p.pathname}`;
  } catch {
    return "(invalid url)";
  }
}

function validHttpUrl(u: string | undefined): string | undefined {
  if (!u?.trim()) return undefined;
  try {
    const p = new URL(u.trim());
    return p.protocol === "http:" || p.protocol === "https:" ? u.trim() : undefined;
  } catch {
    return undefined;
  }
}

interface RouterModelEntry {
  id?: string;
  status?: { value?: string } | string;
}

/** Probe router mode. Also returns the ids currently resident, when known. */
export async function llamacppRouterSupport(
  host: string,
): Promise<{ support: LlamacppRouterSupport; loaded: string[] }> {
  const root = llamacppServerRoot(host);
  if (unsupportedHosts.has(root)) return { support: "no", loaded: [] };
  let res: Response;
  try {
    res = await fetch(`${root}/models`, { signal: AbortSignal.timeout(4000) });
  } catch {
    return { support: "unknown", loaded: [] };
  }
  if (res.status === 404 || res.status === 405) {
    markUnsupported(root, `GET /models → ${res.status}`);
    return { support: "no", loaded: [] };
  }
  if (!res.ok) return { support: "unknown", loaded: [] };
  let body: { data?: RouterModelEntry[] };
  try {
    body = (await res.json()) as { data?: RouterModelEntry[] };
  } catch {
    return { support: "unknown", loaded: [] };
  }
  const entries = Array.isArray(body.data) ? body.data : undefined;
  if (!entries) return { support: "unknown", loaded: [] };
  // Router entries carry a status object; a single-model server's listing does not.
  const statusOf = (e: RouterModelEntry): string | undefined =>
    typeof e.status === "string" ? e.status : e.status?.value;
  if (entries.length > 0 && !entries.some((e) => statusOf(e) !== undefined)) {
    markUnsupported(root, "GET /models has no per-model status");
    return { support: "no", loaded: [] };
  }
  if (entries.length === 0) return { support: "unknown", loaded: [] };
  const loaded = entries
    .filter((e) => {
      const s = statusOf(e);
      return s === "loaded" || s === "loading";
    })
    .map((e) => e.id ?? "")
    .filter(Boolean);
  return { support: "yes", loaded };
}

async function postModel(
  url: string,
  model: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status?: number; error?: string; alreadyRunning?: boolean }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      // The router refuses a load of a model that is already resident with
      // 400 {"error":{"message":"model is already running"}} (llama-server
      // b12973). For a warm that is the goal state, so callers may treat it as done.
      const text = res.status === 400 ? await res.text().catch(() => "") : "";
      return { ok: false, status: res.status, alreadyRunning: /already (running|loaded)/i.test(text) };
    }
    // The router answers {"success": true}; a custom server may answer an empty
    // 200. Only an explicit success:false is a refusal.
    // unknown-ok: the 2xx status already observed acceptance; an unreadable body
    // adds no evidence either way, so it must not override the status.
    const body = (await res.json().catch(() => undefined)) as { success?: boolean } | undefined;
    if (body && body.success === false) return { ok: false, status: res.status, error: "success:false" };
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Free llama.cpp VRAM before a render. `host` is the server base
 * (COMFYUI_MCP_LLAMACPP_HOST, e.g. http://127.0.0.1:8080/v1); `activeModel` is
 * the model the agent uses. In router mode every model the server reports as
 * loaded is unloaded (all of them hold VRAM on this GPU); without a listing
 * (settings override) only `activeModel` is.
 *
 * Remote guard: a non-loopback host — or a non-loopback override URL — is
 * someone else's GPU and is never touched.
 */
export async function unloadLlamacppForRender(
  host: string,
  activeModel: string,
  overrides: LlamacppUnloadOverrides = {},
): Promise<LlamacppUnloadResult> {
  try {
    if (!isLoopbackServerUrl(host)) return { state: "skipped", reason: "remote host" };
    const root = llamacppServerRoot(host);
    const overrideUnload = validHttpUrl(overrides.unloadUrl);
    if (overrides.unloadUrl?.trim() && !overrideUnload) {
      logger.warn(`[llamacpp-vram] ignoring invalid unloadUrl setting`);
    }

    let targets: string[];
    let url: string;
    if (overrideUnload) {
      if (!isLoopbackServerUrl(overrideUnload)) {
        return { state: "skipped", reason: "unloadUrl is not a local address" };
      }
      if (!activeModel) return { state: "skipped", reason: "no active model to unload" };
      targets = [activeModel];
      url = overrideUnload;
    } else {
      const probe = await llamacppRouterSupport(host);
      if (probe.support === "no") return { state: "unsupported" };
      if (probe.support === "unknown") {
        logger.debug(`[llamacpp-vram] router probe on ${root} inconclusive — hold-only for this render`);
        return { state: "failed", reason: "router probe inconclusive" };
      }
      targets = probe.loaded;
      if (targets.length === 0) return { state: "skipped", reason: "no model loaded" };
      url = `${root}/models/unload`;
    }

    const results = await Promise.all(targets.map((m) => postModel(url, m, 15000)));
    const missing = results.find((r) => r.status === 404 || r.status === 405);
    if (!overrideUnload && missing) {
      markUnsupported(root, `POST /models/unload → ${missing.status}`);
      return { state: "unsupported" };
    }
    const done = targets.filter((_, i) => results[i]?.ok);
    for (const [i, r] of results.entries()) {
      if (!r.ok) {
        logger.debug(
          `[llamacpp-vram] unload ${targets[i]} via ${safeUrl(url)} failed: ${r.error ?? `HTTP ${r.status}`}`,
        );
      }
    }
    if (done.length === 0) return { state: "failed", reason: "unload request(s) failed" };
    logger.info(`[llamacpp-vram] unloaded ${done.length} model(s) to free VRAM: ${done.join(", ")}`);
    return { state: "unloaded", models: done };
  } catch (err) {
    // Never throw into the render path.
    return { state: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Re-load (warm) `model` after a render so the next chat is instant. Only
 *  call after an `unloaded` result. Best-effort; never throws. */
export async function warmLlamacpp(
  host: string,
  model: string,
  overrides: LlamacppUnloadOverrides = {},
): Promise<boolean> {
  try {
    if (!model || !isLoopbackServerUrl(host)) return false;
    const overrideLoad = validHttpUrl(overrides.loadUrl);
    if (overrideLoad && !isLoopbackServerUrl(overrideLoad)) return false;
    const url = overrideLoad ?? `${llamacppServerRoot(host)}/models/load`;
    // A cold load of a big GGUF can take a while.
    const r = await postModel(url, model, 120000);
    if (r.ok || r.alreadyRunning) {
      logger.info(`[llamacpp-vram] warmed ${model} back into VRAM`);
      return true;
    }
    logger.debug(`[llamacpp-vram] warm ${model} via ${safeUrl(url)} failed: ${r.error ?? `HTTP ${r.status}`}`);
    return false;
  } catch {
    return false;
  }
}
