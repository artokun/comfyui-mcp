import { describe, expect, it, afterEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { request, type Server } from "node:http";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseSessionIdleMs, startHttpServer } from "../../transport/http.js";

function stubServerFactory(): McpServer {
  const server = new McpServer(
    { name: "test-comfyui-mcp", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.tool("ping", "Returns pong", {}, async () => ({
    content: [{ type: "text" as const, text: "pong" }],
  }));
  server.tool(
    "echo",
    "Echoes the message",
    { message: z.string() },
    async ({ message }) => ({ content: [{ type: "text" as const, text: message }] }),
  );
  return server;
}

let httpServer: Server | undefined;
let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  client = undefined;
  // Guard: when a test never started a server (e.g. startHttpServer rejected),
  // httpServer is undefined and `?.close(cb)` would short-circuit without ever
  // invoking the callback — leaving the promise (and the hook) hanging forever.
  await new Promise<void>((resolve) => {
    if (httpServer) httpServer.close(() => resolve());
    else resolve();
  });
  httpServer = undefined;
});

async function connectClient(): Promise<{ client: Client; port: number }> {
  httpServer = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    createServer: stubServerFactory,
  });
  const port = (httpServer.address() as AddressInfo).port;
  const c = new Client({ name: "test-client", version: "0.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  client = c;
  return { client: c, port };
}

describe("startHttpServer (streamable-HTTP)", () => {
  it("completes an MCP handshake and lists tools over HTTP", async () => {
    const { client } = await connectClient();
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    expect(names).toEqual(["echo", "ping"]);
  });

  it("executes a tool call over HTTP", async () => {
    const { client } = await connectClient();
    const result = await client.callTool({ name: "echo", arguments: { message: "hi there" } });
    const text = (result.content as Array<{ type: string; text?: string }>).find(
      (c) => c.type === "text",
    );
    expect(text?.text).toBe("hi there");
  });

  it.each(["GET", "POST", "DELETE", "OPTIONS"])("checks local Host and Origin before %s dispatch", async (method) => {
    const createServer = vi.fn(stubServerFactory);
    httpServer = await startHttpServer({ host: "127.0.0.1", port: 0, createServer });
    const { port } = httpServer.address() as AddressInfo;
    const status = (headers: Record<string, string>) => new Promise<number | undefined>((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port, method, path: "/mcp", headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    expect(await status({ Host: `localhost.example:${port}` })).toBe(403);
    expect(await status({ Host: "127.0.0.1:1" })).toBe(403);
    expect(await status({ Origin: "https://other.example" })).toBe(403);
    expect(await status({ Origin: "null" })).toBe(403);
    expect(await status({ Origin: "" })).toBe(403);
    expect(await status({ Host: `localhost:${port}`, "Mcp-Session-Id": "expired" })).toBe(404);
    expect(createServer).not.toHaveBeenCalled();
  });

  it("returns 404 for non-/mcp paths", async () => {
    httpServer = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      createServer: stubServerFactory,
    });
    const port = (httpServer.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/nope`, { method: "GET" });
    expect(res.status).toBe(404);
  });

  it("rejects a POST that is not an initialize request with 400", async () => {
    httpServer = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      createServer: stubServerFactory,
    });
    const port = (httpServer.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    });
    expect(res.status).toBe(400);
  });

  // The protocol's only signal that a session is gone is the status code: 404
  // makes a client re-initialize by itself, 400 does not. Sessions are
  // process-local, so a restarted server sees its old clients' ids as unknown.
  it.each(["POST", "GET", "DELETE"] as const)(
    "answers 404 to a %s carrying a session id it does not know",
    async (method) => {
      httpServer = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        createServer: stubServerFactory,
      });
      const { port } = httpServer.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": "3f1c2b7e-0000-4000-8000-00000000dead",
        },
        body: method === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) : undefined,
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toMatch(/Session not found/);
      expect(body.error.message).toMatch(/initialize/);
    },
  );

  it("a client whose session id died with the old server process recovers on its own", async () => {
    const start = (port: number) =>
      startHttpServer({ host: "127.0.0.1", port, createServer: stubServerFactory });
    httpServer = await start(0);
    const { port } = httpServer.address() as AddressInfo;
    const url = new URL(`http://127.0.0.1:${port}/mcp`);

    const first = new Client({ name: "t", version: "0" });
    const firstTransport = new StreamableHTTPClientTransport(url);
    await first.connect(firstTransport);
    const deadSession = firstTransport.sessionId;
    expect(deadSession).toBeTruthy();

    // Restart: same port, empty session map.
    await new Promise<void>((resolve) => {
      httpServer!.closeAllConnections();
      httpServer!.close(() => resolve());
    });
    httpServer = await start(port);
    // The first client is abandoned, as a client of a crashed server would be.
    await first.close().catch(() => {});

    // The old id is refused as a SESSION problem…
    const stale = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": deadSession!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(stale.status).toBe(404);

    // …and a fresh initialize on the restarted server works.
    client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(url));
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("ping");
  });

  it("still answers 400 when no session id is sent at all", async () => {
    httpServer = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      createServer: stubServerFactory,
    });
    const { port } = httpServer.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "GET" });
    expect(res.status).toBe(400);
  });

  it("stays OPEN (no auth required) when no token is configured", async () => {
    // Same as the happy path — proves the default behavior is unchanged.
    const { client } = await connectClient();
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["echo", "ping"]);
  });
});

