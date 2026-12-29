// Every place that talks to Ollama must use the same address. Real servers on free
// ports stand in for an Ollama that does not run on 127.0.0.1:11434.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listAgents } from "../../orchestrator/list-agents.js";
import type { BackendStartOptions, NeededModel, NeutralTurn } from "../../orchestrator/agent-backend.js";
import { OllamaBackend } from "../../orchestrator/ollama-backend.js";
import { unloadOllamaForRender, warmOllama } from "../../services/ollama-vram.js";
import { setAgentSettings } from "../../services/panel-settings.js";

const servers: Server[] = [];
let home: string;

async function localServer(): Promise<number> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    const known: Record<string, string> = { "/api/tags": '{"models":[{"name":"m","size":2000000000}]}', "/v1/models": '{"data":[]}' };
    res.statusCode = known[req.url ?? ""] ? 200 : 404;
    res.end(known[req.url ?? ""] ?? "{}");
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}
const ollama = async () => (await listAgents()).find((agent) => agent.id === "ollama");

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ollama-address-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("COMFYUI_MCP_PANEL_SETTINGS", join(home, "panel-settings.json"));
  // A developer's own Ollama must not answer for the one under test.
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (async (input, init) => {
    if (String(input).includes(":11434")) throw new Error("nothing listens on the default address");
    return realFetch(input, init);
  }) as typeof fetch);
  for (const name of ["OLLAMA_HOST", "COMFYUI_MCP_OLLAMA_BASE_URL", "COMFYUI_MCP_OLLAMA_API"]) vi.stubEnv(name, "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});

describe("the desktop app's provider list", () => {
  it.each(["OLLAMA_HOST", "COMFYUI_MCP_OLLAMA_BASE_URL"])("finds Ollama at the address in %s", async (name) => {
    vi.stubEnv(name, `http://127.0.0.1:${await localServer()}`);
    expect(await ollama()).toMatchObject({ ready: true, needs: null });
  });

  it("finds Ollama when OLLAMA_HOST is the server's own 0.0.0.0 setting", async () => {
    vi.stubEnv("OLLAMA_HOST", `0.0.0.0:${await localServer()}`);
    expect(await ollama()).toMatchObject({ ready: true });
  });

  it("finds Ollama at the address saved in the panel", async () => {
    setAgentSettings({ ollama: { baseUrl: `http://127.0.0.1:${await localServer()}` } });
    expect(await ollama()).toMatchObject({ ready: true });
  });

  it.each([
    ["lmstudio", "COMFYUI_MCP_LMSTUDIO_HOST"],
    ["llamacpp", "COMFYUI_MCP_LLAMACPP_HOST"],
  ])("finds %s at the address in %s", async (id, name) => {
    vi.stubEnv(name, `http://127.0.0.1:${await localServer()}/v1`);
    expect((await listAgents()).find((agent) => agent.id === id)).toMatchObject({ ready: true });
  });
});

describe("the Ollama chat", () => {
  const host = (deps = {}) => (new OllamaBackend(deps) as unknown as { host: string }).host;

  it("adds what OLLAMA_HOST may leave out", () => {
    vi.stubEnv("OLLAMA_HOST", "0.0.0.0");
    expect(host()).toBe("http://127.0.0.1:11434");
  });

  it("keeps the address it was given", () => {
    vi.stubEnv("OLLAMA_HOST", "other:1");
    expect(host({ api: "openai", host: "https://openrouter.ai/api/v1/" })).toBe("https://openrouter.ai/api/v1");
  });

  it.each(["", "/"])("asks Ollama's own API at the root when the address ends in /v1%s", async (end) => {
    const backend = new OllamaBackend({ api: "ollama", host: `http://127.0.0.1:${await localServer()}/v1${end}` });
    expect((await backend.listModels()).map((m) => m.id)).toContain("m");
  });

  it("frees both models for a render after a switch from one to the other", async () => {
    const unloaded: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk)).on("end", () => {
        if (req.url === "/api/generate") unloaded.push((JSON.parse(body) as { model: string }).model);
        const loaded = ["first:4b", "theirs:70b", "second:4b"].map((model) => ({ model, size_vram: 1 }));
        const known: Record<string, unknown> = {
          "/api/version": { version: "0.31.1" },
          "/api/chat": { message: { role: "assistant", content: "hello" }, done: true },
          "/api/ps": { models: loaded },
          "/api/generate": {},
        };
        res.statusCode = known[req.url ?? ""] ? 200 : 404;
        res.end(`${JSON.stringify(known[req.url ?? ""] ?? {})}\n`);
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const backend = new OllamaBackend({ host: address, model: "first:4b" });
    async function* channel() {
      yield { text: "hi" } as NeutralTurn;
      await backend.setModel("second:4b");
      yield { text: "hi again" } as NeutralTurn;
    }
    for await (const _event of backend.run({ channel: channel() } as BackendStartOptions));
    // The chat has moved on to a third model that hasn't answered yet.
    await unloadOllamaForRender({ address, model: "third:4b", comfyuiUrl: "http://127.0.0.1:8188", forceRemote: false });
    expect(unloaded.sort()).toEqual(["first:4b", "second:4b"]);
  });

  // Ollama loads a model anew when the context size differs, and the next message would wait for it.
  it.each([
    ["the size worked out for another model", "other:4b", {}, 40960],
    ["a size set in the panel", "artokun/gemma4-comfyui-mcp:e4b", { contextSetting: () => 12288 }, 12288],
    ["no size for our own model, which has one built in", "artokun/gemma4-comfyui-mcp:e4b", {}, undefined],
  ])("is loaded again after a render with the context size the chat uses: %s", async (_name, model, deps, expected) => {
    const sent: Record<string, number | undefined> = {};
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk)).on("end", () => {
        if (req.url === "/api/chat" || req.url === "/api/generate") {
          sent[req.url] = (JSON.parse(body) as { options?: { num_ctx?: number } }).options?.num_ctx;
        }
        const known: Record<string, unknown> = {
          "/api/version": { version: "0.40.25" },
          "/api/show": { model_info: { "general.architecture": "x", "x.context_length": 40960 } },
          "/api/chat": { message: { role: "assistant", content: "hello" }, done: true },
          "/api/generate": { done: true },
        };
        res.statusCode = known[req.url ?? ""] ? 200 : 404;
        res.end(`${JSON.stringify(known[req.url ?? ""] ?? {})}\n`);
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    async function* channel() {
      yield { text: "hi" } as NeutralTurn;
    }
    for await (const _event of new OllamaBackend({ host: address, model, ...deps }).run({ channel: channel() } as BackendStartOptions));
    expect(await warmOllama({ address, model, comfyuiUrl: "http://127.0.0.1:8188", forceRemote: false })).toBe(true);
    expect(sent).toEqual({ "/api/chat": expected, "/api/generate": expected });
  });
});

describe("a server that asks for a key", () => {
  const backend = (host: string, api: "ollama" | "openai", apiKey?: string) => new OllamaBackend({ host, api, apiKey, keyPerServer: true, historyDir: home, connectToolClients: async () => ({}) });
  it("is told apart from one that can't be reached, with or without a key", async () => {
    vi.stubGlobal("fetch", (async () => new Response("{}", { status: 401 })) as typeof fetch);
    await expect(backend("http://gpu-box:8000/v1", "openai").prepare()).rejects.toMatchObject({ needsKey: { address: "http://gpu-box:8000/v1", refused: false } });
    await expect(backend("http://gpu-box:8000/v1", "openai", "made-up").prepare()).rejects.toMatchObject({ needsKey: { refused: true } });
    await expect(backend("http://gpu-box:8000", "ollama").prepare()).rejects.toMatchObject({ needsKey: { refused: false } });
    const other = new OllamaBackend({ host: "http://gpu-box:8000/v1", api: "openai", historyDir: home, connectToolClients: async () => ({}) });
    await expect(other.prepare()).rejects.toThrow("not reachable or rejected the key");
  });

  it("ends a turn with the same, when the key stops working in the middle of a chat", async () => {
    let asked = 0;
    vi.stubGlobal("fetch", (async () => (asked++ ? new Response("{}", { status: 403 }) : Response.json({ data: [] }))) as typeof fetch);
    async function* channel(): AsyncGenerator<NeutralTurn> {
      yield { text: "hello" } as NeutralTurn;
    }
    const events = [];
    for await (const ev of backend("http://gpu-box:8000/v1", "openai", "made-up").run({ channel: channel() } as BackendStartOptions)) events.push(ev);
    expect(events.find((ev) => ev.type === "error")).toMatchObject({ needsKey: { address: "http://gpu-box:8000/v1", refused: true } });
  });
});

describe("on Auto", () => {
  const backend = (autoModel: () => Promise<string | NeededModel | undefined>) =>
    new OllamaBackend({ host: "http://gpu-box:11434", model: "before:1b", autoModel, historyDir: home, connectToolClients: async () => ({}) });
  const asked: string[] = [];
  beforeEach(() => {
    asked.length = 0;
    vi.stubGlobal("fetch", (async (url: string, init?: RequestInit) => {
      if (init?.body) asked.push(`${new URL(url).pathname} ${(JSON.parse(String(init.body)) as { model?: string }).model}`);
      if (url.endsWith("/api/version")) return Response.json({ version: "0.40.25" });
      return new Response(`${JSON.stringify({ message: { role: "assistant", content: "hello" }, done: true })}\n`);
    }) as typeof fetch);
  });
  async function* channel(): AsyncGenerator<NeutralTurn> {
    yield { text: "hello" } as NeutralTurn;
  }

  it("asks no model for an answer when Auto may load none, and says which one there is", async () => {
    const needsModel = { address: "http://gpu-box:11434", model: "large:32b", size: 35e9, only: true };
    await expect(backend(async () => needsModel).prepare()).rejects.toMatchObject({ needsModel });
    expect(asked).toEqual([]);
  });

  it("starts with the model that the server has now", async () => {
    // Claude's default comes along when the person picked nothing.
    const run = backend(async () => "small:3b").run({ channel: channel(), model: "claude-opus-5-6" } as BackendStartOptions);
    for await (const _event of run);
    expect(asked.filter((a) => a.startsWith("/api/chat"))).toEqual(["/api/chat small:3b"]);
    asked.length = 0;
    for await (const _event of backend(async () => undefined).run({ channel: channel() } as BackendStartOptions));
    expect(asked.filter((a) => a.startsWith("/api/chat"))).toEqual(["/api/chat before:1b"]);
  });
});
