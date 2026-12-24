// A provider's program that ends takes its connection with it. The chat has to start a new
// one, continue the same conversation, and answer the next message.

import { afterEach, describe, expect, it, vi } from "vitest";

const program = vi.hoisted(() => ({ starts: 0, asked: [] as string[] }));

vi.mock("../../utils/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

// Answers both protocols: Codex's app-server and ACP (Gemini, Grok, Qwen). "die" ends it.
const SCRIPT = `
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
const text = (p) => JSON.stringify(p.input ?? p.prompt);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  if (method === "thread/start" || method === "thread/resume") return send({ id, result: { thread: { id: params.threadId ?? "s1" } } });
  if (method === "session/new") return send({ id, result: { sessionId: "s1" } });
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === "account/read") return send({ id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: false } });
  if (method !== "turn/start" && method !== "session/prompt") return send({ id, result: { data: [] } });
  if (/die/.test(text(params))) return process.exit(1);
  if (method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "answer" } } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  const at = { threadId: params.threadId, turnId: "t1" };
  send({ id, result: { turn: { id: "t1" } } });
  send({ method: "item/completed", params: { ...at, item: { type: "agentMessage", id: "m", text: "answer" } } });
  send({ method: "turn/completed", params: { ...at, turn: { id: "t1", status: "completed" } } });
}).on("close", () => process.exit(0));
`;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      program.starts++;
      const child = actual.spawn(process.execPath, ["-e", SCRIPT], { env: { PATH: opts.env?.PATH }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((chunk: string) => {
        program.asked.push(String(chunk));
        return write(chunk);
      }) as typeof child.stdin.write;
      return child;
    },
  };
});

import type { AgentBackend } from "../../orchestrator/agent-backend.js";
import { CodexBackend } from "../../orchestrator/codex-backend.js";
import { GeminiBackend } from "../../orchestrator/gemini-backend.js";
import { GrokBackend } from "../../orchestrator/grok-backend.js";
import { QwenBackend } from "../../orchestrator/qwen-backend.js";
import { PanelAgent } from "../../orchestrator/panel-agent.js";

const until = (ok: () => boolean) => vi.waitFor(() => expect(ok()).toBe(true), { timeout: 8000, interval: 10 });

describe("a provider's program that ends", () => {
  let agent: PanelAgent | undefined;
  afterEach(async () => {
    await agent?.stop();
    vi.unstubAllEnvs();
  });

  it.each<[string, () => AgentBackend]>([
    ["Codex", () => new CodexBackend({ cwd: process.cwd() })],
    ["Gemini", () => new GeminiBackend({ cwd: process.cwd() })],
    ["Grok", () => new GrokBackend({ cwd: process.cwd() })],
    ["Qwen", () => new QwenBackend({ cwd: process.cwd() })],
  ])("%s: the next message starts it again and is answered in the same conversation", async (_name, make) => {
    vi.stubEnv("XAI_API_KEY", "test");
    program.starts = 0;
    program.asked = [];
    const says: string[] = [];
    let done = 0;
    agent = new PanelAgent(
      "tab",
      { mcpServers: {}, systemAppend: "", model: "m", onSay: (_t: string, s: string) => says.push(s), onTurn: (_t: string, s: string) => s === "done" && done++ } as never,
      make(),
    );
    void agent.start();
    agent.send("please die", { mid: "m1", fromUser: true });
    await until(() => done > 0);
    expect(says.join("\n")).toMatch(/turn failed/);
    agent.send("hello", { mid: "m2", fromUser: true });
    await until(() => says.includes("answer"));
    expect(program.starts).toBe(2);
    expect(program.asked.some((m) => /"(thread\/resume|session\/load)"/.test(m) && m.includes('"s1"'))).toBe(true);
    expect(program.asked.filter((m) => m.includes("please die"))).toHaveLength(1);
  }, 20_000);
});
