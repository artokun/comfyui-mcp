import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressCandidates, pastedAddress, scanModelServer } from "../../services/model-server-scan.js";

let servers: Server[] = [];
let asked: Array<{ path: string; authorization?: string }> = [];

beforeEach(() => {
  asked = [];
  vi.stubEnv("OLLAMA_HOST", "");
  vi.stubEnv("COMFYUI_MCP_OLLAMA_BASE_URL", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
  servers = [];
});

type Answers = Record<string, (req: IncomingMessage, res: ServerResponse) => void>;
async function serve(answers: Answers): Promise<string> {
  const server = createServer((req, res) => {
    asked.push({ path: `${req.method} ${req.url}`, authorization: req.headers.authorization });
    const answer = answers[req.url ?? ""];
    if (answer) return answer(req, res);
    res.writeHead(404).end("no");
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const json = (value: unknown, status = 200) => (_: IncomingMessage, res: ServerResponse) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
};

const TAGS = {
  models: [
    { name: "chat:8b", size: 5e9, details: { parameter_size: "8.0B" }, capabilities: ["completion", "tools"] },
    { name: "plain:1b", size: 1e9, details: { parameter_size: "1.0B" }, capabilities: ["completion"] },
    { name: "embed:latest", size: 1e8, capabilities: ["embedding"] },
    { name: "big:cloud", size: 400, remote_host: "https://ollama.com" },
    { name: "older:7b", size: 4e9 },
    { size: 1 },
    null,
  ],
};

describe("what people paste", () => {
  it.each([
    "http://me:made-up@gpu-box:11434",
    "me:made-up@gpu-box",
    "OLLAMA_HOST=http://me:made-up@gpu-box:11434",
    "(http://me@gpu-box:11434)",
    "export OLLAMA_HOST='http://me:made-up@gpu-box:11434'",
    '$env:OLLAMA_HOST = "me:made-up@gpu-box:11434"',
    'Environment="OLLAMA_HOST=me:made-up@gpu-box"',
    "\"http://me:made-up@gpu-box:11434\"",
    "<http://me:made-up@gpu-box:11434/v1>",
    "curl -s http://me:made-up@gpu-box:11434/api/tags",
    "http://me:made-up@[fd00::5]:11434",
  ])("asks nothing with a user name or a password in it: %s", async (typed) => {
    const fetchImpl = vi.fn();
    const scan = await scanModelServer(typed, { fetchImpl });
    expect(scan.status).toBe("bad_address");
    expect(JSON.stringify(scan)).not.toContain("made-up");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [" 'gpu-box' ", "gpu-box"],
    ["`192.168.1.20:11434`,", "192.168.1.20:11434"],
    ["http://gpu-box:11434/", "http://gpu-box:11434"],
    ["http://gpu-box:11434/api", "http://gpu-box:11434"],
    ["http://gpu-box:11434/api/tags?x=1", "http://gpu-box:11434"],
    ["http://gpu-box:8000/v1/chat/completions", "http://gpu-box:8000/v1"],
    ["https://openrouter.example/api/v1", "https://openrouter.example/api/v1"],
    ["https://host.example/ollama/", "https://host.example/ollama"],
    ["OLLAMA_HOST=gpu-box:11500", "gpu-box:11500"],
    ["export OLLAMA_HOST='http://gpu-box:11434'", "http://gpu-box:11434"],
    ['Environment="OLLAMA_HOST=10.0.0.5"', "10.0.0.5"],
    ['$env:OLLAMA_HOST = "10.0.0.5:11434"', "10.0.0.5:11434"],
    ["curl http://10.0.0.5:11434/api/tags -s", "http://10.0.0.5:11434"],
    ["gpu-box : 11434", "gpu-box:11434"],
    ["10.0.0.5 11434", "10.0.0.5:11434"],
    ["[fd00::5]:11434", "[fd00::5]:11434"],
    ["fd00::5", "fd00::5"],
  ])("%s", (pasted, address) => {
    expect(pastedAddress(pasted)).toBe(address);
  });
});

describe("addressCandidates", () => {
  it.each([
    ["gpu-box", ["http://gpu-box:11434", "http://gpu-box"]],
    ["gpu-box.local", ["http://gpu-box.local:11434", "http://gpu-box.local"]],
    ["gpu-box.tail1234.ts.net", ["http://gpu-box.tail1234.ts.net:11434", "https://gpu-box.tail1234.ts.net", "http://gpu-box.tail1234.ts.net"]],
    ["100.101.102.103", ["http://100.101.102.103:11434", "http://100.101.102.103"]],
    ["fd00::5", ["http://[fd00::5]:11434", "http://[fd00::5]"]],
    ["gpu-box:11500", ["http://gpu-box:11500", "https://gpu-box:11500"]],
    ["gpu-box:443", ["https://gpu-box"]],
    ["192.168.1.5/v1", ["http://192.168.1.5:11434/v1", "http://192.168.1.5/v1"]],
    ["http://gpu-box", ["http://gpu-box", "http://gpu-box:11434"]],
    ["http://gpu-box:80", ["http://gpu-box"]],
    ["https://models.example.com/v1", ["https://models.example.com/v1", "https://models.example.com:11434/v1"]],
    ["models.example.com", ["https://models.example.com", "https://models.example.com:11434", "http://models.example.com:11434"]],
    ["models.example.com:8443", ["https://models.example.com:8443", "http://models.example.com:8443"]],
    ["ollama.com", ["https://ollama.com", "https://ollama.com:11434", "http://ollama.com:11434"]],
    ["", ["http://127.0.0.1:11434"]],
    ["ftp://gpu-box", []],
    ["not a host", []],
    ["''", []],
    // Only the server itself can mean "every address of this computer".
    ["OLLAMA_HOST=0.0.0.0:11434", []],
  ])("reads %s", (typed, candidates) => {
    expect(addressCandidates(typed)).toEqual(candidates);
  });
});

describe("scanModelServer", () => {
  it("lists Ollama's chat models and says which can use tools", async () => {
    const at = await serve({ "/api/tags": json(TAGS) });
    for (const typed of [at, `http://${at}/`, `${at}/v1`]) {
      expect(await scanModelServer(typed)).toEqual({
        status: "found",
        address: `http://${at}`,
        api: "ollama",
        ollama: true,
        models: [
          { id: "chat:8b", size: 5e9, params: "8.0B", tools: true },
          { id: "plain:1b", size: 1e9, params: "1.0B", tools: false },
          { id: "big:cloud", cloud: true },
          { id: "older:7b", size: 4e9 },
        ],
      });
    }
    expect(new Set(asked.map((a) => a.path))).toEqual(new Set(["GET /api/tags", "GET /api/ps"]));
  });

  it("uses the OpenAI-compatible API where Ollama's own isn't there", async () => {
    const at = await serve({ "/v1/models": json({ data: [{ id: "m1" }, { id: "text-embedding-x" }] }) });
    expect(await scanModelServer(at)).toEqual({ status: "found", address: `http://${at}/v1`, api: "openai", models: [{ id: "m1" }] });
  });

  it("doesn't take llama.cpp for Ollama", async () => {
    const both = json({ models: [{ name: "a.gguf" }], data: [{ id: "a.gguf" }] });
    const at = await serve({ "/api/tags": both, "/v1/models": both });
    expect(await scanModelServer(at)).toMatchObject({ status: "found", api: "openai", address: `http://${at}/v1` });
  });

  it("sends the key only when it may go there, and says whether it did", async () => {
    const locked: Answers = {
      "/api/tags": json({}, 401),
      "/v1/models": (req, res) => (req.headers.authorization === "Bearer right" ? json({ data: [{ id: "m" }] })(req, res) : json({}, 403)(req, res)),
    };
    const at = await serve(locked);
    const none = { status: "needs_key", api: "openai", address: `http://${at}/v1`, models: [] };
    expect(await scanModelServer(at)).toEqual({ ...none, keySent: false });
    expect(asked.some((a) => a.authorization)).toBe(false);
    expect(await scanModelServer(at, { keyFor: () => "wrong" })).toEqual({ ...none, keySent: true });
    const keyFor = vi.fn(() => "right");
    expect(await scanModelServer(at, { keyFor })).toMatchObject({ status: "found", api: "openai" });
    expect(keyFor).toHaveBeenCalledWith(`http://${at}/v1`);
  });

  it("says which model is loaded, and doesn't mind a server that can't say", async () => {
    const at = await serve({ "/api/tags": json(TAGS), "/api/ps": json({ models: [{ name: "older:7b" }, null] }) });
    expect((await scanModelServer(at)).models.filter((m) => m.loaded).map((m) => m.id)).toEqual(["older:7b"]);
    const broken = await serve({ "/api/tags": json(TAGS), "/api/ps": (_, res) => res.end("<html>") });
    expect((await scanModelServer(broken)).models.some((m) => m.loaded)).toBe(false);
  });

  it("knows the size of a model on an Ollama behind a key, and still chats over /v1", async () => {
    const withKey = (value: unknown) => (req: IncomingMessage, res: ServerResponse) =>
      (req.headers.authorization === "Bearer right" ? json(value) : json({}, 401))(req, res);
    const at = await serve({ "/api/tags": withKey(TAGS), "/api/ps": withKey({ models: [{ name: "chat:8b" }] }), "/v1/models": withKey({ data: [{ id: "chat:8b" }] }) });
    const scan = await scanModelServer(at, { keyFor: () => "right" });
    expect(scan).toMatchObject({ status: "found", api: "openai", ollama: true, keySent: true, address: `http://${at}/v1` });
    expect(scan.models[0]).toEqual({ id: "chat:8b", size: 5e9, params: "8.0B", tools: true, loaded: true });
  });

  // A real lookup of a name that doesn't exist takes seconds on Windows.
  const found = async () => ["192.168.1.20"];

  it("doesn't wait for another port that stays silent", async () => {
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.includes(":11434/api/tags")) return Response.json(TAGS);
      if (url.includes(":11434/")) return new Response("", { status: 404 });
      return new Promise((_, fail) => init!.signal!.addEventListener("abort", () => fail(new Error("stopped"))));
    }) as unknown as typeof fetch;
    const started = Date.now();
    expect(await scanModelServer("gpu-box", { fetchImpl, resolve: found, settleMs: 20 })).toMatchObject({ status: "found", address: "http://gpu-box:11434" });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("says why nothing answers", async () => {
    const failing = (cause: unknown) => (async () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause }))) as unknown as typeof fetch;
    for (const [cause, reason] of [
      [{ code: "ECONNREFUSED" }, "refused"],
      [{ errors: [{ code: "ECONNREFUSED" }, { code: "ECONNREFUSED" }] }, "refused"],
      [{ code: "ENOTFOUND" }, "no_host"],
      [{ code: "DEPTH_ZERO_SELF_SIGNED_CERT" }, "certificate"],
      [{ code: "EHOSTUNREACH" }, "no_answer"],
      [undefined, "no_answer"],
    ] as const) expect(await scanModelServer("gpu-box", { fetchImpl: failing(cause), resolve: found })).toMatchObject({ status: "unreachable", reason, address: "http://gpu-box:11434" });
  });

  it("a name that doesn't exist ends the scan, and nothing is asked", async () => {
    const fetchImpl = vi.fn();
    const resolve = vi.fn(async () => Promise.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" })));
    expect(await scanModelServer("gpu-bxo", { fetchImpl: fetchImpl as unknown as typeof fetch, resolve })).toMatchObject({ status: "unreachable", reason: "no_host", address: "http://gpu-bxo:11434" });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("follows no redirect to another server", async () => {
    const other = await serve({ "/api/tags": json(TAGS) });
    const at = await serve({ "/api/tags": (_, res) => res.writeHead(302, { location: `http://${other}/api/tags` }).end() });
    expect((await scanModelServer(at)).status).toBe("not_a_server");
  });

  it("asks no link-local and no metadata address, however it is written", async () => {
    const fetchImpl = vi.fn();
    const resolve = async (name: string) => ({ "sly.example": ["93.184.216.34", "169.254.169.254"], "cable.local": ["fe80::1", "169.254.3.4"] })[name] ?? [];
    for (const typed of [
      "169.254.169.254", "http://169.254.169.254/latest", "http://2852039166", "http://0xa9fea9fe:11434", "169.254.1.2:11434",
      "[fe80::1]:11434", "http://[::ffff:169.254.169.254]", "http://[fd00:ec2::254]", "100.100.100.200",
      "metadata.google.internal", "http://metadata.google.internal.", "metadata", "sly.example", "cable.local",
    ]) {
      expect(await scanModelServer(typed, { fetchImpl, resolve }), typed).toMatchObject({ status: "unreachable", reason: "link_local", models: [] });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks a home computer that has a link-local address beside its own", async () => {
    const fetchImpl = (async (url: string) => (url.endsWith("/api/tags") ? Response.json(TAGS) : new Response("", { status: 404 }))) as unknown as typeof fetch;
    expect(await scanModelServer("gpu-box.local", { fetchImpl, resolve: async () => ["fe80::1", "192.168.1.20"] })).toMatchObject({ status: "found" });
  });

  it("ends when it is cancelled, also while the name is looked up", async () => {
    const at = await serve({ "/api/tags": () => {} });
    for (const resolve of [undefined, () => new Promise<string[]>(() => {})]) {
      const stop = new AbortController();
      const scan = scanModelServer(resolve ? "gpu-box" : at, { signal: stop.signal, resolve });
      setTimeout(() => stop.abort(), 30);
      expect(await scan).toMatchObject({ status: "unreachable" });
    }
  });

  it("gives up after 6 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let done = false;
      const scan = scanModelServer("gpu-box", { resolve: () => new Promise(() => {}) }).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(5_900);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await scan;
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up as a whole, however many questions are open", async () => {
    const at = await serve({ "/api/tags": (_, res) => void setTimeout(() => res.writeHead(404).end(), 150), "/v1/models": () => {} });
    const started = Date.now();
    expect((await scanModelServer(at, { deadlineMs: 300 })).status).toBe("not_a_server");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("tells an empty server, another kind of server and none apart", async () => {
    expect((await scanModelServer(await serve({ "/api/tags": json({ models: [] }) }))).status).toBe("empty");
    expect((await scanModelServer(await serve({ "/api/tags": (_, res) => res.end("<html>") }))).status).toBe("not_a_server");
    const gone = await serve({});
    await new Promise((done) => servers.pop()!.close(done));
    expect(await scanModelServer(gone)).toMatchObject({ status: "unreachable", reason: "refused", address: `http://${gone}` });
    expect((await scanModelServer("not a host")).status).toBe("bad_address");
  });
});
