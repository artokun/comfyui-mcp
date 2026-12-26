// ComfyUI-Manager's Content-Type gate (3.45 / 4.6).
//
// Reported from a live session against a remote Manager 4.6: seven install tasks
// were accepted by queue/task and then sat pending forever, because the body-less
// POST that starts the queue went out with NO Content-Type and the Manager
// answered
//
//   HTTP 400  Invalid Content-Type for this endpoint. Use application/json.
//
// The fake Manager below applies that gate the way the real one does — to EVERY
// POST, header only, before the handler — so a sender that drops the header
// fails here exactly as it did on the wire.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ base: "http://manager.test:8188", generation: 0 }));
const noProcess = vi.hoisted(() => vi.fn(() => { throw new Error("Unexpected subprocess"); }));
vi.mock("../../config.js", () => ({
  config: { comfyuiPath: undefined },
  getComfyUIBaseUrl: () => state.base,
  getComfyuiTargetGeneration: () => state.generation,
  isRemoteMode: () => true,
}));
vi.mock("../../comfyui/fetch.js", () => ({
  comfyuiFetch: (url: string, init?: RequestInit) => fetch(url, init),
  raceAbort: (_signal: AbortSignal, read: () => Promise<string>) => read(),
  describeComfyBodyTimeout: () => ({ message: "body timed out" }),
}));
vi.mock("../../comfyui/client.js", () => ({ resetObjectInfoCache: vi.fn() }));
vi.mock("../../services/workspace-env.js", () => ({
  detectLocalWriteTargetMismatch: async () => undefined,
  resolveEffectiveComfyUIBase: () => undefined,
  resolveEffectiveComfyUICodeBase: () => undefined,
  resolveCustomNodesScanBaseLiveStrict: async () => undefined,
  resolveInstallInterpreter: noProcess,
}));
vi.mock("../../services/panel-pin-guard.js", () => ({
  targetsPanelPackExactly: () => false,
  withPanelPinGuard: (_op: string, _id: string, run: () => Promise<unknown>) => run(),
  withPanelMutationLock: (run: () => Promise<unknown>) => run(),
}));
vi.mock("../../services/comfy-cli.js", () => ({
  resolveComfyCliExecutable: () => undefined,
  getComfyCliVersion: () => undefined,
  isSupportedComfyCliVersion: () => false,
  isComfyCliUsable: () => false,
  assertComfyCliOk: noProcess,
  runComfyCliSync: noProcess,
}));
vi.mock("node:child_process", () => ({ execFileSync: noProcess }));
vi.mock("../../services/node-authoring.js", () => ({ parsePyproject: noProcess }));
vi.mock("../../services/registry-client.js", () => ({ getNodePackDetails: noProcess }));

import {
  installCustomNode,
  installModelViaManager,
  setQueueTimingForTests,
} from "../../services/node-management.js";
import { resetManagerApiCache } from "../../services/manager-api-cache.js";
import {
  isManagerContentTypeRejection,
  withManagerJsonContentType,
} from "../../services/manager-content-type.js";

const GATE_BODY = "Invalid Content-Type for this endpoint. Use application/json.";
const GIT_URL = "https://github.com/example/uncatalogued-pack";
const idle = { total_count: 1, done_count: 1, in_progress_count: 0, is_processing: false };

type Call = { path: string; method: string; contentType: string | null; body: unknown };
let calls: Call[];

/** Manager's gate, verbatim: any POST whose Content-Type is not JSON is refused. */
function gate(init: RequestInit | undefined): Response | undefined {
  if ((init?.method ?? "GET") !== "POST") return undefined;
  const contentType = new Headers(init?.headers).get("content-type");
  return contentType === "application/json" ? undefined : new Response(GATE_BODY, { status: 400 });
}

/**
 * A released (legacy-dialect) Manager. `gated` is 3.45, which gates every POST
 * and reads the git-URL route as JSON `{url}`; ungated is a pre-3.45 build, whose
 * git-URL handler takes the raw request text.
 */
