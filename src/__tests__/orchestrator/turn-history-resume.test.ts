// The transcript store, and the two other backends that keep a conversation only
// in memory (Ollama / OpenAI-compatible, and the xAI API). The ChatGPT backend's
// own cases — the reported failure — are in chatgpt-resume-history.test.ts.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OllamaBackend, type McpToolClient } from "../../orchestrator/ollama-backend.js";
import { GrokDirectBackend, GROK_XAI_RESPONSES_URL } from "../../orchestrator/grok-backend.js";
import { MEDIA_NOT_KEPT_NOTE, TurnHistoryStore } from "../../orchestrator/turn-history-store.js";
import type { AgentBackend, AgentEvent, NeutralTurn } from "../../orchestrator/agent-backend.js";

const ID = "chatgpt-11111111-2222-4333-8444-555555555555";
let dir = "";

type Msg = { role: string; content: string; tool_calls?: unknown[]; tool_call_id?: string; images?: string[] };

let ollamaRequests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
let ollamaScript: Array<Array<Record<string, unknown>>> = [];
let grokRequests: Array<{ input: Array<{ type: string; role?: string; content?: Array<{ text?: string }> }> }> = [];

function stream(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(enc.encode(line));
      controller.close();
    },
  });
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  if (url.endsWith("/api/version")) return new Response(JSON.stringify({ version: "0.31.1" }), { status: 200 });
  if (url.endsWith("/api/tags")) {
    return new Response(JSON.stringify({ models: [{ name: "gemma4:e4b" }] }), { status: 200 });
  }
  if (url.endsWith("/api/chat")) {
    ollamaRequests.push(JSON.parse(String(init?.body)));
    const chunks = ollamaScript.shift() ?? [{ message: { content: "ok" }, done: true }];
    return new Response(stream(chunks.map((c) => `${JSON.stringify(c)}\n`)), { status: 200 });
  }
  if (url === GROK_XAI_RESPONSES_URL) {
    grokRequests.push(JSON.parse(String(init?.body)));
    return new Response(
      stream([`event: response.output_text.delta\ndata: ${JSON.stringify({ delta: "ok" })}\n\n`]),
      { status: 200 },
    );
  }
  return new Response("not found", { status: 404 });
});

function toolClient(): McpToolClient {
  return {
    listTools: async () => ({
      tools: [{ name: "list_tools", description: "Catalog.", inputSchema: { type: "object", properties: {} } }],
    }),
    callTool: (async () => ({ content: [{ type: "text", text: "TOOL-OUT" }] })) as unknown as McpToolClient["callTool"],
    close: async () => {},
  };
}

async function* turnsOf(...turns: NeutralTurn[]): AsyncGenerator<NeutralTurn> {
  for (const t of turns) yield t;
}

async function run(backend: AgentBackend, resume: string | undefined, ...turns: NeutralTurn[]): Promise<string> {
  const events: AgentEvent[] = [];
  for await (const ev of backend.run({ channel: turnsOf(...turns), ...(resume ? { resume } : {}) })) events.push(ev);
  return (events.find((e) => e.type === "session") as { sessionId: string }).sessionId;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cmcp-turn-history-"));
  ollamaRequests = [];
  ollamaScript = [];
  grokRequests = [];
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("TurnHistoryStore", () => {
  it("round-trips messages and the extra payload", () => {
    const store = TurnHistoryStore.open({ dir })!;
    const messages: Msg[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];

    expect(store.save(ID, messages, { archiveSeq: 3 })).toBe(true);

    expect(store.load<Msg, { archiveSeq: number }>(ID)).toEqual({ messages, extra: { archiveSeq: 3 } });
  });

  it("returns null — not an empty conversation — when nothing was saved", () => {
    expect(TurnHistoryStore.open({ dir })!.load(ID)).toBeNull();
  });

  it("distinguishes a saved EMPTY conversation from a missing one", () => {
    const store = TurnHistoryStore.open({ dir })!;
    store.save(ID, []);
    expect(store.load(ID)).toEqual({ messages: [] });
  });

  it("drops inline media, annotates the message, and leaves the caller's message untouched", () => {
    const store = TurnHistoryStore.open({ dir })!;
    const live: Msg = { role: "user", content: "see this", images: ["QUJDREVGRw=="] };

    store.save(ID, [live]);

    expect(live.images).toEqual(["QUJDREVGRw=="]);
    expect(live.content).toBe("see this");
    expect(readFileSync(join(dir, `${ID}.json`), "utf8")).not.toContain("QUJDREVGRw==");
    expect(store.load<Msg>(ID)!.messages).toEqual([{ role: "user", content: `see this${MEDIA_NOT_KEPT_NOTE}` }]);
  });

  it("never saves a final tool round that is missing a result", () => {
    const store = TurnHistoryStore.open({ dir })!;
    const complete: Msg[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "a" }] },
      { role: "tool", content: "A", tool_call_id: "a" },
    ];
    const dangling: Msg[] = [
      ...complete,
      { role: "assistant", content: "", tool_calls: [{ id: "b" }, { id: "c" }] },
      { role: "tool", content: "B", tool_call_id: "b" }, // "c" was never answered
    ];

    store.save(ID, dangling);

    expect(store.load<Msg>(ID)!.messages).toEqual(complete);
  });

  it("keeps a final tool round whose results are all in", () => {
    const store = TurnHistoryStore.open({ dir })!;
    const messages: Msg[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "a" }, { id: "b" }] },
      { role: "tool", content: "A", tool_call_id: "a" },
      { role: "tool", content: "B", tool_call_id: "b" },
    ];
    store.save(ID, messages);
    expect(store.load<Msg>(ID)!.messages).toEqual(messages);
  });

  it.each(["../escape", "chatgpt-../../etc/passwd", "CHATGPT-11111111-2222-4333-8444-555555555555", "", "a/b"])(
    "refuses the session id %j for both save and load",
    (bad) => {
      const store = TurnHistoryStore.open({ dir })!;
      expect(store.save(bad, [{ role: "user", content: "x" }])).toBe(false);
      expect(store.load(bad)).toBeNull();
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it("ignores a transcript whose recorded id is not the one asked for", () => {
    const store = TurnHistoryStore.open({ dir })!;
    const other = "chatgpt-99999999-2222-4333-8444-555555555555";
    writeFileSync(join(dir, `${ID}.json`), JSON.stringify({ v: 1, sessionId: other, savedAt: 1, messages: [] }));
    expect(store.load(ID)).toBeNull();
  });

  it("a failed save leaves the previous transcript readable and no temp file behind", () => {
    const store = TurnHistoryStore.open({ dir })!;
    store.save(ID, [{ role: "user", content: "kept" }]);
    const circular: Msg & { self?: unknown } = { role: "user", content: "x" };
    circular.self = circular; // JSON.stringify throws

    expect(store.save(ID, [circular])).toBe(false);

    expect(store.load<Msg>(ID)!.messages).toEqual([{ role: "user", content: "kept" }]);
    expect(readdirSync(dir)).toEqual([`${ID}.json`]);
  });

  it("writes transcripts readable by the owner only", () => {
    if (process.platform === "win32") return;
    TurnHistoryStore.open({ dir })!.save(ID, [{ role: "user", content: "x" }]);
    expect(statSync(join(dir, `${ID}.json`)).mode & 0o777).toBe(0o600);
  });

  it("removes transcripts past the resume horizon when the folder is first opened, and nothing else", () => {
    const sweepDir = mkdtempSync(join(tmpdir(), "cmcp-turn-history-sweep-"));
    try {
      const old = join(sweepDir, `${ID}.json`);
      const recent = join(sweepDir, "chatgpt-22222222-2222-4333-8444-555555555555.json");
      const foreign = join(sweepDir, "notes.json");
      for (const f of [old, recent, foreign]) writeFileSync(f, "{}");
      const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      utimesSync(old, longAgo, longAgo);
      utimesSync(foreign, longAgo, longAgo);

      TurnHistoryStore.open({ dir: sweepDir });

      expect(existsSync(old)).toBe(false);
      expect(existsSync(recent)).toBe(true);
      expect(existsSync(foreign)).toBe(true); // not ours: never touched
    } finally {
      rmSync(sweepDir, { recursive: true, force: true });
    }
  });

  it("is off under a test runner that passed no folder, so no test can write into the real home", () => {
    expect(TurnHistoryStore.open()).toBeNull();
  });
});