const TOKEN = "s3cr3t-token";

async function startTokenServer(): Promise<number> {
  httpServer = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    createServer: stubServerFactory,
  });
  return (httpServer.address() as AddressInfo).port;
}

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "raw", version: "0.0.0" },
  },
});

async function connectAuthedClient(headers: Record<string, string>): Promise<Client> {
  const port = await startTokenServer();
  const c = new Client({ name: "test-client", version: "0.0.0" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers },
    }),
  );
  client = c;
  return c;
}

describe("startHttpServer auth (token configured)", () => {
  it("returns 401 for a request with no credentials", async () => {
    const port = await startTokenServer();
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: INIT_BODY,
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 for a wrong token", async () => {
    const port = await startTokenServer();
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer nope",
      },
      body: INIT_BODY,
    });
    expect(res.status).toBe(401);
  });

  it("completes the handshake with a correct Authorization: Bearer token", async () => {
    const client = await connectAuthedClient({ Authorization: `Bearer ${TOKEN}` });
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["echo", "ping"]);
  });

  it("completes the handshake with a correct X-API-Key token", async () => {
    const client = await connectAuthedClient({ "X-API-Key": TOKEN });
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["echo", "ping"]);
  });
});

describe("startHttpServer non-loopback safety gate", () => {
  it("refuses to start on a non-loopback host with no token and no escape hatch", async () => {
    await expect(
      startHttpServer({
        host: "0.0.0.0",
        port: 0,
        createServer: stubServerFactory,
      }),
    ).rejects.toThrow(/Refusing to start/);
  });

  it("starts on a non-loopback host with no token when the escape hatch is set", async () => {
    httpServer = await startHttpServer({
      host: "0.0.0.0",
      port: 0,
      allowUnauthenticated: true,
      createServer: stubServerFactory,
    });
    expect((httpServer.address() as AddressInfo).port).toBeGreaterThan(0);
  });

  it("starts on a non-loopback host with a token (no escape hatch needed)", async () => {
    httpServer = await startHttpServer({
      host: "0.0.0.0",
      port: 0,
      token: TOKEN,
      createServer: stubServerFactory,
    });
    expect((httpServer.address() as AddressInfo).port).toBeGreaterThan(0);
  });
});

