import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LlamacppRenderHandoff,
  llamacppRouterSupport,
  llamacppServerRoot,
  resetLlamacppRouterCache,
  unloadLlamacppForRender,
  warmLlamacpp,
} from "../../services/llamacpp-vram.js";

// llama-server ROUTER mode exposes POST /models/unload and /models/load
// (ggml-org/llama.cpp tools/server/README.md). The render VRAM handoff uses
// them to free and re-warm the agent's model around a ComfyUI render, mirroring
// Ollama/LM Studio, and degrades to today's hold-only behaviour when the server
// has no such surface. All network is a mocked fetch — no real server is dialed.
//
// The hosts below use port 18080 on loopback: it is never actually contacted
// (fetch is mocked), and it keeps clear of the ports real local servers use.

const HOST = "http://127.0.0.1:18080/v1";
const ROOT = "http://127.0.0.1:18080";

interface Call {
  url: string;
  method: string;
  body?: unknown;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Install a fetch mock routed by "METHOD path"; records every call. */
function mockFetch(routes: Record<string, () => Response | Promise<Response>>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({
        url,
        method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const route = routes[`${method} ${url}`];
      if (!route) return new Response("not found", { status: 404 });
      return route();
    }),
  );
  return calls;
}

const routerListing = (loaded: string[], unloaded: string[] = []) =>
  jsonResponse(200, {
    data: [
      ...loaded.map((id) => ({ id, status: { value: "loaded", args: [] } })),
      ...unloaded.map((id) => ({ id, status: { value: "unloaded" } })),
    ],
  });

