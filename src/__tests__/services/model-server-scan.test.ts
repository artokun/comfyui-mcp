import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressCandidates, scanModelServer } from "../../services/model-server-scan.js";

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

describe("addressCandidates", () => {
  it.each([
    ["gpu-box", ["http://gpu-box:11434"]],
    ["gpu-box:11500", ["http://gpu-box:11500"]],
    ["192.168.1.5/v1", ["http://192.168.1.5:11434/v1"]],
    ["http://gpu-box", ["http://gpu-box", "http://gpu-box:11434"]],
    ["http://gpu-box:80", ["http://gpu-box"]],
    ["https://models.example.com/v1", ["https://models.example.com/v1"]],
    ["models.example.com", ["http://models.example.com:11434", "https://models.example.com"]],
    ["", ["http://127.0.0.1:11434"]],
    ["ftp://gpu-box", []],
    ["not a host", []],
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
        models: [
          { id: "chat:8b", size: 5e9, params: "8.0B", tools: true },
          { id: "plain:1b", size: 1e9, params: "1.0B", tools: false },
          { id: "big:cloud", cloud: true },
          { id: "older:7b", size: 4e9 },
        ],
      });
    }
    expect(new Set(asked.map((a) => a.path))).toEqual(new Set(["GET /api/tags"]));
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

  it("follows no redirect to another server", async () => {
    const other = await serve({ "/api/tags": json(TAGS) });
    const at = await serve({ "/api/tags": (_, res) => res.writeHead(302, { location: `http://${other}/api/tags` }).end() });
    expect((await scanModelServer(at)).status).toBe("not_a_server");
  });

  it("tells an empty server, another kind of server and none apart", async () => {
    expect((await scanModelServer(await serve({ "/api/tags": json({ models: [] }) }))).status).toBe("empty");
    expect((await scanModelServer(await serve({ "/api/tags": (_, res) => res.end("<html>") }))).status).toBe("not_a_server");
    const gone = await serve({});
    await new Promise((done) => servers.pop()!.close(done));
    expect(await scanModelServer(gone)).toMatchObject({ status: "unreachable", address: `http://${gone}` });
    expect((await scanModelServer("not a host")).status).toBe("bad_address");
  });
});

describe("a key the person has just entered", () => {
  const locked = (key: string) => (req: IncomingMessage, res: ServerResponse) =>
    req.headers.authorization === `Bearer ${key}` ? json({ data: [{ id: "chat" }] })(req, res) : json({}, 401)(req, res);

  it("opens the server, and the answer says that it was used", async () => {
    const at = await serve({ "/api/tags": json({}, 401), "/v1/models": locked("made-up") });
    expect(await scanModelServer(`http://${at}`)).toMatchObject({ status: "needs_key", keySent: false });
    expect(await scanModelServer(`http://${at}`, { key: "wrong" })).toMatchObject({ status: "needs_key", keySent: true });
    expect(await scanModelServer(`http://${at}/v1`, { key: "made-up", keyFor: () => "older" })).toMatchObject({ status: "found", keySent: true, address: `http://${at}/v1`, api: "openai" });
    expect(asked.filter((a) => a.path.includes("/api/tags")).every((a) => a.authorization === undefined)).toBe(true);
  });

  it("isn't sent when the server doesn't ask for one", async () => {
    const at = await serve({ "/api/tags": json(TAGS) });
    const scan = await scanModelServer(`http://${at}`, { key: "made-up" });
    expect(scan.status).toBe("found");
    expect(scan.keySent).toBeUndefined();
    expect(asked.some((a) => a.authorization)).toBe(false);
  });

  it("goes to the address as it is written, to no other port or scheme", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response("{}", { status: 401 });
    }) as unknown as typeof fetch;
    for (const typed of ["http://gpu-box/v1", "models.example.com"]) await scanModelServer(typed, { key: "made-up", fetchImpl });
    expect([...new Set(urls.map((u) => new URL(u).origin))]).toEqual(["http://gpu-box", "http://models.example.com:11434"]);
  });
});
