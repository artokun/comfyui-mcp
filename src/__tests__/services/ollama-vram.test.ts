import { networkInterfaces } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setLookupForTest } from "../../services/host-addresses.js";
import { noteOllamaChat, ollamaMaySlowRender, unloadOllamaForRender, warmOllama } from "../../services/ollama-vram.js";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: vi.fn(),
}));

const LOCAL = "http://127.0.0.1:8188";
let sent: Array<{ url: string; body?: unknown }>;
let loaded: string[];

const handoff = (address: string, comfyuiUrl: string, more = {}) => ({
  address, comfyuiUrl, model: "ours:e4b", forceRemote: false, ...more,
});

beforeEach(() => {
  vi.mocked(networkInterfaces).mockReturnValue({ en0: [{ address: "192.168.1.20" }] } as never);
  __setLookupForTest(async () => []); // host-names.test.ts has the names that are found
  sent = [];
  loaded = ["theirs:70b", "ours:e4b"];
  vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return new Response(JSON.stringify({ models: loaded.map((model) => ({ model, size_vram: 1 })) }));
  }) as typeof fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("on the same computer as ComfyUI", () => {
  it.each([
    ["both on loopback", "http://localhost:11434", LOCAL],
    ["one by its own network address", "http://192.168.1.20:11434", LOCAL],
    ["both on one other computer", "http://192.168.1.50:11434", "http://192.168.1.50:8188"],
    ["both under one host name", "http://gpu-box:11434", "http://GPU-box:8188"],
  ])("unloads our model and no other, then loads it again: %s", async (_name, address, comfy) => {
    expect(await unloadOllamaForRender(handoff(address, comfy))).toBe(true);
    expect(await warmOllama(handoff(address, comfy))).toBe(true);
    expect(sent.filter((r) => r.body).map((r) => r.body)).toEqual([
      { model: "ours:e4b", keep_alive: 0 },
      { model: "ours:e4b", keep_alive: "10m" },
    ]);
  });

  it("leaves other people's models alone when ours isn't loaded", async () => {
    loaded = ["theirs:70b", "ours:e2b"];
    expect(await unloadOllamaForRender(handoff("http://127.0.0.1:11434", LOCAL))).toBe(false);
    expect(sent.map((r) => r.url)).toEqual(["http://127.0.0.1:11434/api/ps"]);
  });

  describe("after a switch to another model", () => {
    // An address of its own per test, because the list of used models outlives a test.
    let port = 11600;
    let address: string;
    const render = () => unloadOllamaForRender(handoff(address, LOCAL, { model: "second:4b" }));
    const unloads = () => sent.splice(0).filter((r) => r.body).map((r) => r.body);
    beforeEach(() => {
      address = `http://127.0.0.1:${port++}`;
      loaded = ["first:latest", "theirs:70b", "second:4b"];
      noteOllamaChat(`${address}/v1/`, "First", 8192);
      noteOllamaChat(address, "second:4b", 0);
    });

    it("unloads both, but not one we never used", async () => {
      expect(await render()).toBe(true);
      expect(unloads()).toEqual([{ model: "first:latest", keep_alive: 0 }, { model: "second:4b", keep_alive: 0 }]);
    });

    it("keeps a model on the list that the chat asks for while Ollama lists the loaded ones", async () => {
      const working = fetch;
      let during = () => noteOllamaChat(address, "third:4b", 0);
      vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) => {
        const answer = await working(url as string, init);
        if (String(url).endsWith("/api/ps")) during();
        return answer;
      }) as typeof fetch);
      await render();
      expect(unloads()).toHaveLength(2);
      during = () => {};
      loaded = ["theirs:70b", "third:4b"];
      await render();
      expect(unloads()).toEqual([{ model: "third:4b", keep_alive: 0 }]);
    });

    it("forgets the old one once it is unloaded, because then someone else loaded it", async () => {
      await render();
      unloads();
      await render();
      expect(unloads()).toEqual([{ model: "second:4b", keep_alive: 0 }]);
    });

    it("tries again at the next render when Ollama didn't answer", async () => {
      const working = fetch;
      for (const broken of ["/api/ps", "/api/generate"]) {
        vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) =>
          String(url).endsWith(broken) ? new Response("", { status: 500 }) : working(url as string, init)) as typeof fetch);
        expect(await render()).toBe(false);
      }
      vi.stubGlobal("fetch", working);
      sent = [];
      await render();
      expect(unloads()).toHaveLength(2);
    });
  });

  it("finds our model without its tag, at an address that ends in /v1", async () => {
    loaded = ["ours:latest"];
    await unloadOllamaForRender(handoff("http://127.0.0.1:11500/v1", LOCAL, { model: "ours" }));
    expect(sent[1]).toEqual({ url: "http://127.0.0.1:11500/api/generate", body: { model: "ours:latest", keep_alive: 0 } });
  });
});