describe("Ollama backend — a resumed session keeps its conversation across a new backend instance", () => {
  function backend(): OllamaBackend {
    return new OllamaBackend({
      model: "gemma4:e4b",
      historyDir: dir,
      connectToolClients: async () => ({ comfyui: toolClient() }),
    });
  }
  const said = (req: { messages: Array<{ role: string; content: string }> }, role: string): string[] =>
    req.messages.filter((m) => m.role === role).map((m) => m.content);

  it("sends the earlier turns, tool results included, with exactly one system prompt", async () => {
    ollamaScript = [
      [{ message: { content: "", tool_calls: [{ function: { name: "list_tools", arguments: {} } }] }, done: true }],
      [{ message: { content: "One tool." }, done: true }],
      [{ message: { content: "Yes." }, done: true }],
    ];
    const id = await run(backend(), undefined, { text: "what tools are there?" });
    expect(id).toMatch(/^ollama-/);

    await run(backend(), id, { text: "are you sure?" });

    const last = ollamaRequests.at(-1)!;
    expect(said(last, "system")).toHaveLength(1);
    expect(said(last, "user")).toEqual(["what tools are there?", "are you sure?"]);
    expect(said(last, "assistant")).toContain("One tool.");
    expect(said(last, "tool").join("\n")).toContain("TOOL-OUT");
  });

  it("tells the model its history is gone when the resume finds no transcript", async () => {
    await run(backend(), "ollama-11111111-2222-4333-8444-555555555555", { text: "continue" });

    const users = said(ollamaRequests.at(-1)!, "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatch(/could not be restored[\s\S]*continue$/);
  });
});

describe("xAI API backend — a resumed session keeps its conversation across a new backend instance", () => {
  function backend(): GrokDirectBackend {
    return new GrokDirectBackend({
      historyDir: dir,
      connectToolClients: async () => ({ comfyui: toolClient() }),
      initialCredentials: { accessToken: "token" } as never,
    });
  }
  const userTexts = (req: (typeof grokRequests)[number]): string[] =>
    req.input
      .filter((i) => i.type === "message" && i.role === "user")
      .flatMap((i) => i.content ?? [])
      .map((p) => String(p.text ?? ""));

  it("sends the earlier turns to the model after the backend is replaced", async () => {
    const id = await run(backend(), undefined, { text: "remember the interval is 60" });
    expect(id).toMatch(/^grok-/);

    await run(backend(), id, { text: "continue" });

    expect(userTexts(grokRequests.at(-1)!)).toEqual(["remember the interval is 60", "continue"]);
  });

  it("tells the model its history is gone when the resume finds no transcript", async () => {
    await run(backend(), "grok-11111111-2222-4333-8444-555555555555", { text: "continue" });

    const texts = userTexts(grokRequests.at(-1)!);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/could not be restored[\s\S]*continue$/);
  });
});