function stubLegacyManager(options: { gated: boolean; gitUrlBadRequest?: boolean }) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const contentType = new Headers(init?.headers).get("content-type");
    calls.push({ path, method: init?.method ?? "GET", contentType, body: init?.body });
    if (options.gated) {
      const refused = gate(init);
      if (refused) return refused;
    }
    if (path.startsWith("/v2/")) return new Response("missing", { status: 404 });
    if (path === "/manager/version") return new Response(options.gated ? "V3.45" : "V3.41");
    if (path === "/manager/queue/status") return Response.json(idle);
    if (path === "/manager/queue/install") return new Response("");
    if (path === "/manager/queue/start") return new Response("", { status: 200 });
    if (path === "/customnode/install/git_url") {
      if (options.gitUrlBadRequest) return new Response("clone failed", { status: 400 });
      if (!options.gated) return new Response("");
      // 3.45: `json_data = await request.json(); url = json_data['url']`.
      let parsed: unknown;
      try { parsed = JSON.parse(String(init?.body)); } catch { parsed = undefined; }
      return typeof (parsed as { url?: unknown } | undefined)?.url === "string"
        ? new Response("")
        : new Response("Invalid request body: expected JSON object with a 'url' field", { status: 400 });
    }
    if (path === "/customnode/installed") {
      return Response.json({
        pack: { ver: "1.0", cnr_id: "pack", enabled: true },
        "uncatalogued-pack": { ver: "unknown", aux_id: "example/uncatalogued-pack", enabled: true },
      });
    }
    throw new Error(`Unexpected request ${path}`);
  }));
}

const posts = () => calls.filter((c) => c.method === "POST");

beforeEach(() => {
  calls = [];
  noProcess.mockClear();
  resetManagerApiCache();
  setQueueTimingForTests({ pollIntervalMs: 1, startupGraceMs: 0, timeoutMs: 25 });
});
afterEach(() => {
  expect(noProcess).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  resetManagerApiCache();
  setQueueTimingForTests();
});

