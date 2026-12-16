// A `resume` must restore the CONVERSATION, not only its id.
//
// The ChatGPT backend is stateless on the provider side: the whole conversation
// is the in-memory `turnHistory` this adapter resends on every request. A new
// backend instance (an orchestrator restart, a self-update, a Blind-mode toggle,
// a crash) used to "resume" the session id with an EMPTY history, while the
// panel told the model "the session resumed with full context". The agent then
// asked the user what they had been working on.
//
// These tests drive two instances against one transcript directory: what the
// first one said must reach the model through the second.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatGptOAuthBackend } from "../../orchestrator/chatgpt-oauth-backend.js";
import type { AgentEvent, NeutralTurn } from "../../orchestrator/agent-backend.js";
import type { McpToolClient } from "../../orchestrator/ollama-backend.js";

vi.mock("../../services/code-provider-auth.js", () => ({
  resolveOpenAICodexOAuth: async () => ({ accessToken: "token", accountId: "account" }),
}));

type CodexInputItem = {
  type: string;
  role?: string;
  call_id?: string;
  name?: string;
  output?: string;
  content?: Array<{ type?: string; text?: string; image_url?: string }>;
};
type CodexRequest = { input: CodexInputItem[] };

let codexRequests: CodexRequest[] = [];
/** One scripted model reply per request, in order; default is plain "ok". */
let replies: Array<{ text?: string; toolCall?: { id: string; name: string; args: string }; fail?: boolean }> = [];
let dir = "";

function sse(reply: { text?: string; toolCall?: { id: string; name: string; args: string } }): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (reply.toolCall) {
        controller.enqueue(
          encoder.encode(
            `event: response.output_item.done\ndata: ${JSON.stringify({
              item: {
                type: "function_call",
                call_id: reply.toolCall.id,
                name: reply.toolCall.name,
                arguments: reply.toolCall.args,
              },
            })}\n\n`,
          ),
        );
      } else {
        controller.enqueue(
          encoder.encode(
            `event: response.output_text.delta\ndata: ${JSON.stringify({ delta: reply.text ?? "ok" })}\n\n`,
          ),
        );
      }
      controller.close();
    },
  });
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  if (url.includes("/view?")) {
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }
  if (url.includes("/backend-api/codex/responses")) {
    codexRequests.push(JSON.parse(String(init?.body)) as CodexRequest);
    const reply = replies.shift() ?? {};
    if (reply.fail) return new Response(JSON.stringify({ error: { message: "upstream died" } }), { status: 500 });
    return new Response(sse(reply), { status: 200 });
  }
  return new Response("not found", { status: 404 });
});

function fakeMcpClient(): McpToolClient {
  return {
    listTools: async () => ({
      tools: [{ name: "list_tools", description: "Catalog.", inputSchema: { type: "object", properties: {} } }],
    }),
    callTool: (async () => ({
      content: [{ type: "text", text: "TOOL-RESULT-7781" }],
    })) as unknown as McpToolClient["callTool"],
    close: async () => {},
  };
}

function backend(historyDir: string | undefined = dir): ChatGptOAuthBackend {
  return new ChatGptOAuthBackend({
    model: "gpt-5.6-luna",
    comfyuiUrl: "http://127.0.0.1:8188",
    connectToolClients: async () => ({ comfyui: fakeMcpClient() }),
    ...(historyDir ? { historyDir } : {}),
  });
}

async function* turnsOf(...turns: NeutralTurn[]): AsyncGenerator<NeutralTurn> {
  for (const turn of turns) yield turn;
}

async function run(
  instance: ChatGptOAuthBackend,
  opts: { resume?: string },
  ...turns: NeutralTurn[]
): Promise<{ events: AgentEvent[]; sessionId: string }> {
  const events: AgentEvent[] = [];
  for await (const event of instance.run({ channel: turnsOf(...turns), ...opts })) events.push(event);
  const session = events.find((e) => e.type === "session") as { sessionId: string } | undefined;
  return { events, sessionId: session?.sessionId ?? "" };
}

function userTexts(request: CodexRequest): string[] {
  return request.input
    .filter((item) => item.type === "message" && item.role === "user")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "input_text")
    .map((part) => String(part.text ?? ""));
}

function assistantTexts(request: CodexRequest): string[] {
  return request.input
    .filter((item) => item.type === "message" && item.role === "assistant")
    .flatMap((item) => item.content ?? [])
    .map((part) => String(part.text ?? ""));
}

function lastRequest(): CodexRequest {
  return codexRequests[codexRequests.length - 1];
}