describe("sends nothing at all", () => {
  it.each([
    ["Ollama is on another computer", "http://192.168.1.50:11434", LOCAL],
    ["ComfyUI is on another computer", "http://127.0.0.1:11434", "http://192.168.1.50:8188"],
    ["they are on two other computers", "http://192.168.1.50:11434", "http://192.168.1.51:8188"],
    ["unclear: a host name that may be this computer", "http://gpu-box:11434", LOCAL],
    ["unclear: one https name, which may be a proxy", "https://ai.example.com/ollama", "https://ai.example.com/comfy"],
    ["unclear: an address that can't be read", "http://not a host", LOCAL],
  ])("when %s", async (_name, address, comfy) => {
    expect(await unloadOllamaForRender(handoff(address, comfy))).toBe(false);
    expect(await warmOllama(handoff(address, comfy))).toBe(false);
    expect(sent).toEqual([]);
  });

  it("when --force-remote says the local ComfyUI address is a port-forward", async () => {
    const forwarded = handoff("http://127.0.0.1:11434", LOCAL, { forceRemote: true });
    expect(await unloadOllamaForRender(forwarded)).toBe(false);
    expect(await warmOllama(forwarded)).toBe(false);
    expect(sent).toEqual([]);
  });

  it("when the network can't be read and one address isn't loopback", async () => {
    vi.mocked(networkInterfaces).mockImplementation(() => { throw new Error("denied"); });
    expect(await unloadOllamaForRender(handoff("http://192.168.1.20:11434", LOCAL))).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe("a chat waits for the render", () => {
  const waits = (address: string, comfy: string, more = {}) => ollamaMaySlowRender(handoff(address, comfy, more));

  it.each([
    ["Ollama is on another computer", "http://192.168.1.50:11434", LOCAL],
    ["ComfyUI is on another computer", "http://127.0.0.1:11434", "http://192.168.1.50:8188"],
    ["Ollama is on another computer, by IPv6", "http://[2001:db8::5]:11434", LOCAL],
  ])("not when %s", (_name, address, comfy) => expect(waits(address, comfy)).toBe(false));

  it.each([
    ["same computer", "http://127.0.0.1:11434", LOCAL],
    ["same computer, by its network address", "http://192.168.1.20:11434", LOCAL],
    ["unclear: a host name", "http://gpu-box:11434", LOCAL],
    ["unclear: a Docker or WSL address", "http://172.17.0.2:11434", LOCAL],
    ["unclear: two addresses that could be one computer", "http://192.168.1.50:11434", "http://10.0.0.5:8188"],
    ["unclear: an unreadable address", "http://not a host", LOCAL],
  ])("when %s", (_name, address, comfy) => expect(waits(address, comfy)).toBe(true));

  it("when the local ComfyUI address is a port-forward, or our own addresses are unknown", () => {
    expect(waits("http://192.168.1.50:11434", LOCAL, { forceRemote: true })).toBe(true);
    vi.mocked(networkInterfaces).mockImplementation(() => { throw new Error("denied"); });
    expect(waits("http://192.168.1.50:11434", LOCAL)).toBe(true);
  });
});
