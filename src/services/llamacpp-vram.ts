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

import { setTimeout as delay } from "node:timers/promises";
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

/** Both a confirmed unload and an accepted request need a post-render load.
 * Custom endpoints may have no status API at all. */
export type LlamacppUnloadResult =
  | { state: "unloaded" | "accepted"; models: string[] }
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
    `[llamacpp-vram] ${safeUrl(root)} has no model unload surface (${why}) — render handoff stays hold-only ` +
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

// Check the parsed authority as well as the configured value. Requests below
// also refuse redirects so a local endpoint cannot hand off a model operation.
function localEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return !url.username && !url.password && isLoopbackServerUrl(url.origin);
  } catch {
    return false;
  }
}

interface RouterModelEntry {
  id?: string;
  status?: { value?: string } | string;
}

/** Probe router mode. Also returns the ids currently resident, when known. */
export async function llamacppRouterSupport(
  host: string,
  timeoutMs = 4000,
): Promise<{ support: LlamacppRouterSupport; loaded: string[]; states?: Map<string, string> }> {
  if (!localEndpoint(host)) return { support: "unknown", loaded: [] };
  const root = llamacppServerRoot(host);
  if (unsupportedHosts.has(root)) return { support: "no", loaded: [] };
  let res: Response;
  try {
    res = await fetch(`${root}/models`, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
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
  const entries = Array.isArray(body?.data) ? body.data : undefined;
  if (!entries || entries.some((e) => !e || typeof e !== "object")) {
    return { support: "unknown", loaded: [] };
  }
  // Router entries carry a status object; a single-model server's listing does not.
  const statusOf = (e: RouterModelEntry): string | undefined =>
    typeof e.status === "string" ? e.status : e.status?.value;
  if (entries.length > 0 && !entries.some((e) => statusOf(e) !== undefined)) {
    markUnsupported(root, "GET /models has no per-model status");
    return { support: "no", loaded: [] };
  }
  if (entries.length === 0) return { support: "unknown", loaded: [] };
  const states = new Map<string, string>();
  for (const entry of entries) {
    const status = statusOf(entry);
    if (typeof entry.id === "string" && entry.id && typeof status === "string") {
      states.set(entry.id, status);
    }
  }
  // b12973 forcibly terminates a child if asked to unload it while loading.
  // Only release resident models. Do not cancel a load or a download.
  const loaded = [...states].filter(([, state]) => state === "loaded").map(([id]) => id);
  return { support: "yes", loaded, states };
}

/** Router POSTs acknowledge the request before the child process changes
 * state. In particular, a load during teardown returns "already running"
 * even though the model is about to disappear. Observe the transition once,
 * without repeating any mutating request. */
async function waitForState(
  host: string, models: string[], expected: "loaded" | "unloaded", timeoutMs: number,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  let pause = 40;
  let stillUnloaded = 0;
  for (;;) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) return false;
    const { states } = await llamacppRouterSupport(host, Math.min(4000, remaining));
    if (!states || models.some((id) => !states.has(id))) return false;
    if (models.every((id) => states.get(id) === expected)) return true;
    if (expected === "loaded") {
      if (models.some((id) => states.get(id) === "failed")) return false;
      // A failed child can disappear straight back to unloaded. Allow the
      // router a short interval to publish "loading" before giving up.
      stillUnloaded = models.some((id) => states.get(id) === "unloaded") ? stillUnloaded + 1 : 0;
      if (stillUnloaded >= 6) return false;
    }
    await delay(Math.min(pause, Math.max(0, deadline - performance.now())));
    pause = Math.min(500, pause * 2);
  }
}