beforeEach(() => {
  codexRequests = [];
  replies = [];
  dir = mkdtempSync(join(tmpdir(), "cmcp-turn-history-"));
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("ChatGPT backend — a resumed session keeps its conversation across a new backend instance", () => {
  it("sends the earlier user and assistant turns to the model after the backend is replaced", async () => {
    replies = [{ text: "Noted: the guide interval is every 60 frames." }, { text: "Continuing." }];
    const first = await run(backend(), {}, { text: "We are building v06 with timed guides every 60 frames." });
    expect(first.sessionId).toMatch(/^chatgpt-/);

    // A different instance: nothing in memory carries over.
    await run(backend(), { resume: first.sessionId }, { text: "continue" });

    expect(userTexts(lastRequest())).toEqual([
      "We are building v06 with timed guides every 60 frames.",
      "continue",
    ]);
    expect(assistantTexts(lastRequest())).toEqual(["Noted: the guide interval is every 60 frames."]);
  });

  it("restores tool calls and their results, paired, so the provider accepts the replayed history", async () => {
    replies = [
      { toolCall: { id: "call_A1", name: "list_tools", args: "{}" } },
      { text: "The catalog has one tool." },
      { text: "Yes." },
    ];
    const first = await run(backend(), {}, { text: "what tools are there?" });

    await run(backend(), { resume: first.sessionId }, { text: "are you sure?" });

    const input = lastRequest().input;
    const call = input.findIndex((i) => i.type === "function_call" && i.call_id === "call_A1");
    const output = input.findIndex((i) => i.type === "function_call_output" && i.call_id === "call_A1");
    expect(call).toBeGreaterThanOrEqual(0);
    expect(output).toBeGreaterThan(call);
    expect(input[output].output).toContain("TOOL-RESULT-7781");
  });

  it("keeps a turn that was cut off mid-task: the tool rounds finished before the cut are on disk", async () => {
    // Two tool rounds complete, then the third request dies — the turn ends with
    // no final answer, which is what a transcript looks like after the process is
    // killed mid-turn.
    replies = [
      { toolCall: { id: "call_1", name: "list_tools", args: "{}" } },
      { toolCall: { id: "call_2", name: "list_tools", args: "{}" } },
      { fail: true },
    ];
    const first = await run(backend(), {}, { text: "wire the three guides" });
    expect(first.events.some((e) => e.type === "result" && !e.ok)).toBe(true);

    replies = [{ text: "Picking up." }];
    await run(backend(), { resume: first.sessionId }, { text: "continue" });

    const input = lastRequest().input;
    expect(userTexts(lastRequest())).toEqual(["wire the three guides", "continue"]);
    expect(input.filter((i) => i.type === "function_call").map((i) => i.call_id)).toEqual(["call_1", "call_2"]);
    expect(input.filter((i) => i.type === "function_call_output").map((i) => i.call_id)).toEqual([
      "call_1",
      "call_2",
    ]);
  });

  it("does not double the history when the SAME instance is resumed with its own session id", async () => {
    replies = [{ text: "one" }, { text: "two" }];
    const instance = backend();
    const first = await run(instance, {}, { text: "first" });

    await run(instance, { resume: first.sessionId }, { text: "second" });

    expect(userTexts(lastRequest())).toEqual(["first", "second"]);
  });

  it("starts empty for a NEW session on a new instance — nothing is restored without a resume", async () => {
    await run(backend(), {}, { text: "old conversation" });

    await run(backend(), {}, { text: "brand new" });

    expect(userTexts(lastRequest())).toEqual(["brand new"]);
  });

  it("never writes image bytes to disk, and tells the model the restored image is gone", async () => {
    replies = [{ text: "I see the frame." }, { text: "ok" }];
    const first = await run(backend(), {}, {
      text: "look at this frame",
      images: [{ filename: "frame.png", type: "input" }],
    });
    // The live request did carry the image.
    expect(JSON.stringify(codexRequests[0])).toContain("input_image");

    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const onDisk = readFileSync(join(dir, files[0]), "utf8");
    expect(onDisk).not.toContain(Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"));
    expect(onDisk).not.toContain('"images"');

    await run(backend(), { resume: first.sessionId }, { text: "what did it show?" });

    expect(JSON.stringify(lastRequest())).not.toContain("input_image");
    expect(userTexts(lastRequest())[0]).toMatch(/look at this frame[\s\S]*not kept across the restart/);
  });
});

describe("ChatGPT backend — a resume that cannot be honoured says so instead of pretending", () => {
  it("tells the model it has no memory of the earlier conversation when no transcript exists", async () => {
    replies = [{ text: "ok" }];

    const { sessionId } = await run(
      backend(),
      { resume: "chatgpt-11111111-2222-4333-8444-555555555555" },
      { text: "continue exactly what you were doing" },
    );

    // The id is still honoured, so the panel's stored session id stays valid.
    expect(sessionId).toBe("chatgpt-11111111-2222-4333-8444-555555555555");
    const texts = userTexts(lastRequest());
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("continue exactly what you were doing");
    expect(texts[0]).toMatch(/could not be restored/);
    expect(texts[0]).toMatch(/no memory of the earlier conversation/i);
  });

  it("says it once: the second turn of that session carries no notice", async () => {
    replies = [{ text: "ok" }, { text: "ok" }];

    await run(
      backend(),
      { resume: "chatgpt-11111111-2222-4333-8444-555555555555" },
      { text: "first" },
      { text: "second" },
    );

    const texts = userTexts(lastRequest());
    expect(texts[1]).toBe("second");
  });

  it("adds no notice to a restored conversation, nor to a brand-new one", async () => {
    replies = [{ text: "a" }, { text: "b" }];
    const first = await run(backend(), {}, { text: "plain new session" });
    expect(userTexts(codexRequests[0])).toEqual(["plain new session"]);

    await run(backend(), { resume: first.sessionId }, { text: "resumed fine" });
    expect(userTexts(lastRequest())).toEqual(["plain new session", "resumed fine"]);
  });

  it("survives a corrupt transcript file: no crash, and the model is told the history is gone", async () => {
    const id = "chatgpt-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    writeFileSync(join(dir, `${id}.json`), "{ this is not json");
    replies = [{ text: "ok" }];

    const { events } = await run(backend(), { resume: id }, { text: "continue" });

    expect(events.some((e) => e.type === "result" && e.ok)).toBe(true);
    expect(userTexts(lastRequest())[0]).toMatch(/could not be restored/);
  });

  it("refuses a session id that is not one of ours: nothing is read or written outside the transcript folder", async () => {
    const outside = mkdtempSync(join(tmpdir(), "cmcp-outside-"));
    try {
      const evil = `../${outside.split("/").pop()}/pwned`;
      replies = [{ text: "ok" }];

      await run(backend(), { resume: evil }, { text: "hello" });

      expect(readdirSync(outside)).toEqual([]);
      expect(existsSync(join(dir, "..", `${outside.split("/").pop()}`, "pwned.json"))).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