describe("startHttpServer idle-session expiry", () => {
  const ACCEPT = "application/json, text/event-stream";

  async function startIdleServer(
    sessionIdleMs: number,
    createServer = stubServerFactory,
  ): Promise<number> {
    httpServer = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      sessionIdleMs,
      createServer,
    });
    return (httpServer.address() as AddressInfo).port;
  }

  // Open a session the way a client that never sends DELETE would.
  async function openSession(port: number): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: ACCEPT },
      body: INIT_BODY,
    });
    await res.text();
    const sid = res.headers.get("mcp-session-id");
    expect(res.status).toBe(200);
    expect(sid).toBeTruthy();
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: ACCEPT,
        "mcp-session-id": sid!,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }).then((r) => r.text());
    return sid!;
  }

  async function listTools(port: number, sid: string): Promise<number> {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: ACCEPT,
        "mcp-session-id": sid,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    await res.text();
    return res.status;
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("closes a session that has been idle past the window", async () => {
    const port = await startIdleServer(1_000);
    const sid = await openSession(port);
    expect(await listTools(port, sid)).toBe(200);
    await sleep(2_600);
    expect(await listTools(port, sid)).toBe(404);
    const replacementId = await openSession(port);
    expect(replacementId).not.toBe(sid);
    expect(await listTools(port, replacementId)).toBe(200);
  }, 10_000);

  it("keeps a session that keeps making requests", async () => {
    const port = await startIdleServer(1_000);
    const sid = await openSession(port);
    for (let i = 0; i < 8; i++) {
      await sleep(400);
      expect(await listTools(port, sid)).toBe(200);
    }
  }, 10_000);

  it("does not expire a session while a slow tool request is in flight", async () => {
    const server = stubServerFactory();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    server.tool("slow", "Waits for the test", {}, async () => {
      entered.resolve();
      await release.promise;
      return { content: [{ type: "text" as const, text: "done" }] };
    });
    const port = await startIdleServer(1_000, () => server);
    const sid = await openSession(port);
    const response = fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: ACCEPT,
        "mcp-session-id": sid,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "slow", arguments: {} },
      }),
      signal: AbortSignal.timeout(7_000),
    });
    try {
      await entered.promise;
      await sleep(2_600);
    } finally {
      release.resolve();
    }
    const res = await response;
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"text":"done"');
    expect(await listTools(port, sid)).toBe(200);
  }, 10_000);

  it("delivers a notification over an active GET stream after the idle window", async () => {
    const server = stubServerFactory();
    const port = await startIdleServer(1_000, () => server);
    const sid = await openSession(port);
    const ctrl = new AbortController();
    try {
      const stream = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "GET",
        headers: { Accept: "text/event-stream", "mcp-session-id": sid, "mcp-protocol-version": "2024-11-05" },
        signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(7_000)]),
      });
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      await sleep(2_600);
      server.sendToolListChanged();
      let received = "";
      while (!received.includes("notifications/tools/list_changed")) {
        const { value, done } = await reader.read();
        expect(done).toBe(false);
        received += decoder.decode(value, { stream: true });
      }
      expect(await listTools(port, sid)).toBe(200);
    } finally {
      ctrl.abort();
    }
  }, 10_000);

  it("retires an explicitly deleted session without disrupting other sessions", async () => {
    const port = await startIdleServer(0);
    const sid = await openSession(port);
    const otherSid = await openSession(port);
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "DELETE",
      headers: { "mcp-session-id": sid, "mcp-protocol-version": "2024-11-05" },
    });
    expect(res.ok).toBe(true);
    await res.text();
    expect(await listTools(port, sid)).toBe(404);
    expect(await listTools(port, otherSid)).toBe(200);
  });

  it("starts no reaper and never expires sessions when sessionIdleMs is unset", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      httpServer = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        createServer: stubServerFactory,
      });
      expect(setIntervalSpy).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
    }
    const port = (httpServer.address() as AddressInfo).port;
    const sid = await openSession(port);
    await sleep(1_500);
    expect(await listTools(port, sid)).toBe(200);
  }, 10_000);

  it("starts the reaper only when a window is configured", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      await startIdleServer(60_000);
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("does not expire sessions when sessionIdleMs is 0", async () => {
    const port = await startIdleServer(0);
    const sid = await openSession(port);
    await sleep(2_600);
    expect(await listTools(port, sid)).toBe(200);
  }, 10_000);

  it("replays missed standalone GET notifications on Last-Event-ID without leaking across sessions", async () => {
    const servers: McpServer[] = [];
    const port = await startIdleServer(0, () => {
      const s = stubServerFactory();
      servers.push(s);
      return s;
    });
    const sessionA = await openSession(port);
    const sessionB = await openSession(port);
    const serverA = servers[0]!;

    const ctrl1 = new AbortController();
    let firstEventId: string | undefined;
    try {
      const stream1 = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "mcp-session-id": sessionA,
          "mcp-protocol-version": "2024-11-05",
        },
        signal: AbortSignal.any([ctrl1.signal, AbortSignal.timeout(5_000)]),
      });
      expect(stream1.status).toBe(200);
      const reader1 = stream1.body!.getReader();
      const decoder1 = new TextDecoder();
      await serverA.server.sendToolListChanged();

      let raw1 = "";
      while (!raw1.includes("notifications/tools/list_changed")) {
        const { value, done } = await reader1.read();
        expect(done).toBe(false);
        raw1 += decoder1.decode(value, { stream: true });
      }
      const idLine = raw1.split(/\r?\n/).find((l) => l.startsWith("id:"));
      firstEventId = idLine?.slice(3).trim();
      expect(firstEventId).toBeTruthy();
      await reader1.cancel().catch(() => {});
    } finally {
      ctrl1.abort();
    }

    // Wait briefly for disconnect cleanup, then emit a second notification while offline
    await sleep(100);
    await serverA.server.sendToolListChanged();

    // Reconnect sessionA with Last-Event-ID and verify the missed notification is replayed
    const ctrl2 = new AbortController();
    try {
      const stream2 = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "mcp-session-id": sessionA,
          "mcp-protocol-version": "2024-11-05",
          "last-event-id": firstEventId!,
        },
        signal: AbortSignal.any([ctrl2.signal, AbortSignal.timeout(5_000)]),
      });
      expect(stream2.status).toBe(200);
      const reader2 = stream2.body!.getReader();
      const decoder2 = new TextDecoder();
      let raw2 = "";
      while (!raw2.includes("notifications/tools/list_changed")) {
        const { value, done } = await reader2.read();
        expect(done).toBe(false);
        raw2 += decoder2.decode(value, { stream: true });
      }
      expect(raw2).toContain("notifications/tools/list_changed");
      await reader2.cancel().catch(() => {});
    } finally {
      ctrl2.abort();
    }

    // Session B must not receive Session A's events when given Session A's Last-Event-ID
    const ctrlB = new AbortController();
    try {
      const streamB = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "mcp-session-id": sessionB,
          "mcp-protocol-version": "2024-11-05",
          "last-event-id": firstEventId!,
        },
        signal: AbortSignal.any([ctrlB.signal, AbortSignal.timeout(5_000)]),
      });
      if (streamB.status === 200) {
        const readerB = streamB.body!.getReader();
        const race = await Promise.race([
          readerB.read(),
          sleep(200).then(() => "quiet" as const),
        ]);
        expect(race).toBe("quiet");
        await readerB.cancel().catch(() => {});
      } else {
        expect(streamB.status).toBe(400);
      }
    } finally {
      ctrlB.abort();
    }
  }, 10_000);
});

describe("parseSessionIdleMs", () => {
  it("disables expiry (0) when unset or blank", () => {
    expect(parseSessionIdleMs(undefined)).toBe(0);
    expect(parseSessionIdleMs("  ")).toBe(0);
  });
  it("accepts 0 (disabled) and positive values", () => {
    expect(parseSessionIdleMs("0")).toBe(0);
    expect(parseSessionIdleMs("600000")).toBe(600_000);
    expect(parseSessionIdleMs("1800000")).toBe(1_800_000);
  });
  it("keeps expiry disabled on an invalid value", () => {
    expect(parseSessionIdleMs("abc")).toBe(0);
    expect(parseSessionIdleMs("-5")).toBe(0);
  });
});