describe("withManagerJsonContentType", () => {
  it("adds the JSON content type to a body-less POST", () => {
    expect(withManagerJsonContentType({ method: "POST" })).toEqual({
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
  });

  it("keeps the caller's other headers", () => {
    const out = withManagerJsonContentType({ method: "POST", headers: { Authorization: "Bearer t" } });
    expect(out?.headers).toEqual({ Authorization: "Bearer t", "Content-Type": "application/json" });
  });

  it.each([
    [{ "Content-Type": "application/octet-stream" }],
    [{ "content-type": "application/octet-stream" }],
    [new Headers({ "Content-Type": "application/octet-stream" })],
  ])("does not override a content type the caller declared", (headers) => {
    const init = { method: "POST", headers };
    expect(withManagerJsonContentType(init)).toBe(init);
  });

  it.each([[undefined], [{}], [{ method: "GET" }], [{ method: "get" }], [{ method: "HEAD" }]])(
    "leaves a read-only request %j untouched",
    (init) => {
      expect(withManagerJsonContentType(init)).toBe(init);
    },
  );
});

describe("isManagerContentTypeRejection", () => {
  it("recognizes the gate's 400", () => {
    expect(isManagerContentTypeRejection(400, GATE_BODY)).toBe(true);
  });

  it.each([
    [400, "Invalid model install request is detected"],
    [400, ""],
    [400, undefined],
    [403, GATE_BODY],
    [undefined, GATE_BODY],
  ])("does not mistake HTTP %s %j for the gate", (status, body) => {
    expect(isManagerContentTypeRejection(status, body)).toBe(false);
  });
});

describe("Manager 3.45 Content-Type gate — install paths", () => {
  it("starts the queue: the body-less queue/start POST declares JSON", async () => {
    stubLegacyManager({ gated: true });
    const result = await installCustomNode({ id: "pack", source: "registry" });
    expect(result.mechanism).toBe("manager-http");
    const start = posts().find((c) => c.path === "/manager/queue/start");
    expect(start).toMatchObject({ contentType: "application/json" });
    // No body was invented to carry the header — the gate reads the header only.
    expect(start?.body).toBeUndefined();
    // Every POST got through the gate; none was refused and retried.
    expect(posts().map((c) => c.path)).toEqual(["/manager/queue/install", "/manager/queue/start"]);
  });

  it("re-sends the git-URL install as JSON once the gate proves nothing was submitted", async () => {
    stubLegacyManager({ gated: true });
    const result = await installCustomNode({ id: GIT_URL, source: "git" });
    expect(result.message).toContain("installed or already present");
    expect(posts()).toEqual([
      // The pre-3.45 shape first; the gate refuses it before any handler runs…
      expect.objectContaining({ path: "/customnode/install/git_url", contentType: "application/octet-stream", body: GIT_URL }),
      // …which is what makes this single re-send safe.
      expect.objectContaining({ path: "/customnode/install/git_url", contentType: "application/json", body: JSON.stringify({ url: GIT_URL }) }),
    ]);
  });

  it("still sends a pre-3.45 Manager the raw text body, exactly once", async () => {
    stubLegacyManager({ gated: false });
    await installCustomNode({ id: GIT_URL, source: "git" });
    expect(posts()).toEqual([
      expect.objectContaining({ path: "/customnode/install/git_url", contentType: "application/octet-stream", body: GIT_URL }),
    ]);
  });

  it("does NOT re-send the git-URL install after any other 400", async () => {
    // A 400 from the handler itself means the handler RAN — the clone may have
    // started. Only the gate's own 400 authorizes a second request.
    stubLegacyManager({ gated: false, gitUrlBadRequest: true });
    await expect(installCustomNode({ id: GIT_URL, source: "git" })).rejects.toMatchObject({
      details: { kind: "manager-git-url-unverified", status: 400 },
    });
    expect(posts()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The same session, one step further: with the queue able to start, the model
// tasks RUN — and Manager 4.4+ refuses any URL that is not an entry of its own
// model list. That refusal has to reach the caller as what it is.
// ---------------------------------------------------------------------------

/** Manager 4.6 in its normal (unified queue/task) mode: gated, and list-only for models. */
function stubManagerV46(options: { taskResult: string; statusStr: string }) {
  let queuedUiId: string | undefined;
  let started = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname;
    const contentType = new Headers(init?.headers).get("content-type");
    calls.push({ path, method: init?.method ?? "GET", contentType, body: init?.body });
    // queue/task is the one v4 POST that is NOT gated (verified in 4.6's source).
    if (path !== "/v2/manager/queue/task") {
      const refused = gate(init);
      if (refused) return refused;
    }
    if (path === "/v2/manager/version") return new Response("V4.6");
    if (path === "/v2/manager/is_legacy_manager_ui") return Response.json({ is_legacy_manager_ui: false });
    if (path === "/v2/manager/queue/status") {
      return Response.json(
        started
          ? { total_count: 1, done_count: 1, in_progress_count: 0, pending_count: 0, is_processing: false }
          : { total_count: 0, done_count: 0, in_progress_count: 0, pending_count: 0, is_processing: false },
      );
    }
    if (path === "/v2/manager/queue/task") {
      queuedUiId = (JSON.parse(String(init?.body)) as { ui_id: string }).ui_id;
      return new Response("", { status: 200 });
    }
    if (path === "/v2/manager/queue/start") { started = true; return new Response("", { status: 200 }); }
    if (path === "/v2/manager/queue/history") {
      const asked = u.searchParams.get("ui_id");
      if (!started || !asked || asked !== queuedUiId) return Response.json({ history: {} });
      return Response.json({
        history: {
          ui_id: asked,
          kind: "install-model",
          result: options.taskResult,
          status: { status_str: options.statusStr, completed: true, messages: [options.taskResult] },
        },
      });
    }
    if (path.startsWith("/manager/")) return new Response("missing", { status: 404 });
    throw new Error(`Unexpected request ${path}`);
  }));
}

// A direct link to a file Manager's model list does not carry — the reported case
// was a LoRA hosted on ModelScope.
const LORA = {
  name: "example_lora_v1.safetensors",
  url: "https://www.modelscope.ai/models/example-org/example-lora/resolve/master/example_lora_v1.safetensors",
  filename: "example_lora_v1.safetensors",
  type: "lora",
};

describe("Manager 4.6 — a model URL outside Manager's model list", () => {
  it("starts the queue, then reports the refusal as the model-list check — not as a security setting", async () => {
    stubManagerV46({ taskResult: "Invalid model install request is detected", statusStr: "error" });

    const err = await installModelViaManager(LORA).then(
      () => { throw new Error("expected the refused task to reject"); },
      (e: Error) => e,
    );

    // The queue DID start this time — that is the Content-Type fix.
    expect(posts().find((c) => c.path === "/v2/manager/queue/start")).toMatchObject({
      contentType: "application/json",
    });
    // Manager's own words are shown…
    expect(err.message).toContain("Manager result: Invalid model install request is detected");
    // …and named for what they are, with the dead ends closed off.
    expect(err.message).toMatch(/model-list check/);
    expect(err.message).toMatch(/do NOT re-dispatch/);
    expect(err.message).toMatch(/does not read security_level or network_mode/);
    // The route that DOES take this URL comes first; the by-hand download is the
    // fallback, not the answer.
    expect(err.message).toMatch(/comfyui-mcp-panel pack's own downloader/);
    expect(err.message.indexOf("comfyui-mcp-panel pack's own downloader")).toBeLessThan(
      err.message.indexOf("ON THE COMFYUI HOST"),
    );
    expect(err.message).toMatch(/ON THE COMFYUI HOST/);
    expect(err.message).toContain("example_lora_v1.safetensors");
  });

  it("does not attach the model-list explanation to an unrelated task failure", async () => {
    stubManagerV46({ taskResult: "Model installation error: https://example.test/x.safetensors", statusStr: "error" });
    await expect(installModelViaManager(LORA)).rejects.toThrow(/recorded the server-side model download task as error/);
    await installModelViaManager(LORA).catch((e: Error) => {
      expect(e.message).not.toMatch(/model-list check/);
      expect(e.message).not.toMatch(/security_level/);
    });
  });
});
