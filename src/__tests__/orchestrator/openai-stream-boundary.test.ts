import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../../orchestrator/agent-backend.js";
import { OllamaBackend } from "../../orchestrator/ollama-backend.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function readTurn(sse: string) {
  const bytes = new TextEncoder().encode(sse);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/models")) return Response.json({ data: [{ id: "chat" }] });
    expect(String(input)).toBe("https://gateway.example/v1/chat/completions");
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        // Deliberately split even multi-byte code points across reads.
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const backend = new OllamaBackend({
    api: "openai", host: "https://gateway.example/v1", model: "chat",
    connectToolClients: async () => ({}),
  });
  const events: AgentEvent[] = [];
  async function* channel() { yield { text: "test" }; }
  try {
    for await (const event of backend.run({ channel: channel() })) events.push(event);
  } finally {
    await backend.close();
  }
  return events;
}

const first = 'data: {"choices":[{"delta":{"content":"first"}}]}\r\n\r\n';

describe("OpenAI-compatible streams", () => {
  it.each(["", "\n", "\r\n\r\ndata: [DONE]"])("keeps the last text delta exactly once before %j", async (end) => {
    const events = await readTurn(first + 'data: {"choices":[{"delta":{"content":" 星"}}]}' + end);
    expect(events).toContainEqual(expect.objectContaining({ type: "assistant", text: "first 星" }));
    expect(events.filter((e) => e.type === "stream_end")).toHaveLength(1);
  });

  it("accounts for a final usage record without a line break", async () => {
    const events = await readTurn(first + 'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":7}}');
    expect(events).toContainEqual(expect.objectContaining({
      type: "result", ok: true, usage: { input_tokens: 12, output_tokens: 7 },
    }));
  });

  it("does not report partial text as a successful turn after a terminal error", async () => {
    const events = await readTurn(first + 'data: {"error":{"message":"request failed"}}');
    expect(events).toContainEqual(expect.objectContaining({ type: "result", ok: false }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: "result", ok: true }));
  });
});
