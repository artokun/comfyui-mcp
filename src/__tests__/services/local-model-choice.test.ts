import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { discoverBackendAvailability } from "../../orchestrator/backend-readiness.js";
import { describeAgent } from "../../orchestrator/list-agents.js";
import { DEFAULT_OLLAMA_MODEL, lmstudioModelState, ollamaModelState, openaiModelState } from "../../services/local-model-choice.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});

async function serve(answer: (path: string, body: string) => unknown): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk)).on("end", () => {
      const reply = answer(req.url ?? "", body);
      res.statusCode = reply === undefined ? 404 : 200;
      res.end(JSON.stringify(reply ?? { error: "not found" }));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** 4 GB unless it says otherwise. `size: null` is a server that doesn't show it. */
type Installed = Record<string, { caps?: string[]; cloud?: boolean; size?: number | null }>;
const ollama = (installed: Installed) =>
  serve((path, body) => {
    if (path === "/api/tags") {
      return { models: Object.entries(installed).map(([name, m]) => ({ name, ...(m.size === null ? {} : { size: m.size ?? 4e9 }), ...(m.cloud ? { remote_host: "https://ollama.com:443" } : {}) })) };
    }
    const found = path === "/api/show" ? installed[(JSON.parse(body) as { model: string }).model] : undefined;
    return found && (found.caps ? { capabilities: found.caps } : {});
  });

const TOOLS = { caps: ["completion", "tools"] };
const PLAIN = { caps: ["completion"] };
const EMBED = { caps: ["embedding"] };

describe("the model Ollama answers with", () => {
  it("is our default when that is installed", async () => {
    const address = await ollama({ "qwen3:4b": TOOLS, [DEFAULT_OLLAMA_MODEL]: TOOLS });
    expect(await ollamaModelState({ address })).toEqual({ kind: "ready", model: DEFAULT_OLLAMA_MODEL });
  });

  it("is an installed chat model with tools when the default is missing", async () => {
    const address = await ollama({ "nomic-embed-text:latest": EMBED, "gemma2:2b": PLAIN, "qwen3:4b": TOOLS, "llama3.2:3b": TOOLS });
    expect(await ollamaModelState({ address })).toEqual({ kind: "ready", model: "qwen3:4b", insteadOf: DEFAULT_OLLAMA_MODEL });
  });

  it("stays the one a conversation runs on, while it is installed", async () => {
    const both = await ollama({ "llama3.2:3b": TOOLS, "qwen3:4b": TOOLS });
    expect(await ollamaModelState({ address: both, inUse: "qwen3:4b" })).toEqual({ kind: "ready", model: "qwen3:4b", insteadOf: DEFAULT_OLLAMA_MODEL });
    const withDefault = await ollama({ [DEFAULT_OLLAMA_MODEL]: TOOLS, "qwen3:4b": TOOLS });
    expect(await ollamaModelState({ address: withDefault, inUse: "qwen3:4b" })).toEqual({ kind: "ready", model: "qwen3:4b" });
    expect(await ollamaModelState({ address: withDefault, inUse: "gone:1b" })).toEqual({ kind: "ready", model: DEFAULT_OLLAMA_MODEL });
    expect(await ollamaModelState({ address: withDefault, inUse: "qwen3:4b", chosen: "mine:1b" })).toMatchObject({ kind: "missing", model: "mine:1b" });
    const studio = await serve((path) => (path === "/v1/models" ? { data: [{ id: "a" }, { id: "b" }] } : undefined));
    expect(await lmstudioModelState({ address: studio, inUse: "b" })).toEqual({ kind: "ready", model: "b" });
    expect(await lmstudioModelState({ address: studio, inUse: "gone" })).toEqual({ kind: "ready", model: "a" });
  });

  it("is a pinned model first, then our own in another size", async () => {
    const address = await ollama({ "qwen3:4b": TOOLS, "artokun/gemma4-comfyui-mcp:12b": TOOLS, "llama3.2:3b": TOOLS });
    expect(await ollamaModelState({ address })).toMatchObject({ model: "artokun/gemma4-comfyui-mcp:12b" });
    expect(await ollamaModelState({ address, preferred: ["not-here:1b", "llama3.2:3b"] })).toMatchObject({ model: "llama3.2:3b" });
  });

  it("is the one that is loaded already, before one that must be loaded first", async () => {
    const address = await serve((path) => {
      if (path === "/api/tags") return { models: [{ name: "artokun/gemma4-comfyui-mcp:12b" }, { name: "qwen3:4b" }] };
      if (path === "/api/ps") return { models: [{ name: "qwen3:4b" }] };
      return undefined;
    });
    const withTools = (async (url: string, init?: RequestInit) =>
      url.endsWith("/api/show") && !String(init?.body).includes(DEFAULT_OLLAMA_MODEL) ? Response.json({ capabilities: ["completion", "tools"] }) : fetch(url, init)) as typeof fetch;
    expect(await ollamaModelState({ address, fetchImpl: withTools })).toMatchObject({ kind: "ready", model: "qwen3:4b" });
  });

  it("is no giant on another computer, whose memory we don't know", async () => {
    const models = [{ name: "giant:200b", size: 120e9 }, { name: "small:8b", size: 5e9 }];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/tags")) return Response.json({ models });
      if (url.endsWith("/api/show") && !String(init?.body).includes(DEFAULT_OLLAMA_MODEL)) return Response.json({ capabilities: ["completion", "tools"] });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    expect(await ollamaModelState({ address: "http://gpu-box:11434", fetchImpl })).toMatchObject({ model: "small:8b" });
  });

  it("is one that fits in this computer's memory, if there is one", async () => {
    const big = { ...TOOLS, size: 40e9 };
    const small = { ...TOOLS, size: 3e9 };
    const address = await ollama({ "llama3.3:70b": big, "qwen3:4b": small });
    expect(await ollamaModelState({ address, memory: 16e9 })).toMatchObject({ model: "qwen3:4b" });
    expect(await ollamaModelState({ address, memory: 64e9 })).toMatchObject({ model: "qwen3:4b" });
    expect(await ollamaModelState({ address, memory: 16e9, preferred: ["llama3.3:70b"] })).toMatchObject({ model: "llama3.3:70b" });
  });

  // "http://gpu-box:11434" with these models, of which `loaded` are in its memory.
  const box = (sizes: Record<string, number>, loaded: string[] = []) => ({
    address: "http://gpu-box:11434",
    fetchImpl: (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/tags")) return Response.json({ models: Object.entries(sizes).map(([name, gb]) => ({ name, size: gb * 1e9 })) });
      if (url.endsWith("/api/ps")) return Response.json({ models: loaded.map((name) => ({ name })) });
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      return model in sizes ? Response.json({ capabilities: model.startsWith("embed") ? ["embedding"] : ["completion", "tools"] }) : new Response("{}", { status: 404 });
    }) as typeof fetch,
  });
  const all = { "giant:200b": 120, "mid:14b": 9, "small:3b": 2, "embed:1b": 0.5, [DEFAULT_OLLAMA_MODEL]: 10 };

  it("on a server: the one loaded there, else the one last used, else ours, else the smallest", async () => {
    const lastUsed = "mid:14b";
    expect(await ollamaModelState({ ...box(all, ["embed:1b", "small:3b"]), lastUsed })).toEqual({ kind: "ready", model: "small:3b" });
    expect(await ollamaModelState({ ...box(all, ["small:3b", "mid:14b"]), lastUsed })).toMatchObject({ model: "mid:14b" });
    expect(await ollamaModelState({ ...box(all), lastUsed })).toMatchObject({ model: "mid:14b" });
    expect(await ollamaModelState({ ...box(all), lastUsed: "gone:1b" })).toMatchObject({ model: DEFAULT_OLLAMA_MODEL });
    const { [DEFAULT_OLLAMA_MODEL]: _, ...others } = all;
    expect(await ollamaModelState(box(others))).toEqual({ kind: "ready", model: "small:3b" });
  });

  it("is above 20 GB only when it is loaded or the person has named it", async () => {
    const giants = { "giant:200b": 120, "large:32b": 20.1, "embed:1b": 0.5 };
    expect(await ollamaModelState(box(giants))).toEqual({ kind: "too-big", installed: ["giant:200b", "large:32b"], offer: { model: "large:32b", size: 20.1e9 } });
    expect(await ollamaModelState({ ...box(giants), inUse: "giant:200b" })).toMatchObject({ kind: "too-big" });
    expect(await ollamaModelState(box(giants, ["giant:200b"]))).toMatchObject({ kind: "ready", model: "giant:200b", big: true });
    expect(await ollamaModelState({ ...box(giants), lastUsed: "large:32b" })).toMatchObject({ kind: "ready", model: "large:32b" });
    expect(await ollamaModelState({ ...box(giants), chosen: "large:32b" })).toEqual({ kind: "ready", model: "large:32b" });
    expect(await ollamaModelState({ address: await ollama({ "llama3.3:70b": { ...TOOLS, size: 40e9 } }), memory: 128e9 })).toMatchObject({ kind: "too-big" });
  });

  it("is of unknown size only when it is loaded or the one last used there", async () => {
    const hidden = { "a:1b": { ...TOOLS, size: null }, "b:1b": { ...TOOLS, size: null } };
    const at = { address: "http://gpu-box:11434" };
    const behindProxy = await ollama(hidden);
    const fetchImpl = ((url: string, init?: RequestInit) => fetch(url.replace(at.address, behindProxy), init)) as typeof fetch;
    expect(await ollamaModelState({ ...at, fetchImpl })).toEqual({ kind: "too-big", installed: ["a:1b", "b:1b"] });
    expect(await ollamaModelState({ ...at, fetchImpl, inUse: "b:1b" })).toMatchObject({ kind: "too-big" });
    expect(await ollamaModelState({ ...at, fetchImpl, lastUsed: "b:1b" })).toMatchObject({ kind: "ready", model: "b:1b" });
    const loaded = ((url: string, init?: RequestInit) => (url.endsWith("/api/ps") ? Promise.resolve(Response.json({ models: [{ name: "a:1b" }] })) : fetchImpl(url, init))) as typeof fetch;
    // `big`: used because it is loaded, so it isn't remembered as the person's.
    expect(await ollamaModelState({ ...at, fetchImpl: loaded })).toEqual({ kind: "ready", model: "a:1b", big: true });
    expect(await ollamaModelState({ ...at, fetchImpl: ((url: string, init?: RequestInit) => (url.endsWith("/api/tags") ? Promise.resolve(Response.json({ models: [{ name: "a:1b" }, { name: "c:3b", size: 2e9 }] })) : fetchImpl(url, url.endsWith("/api/show") ? { ...init, body: String(init?.body).replace("c:3b", "a:1b") } : init))) as typeof fetch })).toEqual({ kind: "ready", model: "c:3b" });
  });

  it("on this computer stays our default, whatever another program has loaded", async () => {
    expect(await ollamaModelState({ ...box(all, ["small:3b"]), address: "http://127.0.0.1:11434" })).toMatchObject({ model: DEFAULT_OLLAMA_MODEL });
  });

  it("on a /v1 server follows the same order, and is none whose size isn't known", () => {
    const ids = (...names: string[]) => names.map((id) => ({ id }));
    expect(openaiModelState(ids("a", "b"), {})).toEqual({ kind: "too-big", installed: ["a", "b"] });
    expect(openaiModelState(ids("a"), {})).toEqual({ kind: "too-big", installed: ["a"], offer: { model: "a" } });
    expect(openaiModelState(ids("a", DEFAULT_OLLAMA_MODEL), {})).toMatchObject({ kind: "too-big" });
    expect(openaiModelState(ids("a", "b"), { inUse: "b" })).toMatchObject({ kind: "too-big" });
    expect(openaiModelState(ids("a", "b"), { lastUsed: "b" })).toMatchObject({ kind: "ready", model: "b" });
    expect(openaiModelState([{ id: "a" }, { id: "b", loaded: true }], {})).toEqual({ kind: "ready", model: "b", big: true });
    expect(openaiModelState([{ id: "a" }, { id: "b", loaded: true }], { lastUsed: "a" })).toMatchObject({ kind: "ready", model: "b" });
    expect(openaiModelState([{ id: "a", size: 9e9 }, { id: "b", size: 2e9 }, { id: "c", size: 1e9, tools: false }], {})).toEqual({ kind: "ready", model: "b" });
    expect(openaiModelState([{ id: "a", size: 9e9 }, { id: "b", size: 2e9 }], { inUse: "a" })).toEqual({ kind: "ready", model: "a" });
    expect(openaiModelState([{ id: "a", size: 90e9 }], {})).toMatchObject({ kind: "too-big" });
    expect(openaiModelState([{ id: "a", size: 90e9, loaded: true }], {})).toEqual({ kind: "ready", model: "a", big: true });
    expect(openaiModelState(ids("a", "b"), { chosen: "x" })).toEqual({ kind: "ready", model: "x" });
    expect(openaiModelState([], {})).toEqual({ kind: "unknown" });
  });

  it("is never changed when the person chose one", async () => {
    const address = await ollama({ "nomic-embed-text:latest": EMBED, "gemma2:2b": PLAIN, [DEFAULT_OLLAMA_MODEL]: TOOLS });
    expect(await ollamaModelState({ address, chosen: "gemma2:2b" })).toEqual({ kind: "ready", model: "gemma2:2b" });
    expect(await ollamaModelState({ address, chosen: "mistral:7b" })).toEqual({
      kind: "missing", model: "mistral:7b", installed: [DEFAULT_OLLAMA_MODEL, "gemma2:2b"],
    });
  });

  it("is not a cloud model unless the person chose it", async () => {
    const address = await ollama({ "gpt-oss:120b-cloud": { ...TOOLS, cloud: true } });
    expect(await ollamaModelState({ address })).toEqual({ kind: "cloud-only", installed: ["gpt-oss:120b-cloud"] });
    expect(await ollamaModelState({ address, chosen: "gpt-oss:120b-cloud" })).toMatchObject({ kind: "ready" });
  });

  it("is none when nothing fits", async () => {
    expect(await ollamaModelState({ address: await ollama({}) })).toEqual({ kind: "none" });
    expect(await ollamaModelState({ address: await ollama({ "nomic-embed-text:latest": EMBED }) })).toEqual({ kind: "none" });
    expect(await ollamaModelState({ address: await ollama({ "gemma2:2b": PLAIN }) })).toEqual({ kind: "no-tools", installed: ["gemma2:2b"] });
  });

  it("may be one an old Ollama says nothing about", async () => {
    const address = await ollama({ "mistral:7b": {} });
    expect(await ollamaModelState({ address })).toMatchObject({ kind: "ready", model: "mistral:7b" });
  });

  it("stays unknown when the server doesn't answer", async () => {
    expect(await ollamaModelState({ address: await serve(() => undefined) })).toEqual({ kind: "unknown" });
    expect(await ollamaModelState({ address: "http://127.0.0.1:1", timeoutMs: 500 })).toEqual({ kind: "unknown" });
  });
});

const lmstudio = (models: Array<{ id: string; type?: string; state?: string; capabilities?: string[] }>, details = true) =>
  serve((path) => (path === "/v1/models" ? { data: models.map(({ id }) => ({ id })) } : details && path === "/api/v0/models" ? { data: models } : undefined));

describe("the model LM Studio answers with", () => {
  const EMBEDDING = { id: "text-embedding-nomic-embed-text-v1.5", type: "embeddings" };

  it("is never the embedding model that comes with it", async () => {
    expect(await lmstudioModelState({ address: `${await lmstudio([EMBEDDING])}/v1` })).toEqual({ kind: "none" });
    expect(await lmstudioModelState({ address: `${await lmstudio([EMBEDDING, { id: "zephyr" }], false)}/v1` })).toEqual({ kind: "ready", model: "zephyr" });
  });

  it("is one made for tools, and rather one that is loaded", async () => {
    const address = await lmstudio([
      { id: "plain", type: "llm", state: "loaded" },
      { id: "tools", type: "llm", state: "not-loaded", capabilities: ["tool_use"] },
      { id: "tools-loaded", type: "vlm", state: "loaded", capabilities: ["tool_use"] },
    ]);
    expect(await lmstudioModelState({ address })).toEqual({ kind: "ready", model: "tools-loaded" });
    expect(await lmstudioModelState({ address, chosen: "plain" })).toEqual({ kind: "ready", model: "plain" });
    expect(await lmstudioModelState({ address, chosen: "gone" })).toMatchObject({ kind: "missing", model: "gone" });
  });
});

describe("what the desktop app and the panel are told", () => {
  const ask = async (installed: Installed, chosen?: string) => {
    const nobody = "http://127.0.0.1:1/v1";
    const [entry] = await discoverBackendAvailability([{ backend: "ollama", cli: false, auth: null, ready: false }], {
      ollamaBaseUrl: await ollama(installed), lmstudioBaseUrl: nobody, llamacppBaseUrl: nobody, chosenModels: { ollama: chosen },
    });
    return { available: entry.available, ...describeAgent(entry) };
  };

  it("needs a model when none is installed, and isn't picked by itself", async () => {
    expect(await ask({})).toMatchObject({ available: false, ready: true, needs: "model" });
  });

  it("needs a model when the chosen one is missing, but can be used", async () => {
    expect(await ask({ "qwen3:4b": TOOLS }, "mistral:7b")).toMatchObject({ available: true, ready: true, needs: "model" });
  });

  it("needs nothing when another model takes over", async () => {
    expect(await ask({ "qwen3:4b": TOOLS })).toMatchObject({ available: true, ready: true, needs: null });
  });
});
