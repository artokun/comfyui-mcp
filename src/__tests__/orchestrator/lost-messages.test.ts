// A message the user sent is either answered or visibly returned. Two moments broke that: the
// pause between two starts of a failing agent, and a provider switch before the message was read.
import { beforeAll, describe, expect, it } from "vitest";
import type { AgentBackend, AgentEvent, BackendStartOptions, ModelChoice } from "../../orchestrator/agent-backend.js";
import { CLAUDE_CAPABILITIES } from "../../orchestrator/agent-backend.js";

let PanelAgent: typeof import("../../orchestrator/panel-agent.js").PanelAgent;
let PanelAgentManager: typeof import("../../orchestrator/panel-agent.js").PanelAgentManager;

beforeAll(async () => {
  ({ PanelAgent, PanelAgentManager } = await import("../../orchestrator/panel-agent.js"));
});

type Script = (channel: AsyncIterator<{ text: string }>, opts: BackendStartOptions) => AsyncGenerator<AgentEvent>;

/** Each start plays the next script; the last one repeats. */
class ScriptedBackend implements AgentBackend {
  readonly id = "claude" as const;
  readonly capabilities = CLAUDE_CAPABILITIES;
  starts = 0;
  constructor(private scripts: Script[], readonly prepare?: () => Promise<void>) {}
  async *run(opts: BackendStartOptions): AsyncGenerator<AgentEvent> {
    const script = this.scripts[Math.min(this.starts++, this.scripts.length - 1)];
    yield* script(opts.channel[Symbol.asyncIterator]() as AsyncIterator<{ text: string }>, opts);
  }
  async interrupt(): Promise<void> {}
  async listModels(): Promise<ModelChoice[]> {
    return [];
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(ok: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(5);
  }
}

/** Reads the channel, as the real program does while idle, and dies without a turn. */
const diesIdle = (after: Promise<void>): Script =>
  async function* (channel) {
    void channel.next().catch(() => {});
    await after;
    throw new Error("Claude Code process exited with code 1");
  };

const answers = (turns: string[]): Script =>
  async function* (channel) {
    for (;;) {
      const next = await channel.next();
      if (next.done) return;
      turns.push(next.value.text);
      yield { type: "result", ok: true, subtype: "success" };
    }
  };

function makeAgent(backend: AgentBackend) {
  const seen: string[] = [];
  const agent = new PanelAgent(
    "tab",
    { mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {}, onSeen: (_t: string, mid: string) => seen.push(mid) } as never,
    backend,
  );
  return { agent, seen };
}

describe("a message sent while a failed agent starts again", () => {
  it("reaches the next start when it arrives in the pause between two starts", async () => {
    let die!: () => void;
    const turns: string[] = [];
    const backend = new ScriptedBackend([diesIdle(new Promise((r) => (die = r))), answers(turns)]);
    const { agent, seen } = makeAgent(backend);
    void agent.start();
    await waitFor(() => backend.starts === 1);
    die();
    await wait(60); // the next start comes after 250 ms
    expect(backend.starts).toBe(1);
    agent.send("in the pause", { mid: "m1" });
    await wait(30);
    expect(seen).toEqual([]); // nobody has read it yet
    await waitFor(() => turns.length > 0);
    expect(turns).toEqual(["in the pause"]);
    expect(seen).toEqual(["m1"]);
    await agent.stop();
  });

  it("goes to the running start, not to a channel left over from an earlier one", async () => {
    let die!: () => void;
    const turns: string[] = [];
    const backend = new ScriptedBackend([diesIdle(new Promise((r) => (die = r))), answers(turns)]);
    const { agent } = makeAgent(backend);
    void agent.start();
    await waitFor(() => backend.starts === 1);
    die();
    await waitFor(() => backend.starts === 2);
    agent.send("one", { mid: "m1" });
    await waitFor(() => turns.length === 1);
    agent.send("two", { mid: "m2" });
    await waitFor(() => turns.length === 2);
    expect(turns).toEqual(["one", "two"]);
    await agent.stop();
  });

  it("is sent again when the session ends without an error before it reacted to it", async () => {
    const turns: string[] = [];
    const backend = new ScriptedBackend([
      async function* (channel) {
        await channel.next(); // takes the message, then the program is gone
      },
      answers(turns),
    ]);
    const { agent } = makeAgent(backend);
    void agent.start();
    agent.send("taken but not read", { mid: "m1" });
    await waitFor(() => turns.length > 0);
    expect(turns).toEqual(["taken but not read"]);
    await agent.stop();
  });

  it("is not sent again when the session had begun to work on it", async () => {
    const turns: string[] = [];
    const backend = new ScriptedBackend([
      async function* (channel) {
        await channel.next();
        yield { type: "say", text: "half an answer", id: "a1", turn: 1 } as AgentEvent;
      },
      answers(turns),
    ]);
    const { agent } = makeAgent(backend);
    void agent.start();
    agent.send("half answered", { mid: "m1" });
    await waitFor(() => backend.starts === 2);
    await wait(30);
    expect(turns).toEqual([]);
    await agent.stop();
  });

  it("is kept for the next agent when this one gives up", async () => {
    const turns: string[] = [];
    let healthy = false;
    const manager = new PanelAgentManager({
      mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {}, onStartFailure: () => {},
      makeBackend: () => new ScriptedBackend([healthy ? answers(turns) : diesIdle(wait(1))]),
    } as never);
    manager.send("tab", "first", { mid: "m1", said: "first" });
    await waitFor(() => manager.hasHeldMail(), 5000);
    healthy = true;
    manager.send("tab", "second", { mid: "m2", said: "second" });
    await waitFor(() => turns.length > 0);
    expect(turns.join("\n")).toMatch(/first[\s\S]*second/);
    await manager.stopAll();
  });
});

describe("takeUnread: messages nobody has read when the provider changes", () => {
  const make = (backend: AgentBackend, extra: Record<string, unknown> = {}) =>
    new PanelAgentManager({
      mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {}, onStartFailure: () => {},
      makeBackend: () => backend, ...extra,
    } as never);

  it("returns what waits behind an update, in order and in the user's own words", async () => {
    const manager = make(new ScriptedBackend([answers([])]), { waitForFiles: () => new Promise(() => {}) });
    manager.send("tab", "[note]\n\none", { mid: "m1", said: "one" });
    manager.send("tab", "[note]\n\ntwo", { mid: "m2", said: "two" });
    manager.send("tab", "continue after the restart"); // written by the panel, not by the user
    expect(manager.takeUnread("tab")).toEqual([{ said: "one", mid: "m1" }, { said: "two", mid: "m2" }]);
    expect(manager.takeUnread("tab")).toEqual([]);
    manager.retire("tab");
    expect(manager.hasHeldMail()).toBe(false);
  });

  it("returns a message the program took without any reaction, and those behind it", async () => {
    let took = false;
    const manager = make(new ScriptedBackend([
      async function* (channel) {
        await channel.next();
        took = true;
        await new Promise(() => {});
      },
    ]));
    manager.send("tab", "one", { mid: "m1", said: "one" });
    await waitFor(() => took);
    manager.send("tab", "two", { mid: "m2", said: "two" });
    expect(manager.takeUnread("tab").map((m) => m.said)).toEqual(["one", "two"]);
    manager.retire("tab");
  });

  it("does not return a message whose answer had begun", async () => {
    let said = false;
    const manager = make(new ScriptedBackend([
      async function* (channel) {
        await channel.next();
        yield { type: "say", text: "half an answer", id: "a1", turn: 1 } as AgentEvent;
        said = true;
        await new Promise(() => {});
      },
    ]));
    manager.send("tab", "one", { mid: "m1", said: "one" });
    await waitFor(() => said);
    expect(manager.takeUnread("tab")).toEqual([]);
    manager.retire("tab");
  });

  it("returns mail held after a failed start, so it isn't answered much later on a switch back", async () => {
    const manager = make(new ScriptedBackend([answers([])], async () => {
      throw new Error("http 401");
    }));
    manager.send("tab", "one", { mid: "m1", said: "one" });
    await waitFor(() => manager.hasHeldMail());
    expect(manager.takeUnread("tab")).toEqual([{ said: "one", mid: "m1" }]);
    expect(manager.hasHeldMail()).toBe(false);
  });
});
