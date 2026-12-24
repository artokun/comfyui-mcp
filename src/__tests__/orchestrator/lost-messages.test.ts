// A message the user sent is either answered or visibly returned. Two moments broke that: the
// pause between two starts of a failing agent, and a provider switch before the message was read.
import { beforeAll, describe, expect, it } from "vitest";
import type { AgentBackend, AgentEvent, BackendStartOptions, ModelChoice } from "../../orchestrator/agent-backend.js";
import { CLAUDE_CAPABILITIES } from "../../orchestrator/agent-backend.js";
import { TurnOriginTracker } from "../../orchestrator/turn-origins.js";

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

  it("is sent again only once, then kept and reported", async () => {
    let taken = 0;
    const failures: string[] = [];
    const turns: string[] = [];
    let healthy = false;
    const silent: Script = async function* (channel) {
      await channel.next();
      taken++;
    };
    const manager = new PanelAgentManager({
      mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {},
      onStartFailure: (_key: string, why: string) => failures.push(why),
      makeBackend: () => new ScriptedBackend([healthy ? answers(turns) : silent]),
    } as never);
    manager.send("tab", "first", { mid: "m1", fromUser: true });
    await waitFor(() => failures.length > 0);
    expect(taken).toBe(2);
    expect(failures[0]).toContain("The message is kept");
    healthy = true;
    manager.send("tab", "second", { mid: "m2", fromUser: true });
    await waitFor(() => turns.length > 0);
    expect(turns.join("\n")).toMatch(/first[\s\S]*second/);
    await manager.stopAll();
  });

  it("is not sent again when the session had begun to work on it", async () => {
    const turns: string[] = [];
    const backend = new ScriptedBackend([
      async function* (channel) {
        await channel.next();
        yield { type: "assistant", text: "half an answer", id: "a1", turn: 1 };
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
    manager.send("tab", "first", { mid: "m1", fromUser: true });
    await waitFor(() => manager.hasHeldMail(), 5000);
    healthy = true;
    manager.send("tab", "second", { mid: "m2", fromUser: true });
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

  it("returns what waits behind an update, in order", async () => {
    const manager = make(new ScriptedBackend([answers([])]), { waitForFiles: () => new Promise(() => {}) });
    manager.send("tab", "one", { mid: "m1", fromUser: true });
    manager.send("tab", "[a picture without a word]", { mid: "m2", fromUser: true });
    manager.send("tab", "continue after the restart", { mid: "m3" }); // written by the panel, not by the user
    expect(manager.takeUnread("tab")).toEqual(["m1", "m2"]);
    expect(manager.takeUnread("tab")).toEqual([]);
    manager.retire("tab");
    expect(manager.hasHeldMail()).toBe(false);
  });

  /** Takes one message, sends `events` for it, then works on without an end. */
  const worksOnAfter = (events: AgentEvent[], done: () => void) =>
    new ScriptedBackend([
      async function* (channel) {
        await channel.next();
        yield* events;
        done();
        await new Promise(() => {});
      },
    ]);
  const answered: Array<[string, AgentEvent[], string[]]> = [
    ["nothing", [], ["m1", "m2"]],
    ["only thinking", [
      { type: "stream_start", id: "a", turn: 1 },
      { type: "thinking", tokens: 9, turn: 1 },
      { type: "assistant_delta", text: "hm", thinking: true, turn: 1 },
    ], ["m1", "m2"]],
    ["a message that holds only thinking", [{ type: "assistant", text: "", turn: 1 }], ["m1", "m2"]],
    ["the first words", [{ type: "assistant_delta", text: "Sure", turn: 1 }], ["m2"]],
    ["a tool call", [{ type: "tool_call", name: "x", phase: "start", turn: 1 }], ["m2"]],
  ];
  it.each(answered)("when %s came back for the message at work", async (_what, events, expected) => {
    let ready = false;
    const manager = make(worksOnAfter(events, () => (ready = true)));
    manager.send("tab", "one", { mid: "m1", fromUser: true });
    await waitFor(() => ready);
    manager.send("tab", "two", { mid: "m2", fromUser: true });
    expect(manager.takeUnread("tab")).toEqual(expected);
    manager.retire("tab");
  });

  it("takes only one tab's waiting messages from an agent that other tabs still use", async () => {
    let ready = false;
    const manager = make(worksOnAfter([], () => (ready = true)));
    manager.send("tab", "at work", { mid: "a1", fromUser: true });
    await waitFor(() => ready);
    manager.send("tab", "waits", { mid: "a2", fromUser: true });
    manager.send("tab", "from the other tab", { mid: "b1", fromUser: true });
    expect(manager.takeUnread("tab", (mid) => mid?.startsWith("a") === true)).toEqual(["a2"]);
    expect(manager.takeUnread("tab")).toEqual(["a1", "b1"]); // both were left alone
    manager.retire("tab");
  });

  it("returns mail held after a failed start, so it isn't answered much later on a switch back", async () => {
    const manager = make(new ScriptedBackend([answers([])], async () => {
      throw new Error("http 401");
    }));
    manager.send("tab", "one", { mid: "m1", fromUser: true });
    await waitFor(() => manager.hasHeldMail());
    expect(manager.takeUnread("tab", () => false)).toEqual([]);
    expect(manager.takeUnread("tab")).toEqual(["m1"]);
    expect(manager.hasHeldMail()).toBe(false);
  });

  it("knows which tab a waiting message came from, also after the tab got a new id", () => {
    const origins = new TurnOriginTracker({
      backendForTab: () => "claude", uuidOfTab: () => undefined, liveTabOf: (t: string) => (t === "tmp:a" ? "wf:a" : t),
    } as never);
    origins.recordForMid("m1", undefined, "tmp:a");
    expect(origins.isFrom("m1", "wf:a")).toBe(true);
    expect(origins.isFrom("m1", "wf:b")).toBe(false);
    expect(origins.isFrom("unknown", "wf:a")).toBe(false);
    expect(origins.isFrom(undefined, "wf:a")).toBe(false);
  });
});
