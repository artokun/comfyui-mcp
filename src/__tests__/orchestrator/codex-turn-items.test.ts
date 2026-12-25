// Codex reports the user's own message as an item at the start of every turn. Taken for a tool
// call, it made each turn look answered, so a message Codex never worked on was not sent again.
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../../orchestrator/agent-backend.js";
import { CodexBackend, toolNameOf } from "../../orchestrator/codex-backend.js";
import { PanelAgent } from "../../orchestrator/panel-agent.js";

vi.mock("../../utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const item = (method: string, type: string) => ({
  method,
  params: { threadId: "thread-1", turnId: "turn-1", item: { type, id: `${type}-1`, name: "x" } },
});

function codex() {
  const client = {
    notificationHandler: null as ((message: unknown) => void) | null,
    exitError: null,
    exitPromise: new Promise(() => {}),
    request: vi.fn(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread-1" }, model: "m" };
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      return {};
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const backend = new CodexBackend({ model: "m" });
  Object.assign(backend, { client });
  const running = () => (backend as unknown as { turnId?: string }).turnId === "turn-1";
  return { backend, running, notify: (message: unknown) => client.notificationHandler?.(message) };
}

// The item types of `codex app-server generate-ts`, Codex 0.179.0.
describe("which Codex items are actions", () => {
  it.each(["userMessage", "hookPrompt", "agentMessage", "functionCallOutput", "plan", "reasoning", "enteredReviewMode", "exitedReviewMode", "contextCompaction"])(
    "%s is not one",
    (type) => expect(toolNameOf({ type, id: "1", name: "x" })).toBeNull(),
  );
  it.each(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "subAgentActivity", "webSearch", "imageView", "sleep", "imageGeneration"])(
    "%s is one",
    (type) => expect(toolNameOf({ type, id: "1" })).toBe(type),
  );
});

describe("a Codex turn that has only echoed the user's message", () => {
  it("reports no tool call before the first real one", async () => {
    const { backend, running, notify } = codex();
    const channel = async function* () {
      yield { text: "go" };
      await new Promise(() => {});
    };
    const seen: AgentEvent[] = [];
    void (async () => {
      for await (const ev of backend.run({ channel: channel() })) seen.push(ev);
    })();
    await vi.waitFor(() => expect(running()).toBe(true));
    notify(item("item/started", "userMessage"));
    notify(item("item/completed", "userMessage"));
    notify(item("item/started", "commandExecution"));
    await vi.waitFor(() => expect(seen.some((ev) => ev.type === "tool_call")).toBe(true));
    expect(seen.filter((ev) => ev.type === "tool_call")).toHaveLength(1);
  });

  it("still counts as unanswered", async () => {
    const { backend, running, notify } = codex();
    const agent = new PanelAgent("tab", { mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {} } as never, backend);
    const answered = () => (agent as unknown as { turnAnswered: boolean }).turnAnswered;
    void agent.start();
    agent.send("go", { mid: "m1" });
    await vi.waitFor(() => expect(running()).toBe(true));
    notify(item("item/started", "userMessage"));
    notify(item("item/completed", "userMessage"));
    await new Promise((r) => setTimeout(r, 30));
    expect(answered()).toBe(false);
    notify(item("item/started", "commandExecution"));
    await vi.waitFor(() => expect(answered()).toBe(true));
    void agent.stop();
  });
});