async function postModel(
  url: string,
  model: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status?: number; error?: string; alreadyRunning?: boolean }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      // The router refuses a load of a model that is already resident with
      // 400 {"error":{"message":"model is already running"}} (llama-server
      // b12973). For a warm that is the goal state, so callers may treat it as done.
      // An unreadable response falls through the error path. It is never
      // evidence that the requested model was already running.
      const text = res.status === 400 ? await res.text() : "";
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
    if (!localEndpoint(host)) return { state: "skipped", reason: "remote host" };
    const root = llamacppServerRoot(host);
    const overrideUnload = validHttpUrl(overrides.unloadUrl);
    const overrideLoad = validHttpUrl(overrides.loadUrl);
    if (overrideLoad && !localEndpoint(overrideLoad)) {
      return { state: "skipped", reason: "loadUrl is not a local address" };
    }
    if (overrides.unloadUrl?.trim() && !overrideUnload) {
      logger.warn(`[llamacpp-vram] ignoring invalid unloadUrl setting`);
    }

    let targets: string[];
    let url: string;
    if (overrideUnload) {
      if (!localEndpoint(overrideUnload)) {
        return { state: "skipped", reason: "unloadUrl is not a local address" };
      }
      if (!activeModel) return { state: "skipped", reason: "no active model to unload" };
      targets = [activeModel];
      url = overrideUnload;
    } else {
      const probe = await llamacppRouterSupport(host);
      if (probe.support === "no") return { state: "unsupported" };
      if (probe.support === "unknown") {
        logger.debug(`[llamacpp-vram] router probe on ${safeUrl(root)} inconclusive — hold-only for this render`);
        return { state: "failed", reason: "router probe inconclusive" };
      }
      targets = probe.loaded;
      if (targets.length === 0) return { state: "skipped", reason: "no model loaded" };
      url = `${root}/models/unload`;
    }

    const results = await Promise.all(targets.map((m) => postModel(url, m, 15000)));
    const missing = results.find((r) => r.status === 404 || r.status === 405);
    if (!overrideUnload && missing && !results.some((r) => r.ok)) {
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
    const confirmed = !overrideUnload && await waitForState(host, done, "unloaded", 10_000);
    logger.info(`[llamacpp-vram] ${confirmed ? "unloaded" : "requested unload of"} ${done.length} model(s)`);
    return { state: confirmed ? "unloaded" : "accepted", models: done };
  } catch (err) {
    // Never throw into the render path.
    return { state: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Re-load the active model after a confirmed or accepted unload.
 * Router mode checks readiness. Custom endpoints acknowledge only the request. */
export async function warmLlamacpp(
  host: string,
  model: string,
  overrides: LlamacppUnloadOverrides = {},
): Promise<boolean> {
  try {
    if (!model || !localEndpoint(host)) return false;
    const overrideLoad = validHttpUrl(overrides.loadUrl);
    if (overrideLoad && !localEndpoint(overrideLoad)) return false;
    const url = overrideLoad ?? `${llamacppServerRoot(host)}/models/load`;
    // A cold load of a big GGUF can take a while.
    const r = await postModel(url, model, 120000);
    if (r.ok || r.alreadyRunning) {
      if (overrideLoad) {
        logger.info("[llamacpp-vram] custom endpoint accepted the load request");
        return true;
      }
      const ready = await waitForState(host, [model], "loaded", 90_000);
      if (ready) logger.info(`[llamacpp-vram] router confirmed ${model} is loaded`);
      else logger.warn("[llamacpp-vram] could not confirm the model finished loading");
      return ready;
    }
    logger.debug(`[llamacpp-vram] warm ${model} via ${safeUrl(url)} failed: ${r.error ?? `HTTP ${r.status}`}`);
    return false;
  } catch {
    return false;
  }
}

/**
 * Queue transitions can arrive before a local server has acknowledged the last
 * one. Serialize the mutations. A second render while the unload is in flight
 * inherits that unload and the responsibility to reload. A second render while
 * the load is already in flight waits for it, then releases VRAM again.
 */
export class LlamacppRenderHandoff {
  private tail = Promise.resolve();
  private generation = 0;
  private rendering = false;
  private paused = false;
  private unloaded?: string[];

  constructor(
    private readonly unload: () => Promise<LlamacppUnloadResult>,
    private readonly reload: (models: string[]) => Promise<void>,
  ) {}

  get holding(): boolean {
    return this.paused;
  }

  start(): void {
    if (this.rendering) return;
    this.rendering = this.paused = true;
    this.generation++;
    this.tail = this.tail.then(async () => {
      if (this.unloaded) return;
      const result = await this.unload();
      if (result.state === "unloaded" || result.state === "accepted") {
        this.unloaded = result.models;
      }
    }).catch(() => { logger.warn("[llamacpp-vram] could not complete the unload"); });
  }

  end(resume: () => void): Promise<void> {
    if (!this.rendering) return this.tail;
    this.rendering = false;
    const generation = this.generation;
    this.tail = this.tail.then(async () => {
      if (generation !== this.generation) return;
      const models = this.unloaded;
      this.unloaded = undefined;
      try {
        if (models) await this.reload(models);
      } catch {
        logger.warn("[llamacpp-vram] could not complete the reload");
      }
      if (generation !== this.generation) return;
      this.paused = false;
      resume();
    }).catch(() => { logger.error("[llamacpp-vram] could not dispatch queued messages"); });
    return this.tail;
  }
}