beforeEach(() => {
  resetLlamacppRouterCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("llamacppServerRoot", () => {
  it("strips /v1 and trailing slashes", () => {
    expect(llamacppServerRoot("http://127.0.0.1:18080/v1/")).toBe(ROOT);
    expect(llamacppServerRoot(ROOT)).toBe(ROOT);
  });
});

describe("router mode supported: unload before, load after", () => {
  it("unloads every loaded model via POST /models/unload and warms via POST /models/load", async () => {
    const calls = mockFetch({
      [`GET ${ROOT}/models`]: () => {
        if (calls.some((c) => c.url.endsWith("/models/load"))) return routerListing(["gemma-a"]);
        if (calls.some((c) => c.url.endsWith("/models/unload"))) return routerListing([], ["gemma-a", "qwen-b"]);
        return routerListing(["gemma-a", "qwen-b"], ["idle-c"]);
      },
      [`POST ${ROOT}/models/unload`]: () => jsonResponse(200, { success: true }),
      [`POST ${ROOT}/models/load`]: () => jsonResponse(200, { success: true }),
    });

    const r = await unloadLlamacppForRender(HOST, "gemma-a");
    expect(r).toEqual({ state: "unloaded", models: ["gemma-a", "qwen-b"] });
    const unloads = calls.filter((c) => c.url === `${ROOT}/models/unload`);
    expect(unloads.map((c) => c.method)).toEqual(["POST", "POST"]);
    expect(unloads.map((c) => c.body)).toEqual([{ model: "gemma-a" }, { model: "qwen-b" }]);

    expect(await warmLlamacpp(HOST, "gemma-a")).toBe(true);
    const load = calls.find((c) => c.url === `${ROOT}/models/load`);
    expect(load).toMatchObject({ method: "POST", body: { model: "gemma-a" } });
  });

  it("a load of a model that is already running (router 400) counts as warm", async () => {
    // Measured on llama-server b12973 router mode: POST /models/load for a loaded model answers
    // 400 {"error":{"message":"model is already running"}}. The reload after every render
    // (also when chats were held) hits this whenever a held chat already loaded the model.
    mockFetch({
      [`GET ${ROOT}/models`]: () => routerListing(["gemma-a"]),
      [`POST ${ROOT}/models/load`]: () =>
        jsonResponse(400, {
          error: { code: 400, message: "model is already running", type: "invalid_request_error" },
        }),
    });
    expect(await warmLlamacpp(HOST, "gemma-a")).toBe(true);
  });

  it("any other 400 on load is still a failed warm", async () => {
    mockFetch({
      [`POST ${ROOT}/models/load`]: () =>
        jsonResponse(400, { error: { code: 400, message: "model not found" } }),
    });
    expect(await warmLlamacpp(HOST, "gemma-a")).toBe(false);
  });

  it("skips (nothing to warm) when the router reports no model loaded", async () => {
    const calls = mockFetch({
      [`GET ${ROOT}/models`]: () => routerListing([], ["gemma-a"]),
    });
    expect(await unloadLlamacppForRender(HOST, "gemma-a")).toEqual({
      state: "skipped",
      reason: "no model loaded",
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("no router surface: hold-only fallback, never throws", () => {
  it("GET /models 404 (single-model server) → unsupported, no POST, cached", async () => {
    const calls = mockFetch({});
    await expect(unloadLlamacppForRender(HOST, "gemma-a")).resolves.toEqual({ state: "unsupported" });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    // Cached: the next render does not re-probe.
    await expect(unloadLlamacppForRender(HOST, "gemma-a")).resolves.toEqual({ state: "unsupported" });
    expect(calls).toHaveLength(1);
  });

  it("listing without per-model status (single-model /models) → unsupported", async () => {
    mockFetch({
      [`GET ${ROOT}/models`]: () => jsonResponse(200, { data: [{ id: "gemma-a", object: "model" }] }),
    });
    expect((await llamacppRouterSupport(HOST)).support).toBe("no");
  });

  it("POST /models/unload 404 → unsupported (hold-only), no throw", async () => {
    mockFetch({
      [`GET ${ROOT}/models`]: () => routerListing(["gemma-a"]),
      // no POST route → 404
    });
    await expect(unloadLlamacppForRender(HOST, "gemma-a")).resolves.toEqual({ state: "unsupported" });
  });

  it("POST /models/unload 405 → unsupported", async () => {
    mockFetch({
      [`GET ${ROOT}/models`]: () => routerListing(["gemma-a"]),
      [`POST ${ROOT}/models/unload`]: () => new Response("", { status: 405 }),
    });
    await expect(unloadLlamacppForRender(HOST, "gemma-a")).resolves.toEqual({ state: "unsupported" });
  });

  it("a FAILED probe (server down) is unknown, not 'unsupported', and is not cached", async () => {
    let up = false;
    let unloaded = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (!up) throw new TypeError("fetch failed: ECONNREFUSED");
        const url = String(input);
        if (url === `${ROOT}/models` && !init?.method) {
          return unloaded ? routerListing([], ["gemma-a"]) : routerListing(["gemma-a"]);
        }
        unloaded = true;
        return jsonResponse(200, { success: true });
      }),
    );
    await expect(unloadLlamacppForRender(HOST, "gemma-a")).resolves.toMatchObject({ state: "failed" });
    expect((await llamacppRouterSupport(HOST)).support).toBe("unknown");
    // Server comes back as a router: the next render frees VRAM (nothing was cached as "no").
    up = true;
    await expect(unloadLlamacppForRender(HOST, "gemma-a")).resolves.toEqual({
      state: "unloaded",
      models: ["gemma-a"],
    });
  });

  it("a 500 on unload is failed (hold-only for this render), not cached as unsupported", async () => {
    mockFetch({
      [`GET ${ROOT}/models`]: () => routerListing(["gemma-a"]),
      [`POST ${ROOT}/models/unload`]: () => new Response("boom", { status: 500 }),
    });
    await expect(unloadLlamacppForRender(HOST, "gemma-a")).resolves.toMatchObject({ state: "failed" });
    expect((await llamacppRouterSupport(HOST)).support).toBe("yes");
  });

  it("{success:false} from the router is a failed unload", async () => {
    mockFetch({
      [`GET ${ROOT}/models`]: () => routerListing(["gemma-a"]),
      [`POST ${ROOT}/models/unload`]: () => jsonResponse(200, { success: false }),
    });
    await expect(unloadLlamacppForRender(HOST, "gemma-a")).resolves.toMatchObject({ state: "failed" });
  });

  it("warm failure resolves false, never throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    await expect(warmLlamacpp(HOST, "gemma-a")).resolves.toBe(false);
  });
});

describe("remote-host guard", () => {
  it("never probes, unloads or loads on a remote COMFYUI_MCP_LLAMACPP_HOST", async () => {
    const calls = mockFetch({});
    const remote = "http://192.168.1.20:8080/v1";
    await expect(unloadLlamacppForRender(remote, "gemma-a")).resolves.toEqual({
      state: "skipped",
      reason: "remote host",
    });
    await expect(warmLlamacpp(remote, "gemma-a")).resolves.toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("refuses an override URL that points off this machine", async () => {
    const calls = mockFetch({});
    const r = await unloadLlamacppForRender(HOST, "gemma-a", {
      unloadUrl: "http://gpu-box.example.com/admin/unload",
    });
    expect(r).toMatchObject({ state: "skipped" });
    expect(await warmLlamacpp(HOST, "gemma-a", { loadUrl: "http://gpu-box.example.com/admin/load" })).toBe(
      false,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("settings override", () => {
  const UNLOAD = "http://127.0.0.1:18080/admin/evict";
  const LOAD = "http://127.0.0.1:18080/admin/warm";

  it("uses unloadUrl/loadUrl instead of the router paths, and skips the probe", async () => {
    const calls = mockFetch({
      [`POST ${UNLOAD}`]: () => new Response(null, { status: 200 }),
      [`POST ${LOAD}`]: () => jsonResponse(200, { success: true }),
    });
    const overrides = { unloadUrl: UNLOAD, loadUrl: LOAD };
    expect(await unloadLlamacppForRender(HOST, "gemma-a", overrides)).toEqual({
      state: "accepted",
      models: ["gemma-a"],
    });
    expect(await warmLlamacpp(HOST, "gemma-a", overrides)).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${UNLOAD}`, `POST ${LOAD}`]);
    expect(calls.map((c) => c.body)).toEqual([{ model: "gemma-a" }, { model: "gemma-a" }]);
  });

  it("an override 404 is a failed unload, not a cached 'unsupported' for the router", async () => {
    mockFetch({});
    expect(await unloadLlamacppForRender(HOST, "gemma-a", { unloadUrl: UNLOAD })).toMatchObject({
      state: "failed",
    });
  });

  it("needs an active model to name when the override is used", async () => {
    const calls = mockFetch({});
    expect(await unloadLlamacppForRender(HOST, "", { unloadUrl: UNLOAD })).toMatchObject({
      state: "skipped",
    });
    expect(calls).toHaveLength(0);
  });

  it("empty / invalid overrides fall back to router detection (backward compatible)", async () => {
    const calls = mockFetch({
      [`GET ${ROOT}/models`]: () => calls.some((c) => c.method === "POST")
        ? routerListing([], ["gemma-a"]) : routerListing(["gemma-a"]),
      [`POST ${ROOT}/models/unload`]: () => jsonResponse(200, { success: true }),
    });
    expect(
      await unloadLlamacppForRender(HOST, "gemma-a", { unloadUrl: "  ", loadUrl: "not a url" }),
    ).toEqual({ state: "unloaded", models: ["gemma-a"] });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${ROOT}/models`,
      `POST ${ROOT}/models/unload`,
      `GET ${ROOT}/models`,
    ]);
  });
});

describe("router lifecycle and render overlap", () => {
  it("waits for shutdown and startup across an immediate render end without replaying requests", async () => {
    const states = ["loaded", "loaded", "unloaded", "loading", "loaded"];
    const calls = mockFetch({
      [`GET ${ROOT}/models`]: () => jsonResponse(200, {
        data: [{ id: "a", status: { value: states.shift() } }],
      }),
      [`POST ${ROOT}/models/unload`]: () => jsonResponse(200, { success: true }),
      [`POST ${ROOT}/models/load`]: () => jsonResponse(200, { success: true }),
    });
    const resume = vi.fn();
    let ready = false;
    const handoff = new LlamacppRenderHandoff(
      () => unloadLlamacppForRender(HOST, "a"),
      async ([id]) => { ready = await warmLlamacpp(HOST, id); },
    );
    handoff.start();
    const end = handoff.end(resume);
    expect(handoff.holding).toBe(true);
    expect(resume).not.toHaveBeenCalled();
    await end;
    expect(handoff.holding).toBe(false);
    expect(resume).toHaveBeenCalledOnce();
    expect(ready).toBe(true);
    expect(states).toEqual([]);
    expect(calls.map((c) => c.url.slice(ROOT.length))).toEqual([
      "/models", "/models/unload", "/models", "/models", "/models/load", "/models", "/models",
    ]);
    for (const [, init] of vi.mocked(fetch).mock.calls) expect(init?.redirect).toBe("error");
  });

  it("keeps successful unloads when another model refuses and never interrupts a loading child", async () => {
    let ready = true;
    const calls = mockFetch({
      [`GET ${ROOT}/models`]: () => jsonResponse(200, { data: [
        { id: "a", status: ready ? "loaded" : "unloaded" },
        { id: "b", status: "loaded" },
        { id: "c", status: "loading" },
        { id: "d", status: "downloading" },
      ] }),
      [`POST ${ROOT}/models/unload`]: () => {
        if (!ready) return jsonResponse(404, {});
        ready = false;
        return jsonResponse(200, { success: true });
      },
    });
    expect(await unloadLlamacppForRender(HOST, "a")).toEqual({ state: "unloaded", models: ["a"] });
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ model: "a" }, { model: "b" }]);
  });

  it("does not equate a stale already-running response or missing inventory with readiness", async () => {
    mockFetch({
      [`GET ${ROOT}/models`]: () => routerListing(["other"]),
      [`POST ${ROOT}/models/load`]: () => jsonResponse(400, { error: "model is already running" }),
    });
    expect(await warmLlamacpp(HOST, "a")).toBe(false);
  });

  it("does not unload if the restore URL is remote", async () => {
    const calls = mockFetch({});
    expect(await unloadLlamacppForRender(HOST, "a", { loadUrl: "https://example.org/load" }))
      .toMatchObject({ state: "skipped" });
    expect(calls).toEqual([]);
  });

  it("keeps the original unload across a second render and resumes only at the final boundary", async () => {
    const unload = vi.fn(async () => ({ state: "unloaded" as const, models: ["m"] }));
    const reload = vi.fn(async () => {});
    const first = vi.fn();
    const last = vi.fn();
    const h = new LlamacppRenderHandoff(unload, reload);
    h.start();
    h.start();
    void h.end(first);
    h.start();
    await h.end(last);
    expect(unload).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledExactlyOnceWith(["m"]);
    expect(first).not.toHaveBeenCalled();
    expect(last).toHaveBeenCalledOnce();
    expect(h.holding).toBe(false);
  });

  it("serializes an already-started warm before the next unload and never resumes early", async () => {
    const events: string[] = [];
    const h = new LlamacppRenderHandoff(
      async () => { events.push("unload"); return { state: "unloaded", models: ["m"] }; },
      async () => {
        events.push("reload");
        if (events.length === 2) h.start();
      },
    );
    h.start();
    await h.end(() => events.push("stale"));
    expect(h.holding).toBe(true);
    await h.end(() => events.push("resume"));
    expect(events).toEqual(["unload", "reload", "unload", "reload", "resume"]);
  });

  it("releases chats even when a server fails during reload", async () => {
    const resume = vi.fn();
    const h = new LlamacppRenderHandoff(
      async () => ({ state: "accepted", models: ["m"] }),
      async () => { throw new Error("offline"); },
    );
    h.start();
    await h.end(resume);
    expect(resume).toHaveBeenCalledOnce();
    expect(h.holding).toBe(false);
  });
});
