import { afterEach, expect, it, vi } from "vitest";
import { fetchWorkflowFromUrl } from "../../services/workflow-url.js";
import { guardedDispatcher } from "../../services/outbound-url-guard.js";

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "203.0.113.8", family: 4 }] }));
vi.mock("../../services/outbound-url-guard.js", () => ({
  guardedDispatcher: vi.fn(() => ({ destroy: vi.fn(async () => {}) })),
}));
const url = "https://workflow.example/graph.json";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("uses the public-only dispatcher at connect time and releases it after reading", async () => {
  vi.stubEnv("COMFYUI_MCP_ALLOW_PRIVATE_UPLOAD", "1");
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response('{"ok":true}'));
  vi.stubGlobal("fetch", fetch);
  await expect(fetchWorkflowFromUrl(url)).resolves.toEqual({ json: { ok: true }, finalUrl: url });
  expect(guardedDispatcher).toHaveBeenCalledWith({ allowPrivate: false });
  const dispatcher = vi.mocked(guardedDispatcher).mock.results[0].value;
  expect(fetch.mock.calls[0][1]).toMatchObject({ dispatcher, redirect: "manual" });
  expect(dispatcher.destroy).toHaveBeenCalledOnce();
});

it("bounds bytes in a chunked response even without Content-Length", async () => {
  vi.stubGlobal("fetch", async () => new Response('"🐱"'));
  await expect(fetchWorkflowFromUrl(url, { maxBytes: 5 })).rejects.toThrow(/too large.*6 bytes/);
  expect(vi.mocked(guardedDispatcher).mock.results[0].value.destroy).toHaveBeenCalledOnce();
});

it("keeps the timeout active after headers, until the body finishes", async () => {
  vi.stubGlobal("fetch", async (_url: URL, { signal }: RequestInit) => new Response(new ReadableStream({
    start(controller) {
      signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  })));
  await expect(fetchWorkflowFromUrl(url, { timeoutMs: 25 })).rejects.toThrow(/Timed out after 25ms/);
  expect(vi.mocked(guardedDispatcher).mock.results[0].value.destroy).toHaveBeenCalledOnce();
});
