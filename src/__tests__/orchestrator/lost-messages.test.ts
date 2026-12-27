// A message the user sent is either answered or visibly returned. Two moments broke that: the
// pause between two starts of a failing agent, and a provider switch before the message was read.
import { beforeAll, describe, expect, it } from "vitest";
import type { AgentBackend, AgentEvent, BackendStartOptions, ModelChoice } from "../../orchestrator/agent-backend.js";
import { CLAUDE_CAPABILITIES } from "../../orchestrator/agent-backend.js";
import { messageDroppedSay } from "../../orchestrator/start-failure-notice.js";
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

  it("is sent again only once, then given up and shown, and the chat goes on", async () => {
    const dropped: unknown[] = [];
    const turns: string[] = [];
    const silent: Script = async function* (channel) {
      turns.push((await channel.next()).value.text);
    };
    const manager = new PanelAgentManager({
      mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {},
      onStartFailure: (_key: string, why: string) => dropped.push(why),
      onMessageDropped: (_key: string, said: string[], opts: unknown) => dropped.push([said, opts]),
      makeBackend: () => new ScriptedBackend([silent, silent, answers(turns)]),
    } as never);
    manager.send("tab", "[note] first", { mid: "m1", fromUser: true, said: "first" });
    await waitFor(() => dropped.length > 0);
    manager.send("tab", "second", { mid: "m2", fromUser: true });
    await waitFor(() => turns.length > 2);
    expect(turns).toEqual(["[note] first", "[note] first", "second"]);
    expect(dropped).toEqual([[["first"], { error: undefined, fresh: false }]]);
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

  /** The first agent's program dies at every start and takes the message with it. */
  function dyingFirst(extra: Record<string, unknown>) {
    const turns: string[] = [];
    const dropped: string[][] = [];
    const failures: string[] = [];
    let made = 0;
    const manager = new PanelAgentManager({
      mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {},
      onStartFailure: (_k: string, why: string) => failures.push(why),
      onMessageDropped: (_k: string, said: string[]) => dropped.push(said),
      makeBackend: () => new ScriptedBackend([made++ ? answers(turns) : diesIdle(wait(1))]),
      ...extra,
    } as never);
    manager.send("tab", "first", { mid: "m1", fromUser: true });
    return { manager, turns, dropped, failures };
  }

  it("is shown when the program dies at every start, and the next agent gets only the next one", async () => {
    const { manager, turns, dropped, failures } = dyingFirst({});
    await waitFor(() => failures.length > 0, 5000);
    expect(dropped).toEqual([["first"]]);
    manager.send("tab", "second", { mid: "m2", fromUser: true });
    await waitFor(() => turns.length > 0);
    expect(turns).toEqual(["second"]);
    await manager.stopAll();
  });

  it("is kept when an update is what stops the program, and sent after it", async () => {
    let updating = false;
    let finish!: () => void;
    const update = new Promise<void>((r) => (finish = r));
    const { manager, turns, dropped, failures } = dyingFirst({ waitForFiles: () => (updating ? update : undefined) });
    updating = true; // just after the first start
    await wait(1500); // time for the four starts that end it
    updating = false;
    finish();
    await waitFor(() => turns.length > 0);
    expect([turns, dropped, failures]).toEqual([["first"], [], []]);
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

describe("messageDroppedSay", () => {
  it("quotes what the user wrote, shortened, and adds the error", () => {
    const line = messageDroppedSay("Codex", ["one\n\n# two", "x".repeat(400)], { error: "exit 1", fresh: true });
    expect(line).toMatch(/^⚠️ The Codex agent stopped unexpectedly twice/);
    expect(line).toContain("starts a new conversation");
    expect(line).toContain("\n\n> one # two\n\n");
    expect(line).toContain(`> ${"x".repeat(300)}…`);
    expect(line).toMatch(/exit 1$/);
  });

  it("without a message of the user's, quotes nothing and doesn't ask to send anything again", () => {
    const line = messageDroppedSay("Codex", [], { fresh: true });
    expect(line).toMatch(/twice on a notice that the panel had sent it by itself[\s\S]*starts a new conversation/);
    expect(line).not.toMatch(/send it again|message below|\n> /);
  });
});

describe("a session that ends while it works on a message", () => {
  const CRASH = "Claude Code process exited with code 1";
  const callsTool: AgentEvent = { type: "tool_call", name: "enqueue_workflow", phase: "start", turn: 1 };
  const finishesTool: AgentEvent = { type: "tool_call", name: "enqueue_workflow", phase: "end", turn: 1 };

  /** Takes one message, sends `events` for it, then crashes or just ends. */
  const endsAfter = (events: AgentEvent[], how: "crash" | "end", taken: string[] = []): Script =>
    async function* (channel) {
      const next = await channel.next();
      taken.push(next.value.text);
      yield* events;
      if (how === "crash") throw new Error(CRASH);
    };

  /** Answers one message, then ends without an error. */
  const answersOnce = (taken: string[]): Script =>
    async function* (channel) {
      taken.push((await channel.next()).value.text);
      yield { type: "result", ok: true, subtype: "success", turn: 1 };
    };

  /** What the manager told the outside, in order. */
  function run(scripts: () => Script[]) {
    const log: string[] = [];
    const failures: string[] = [];
    const says: string[] = [];
    const reasons: Array<string | undefined> = [];
    const drops: Array<{ said: string[]; error?: string; fresh: boolean }> = [];
    const manager = new PanelAgentManager({
      mcpServers: {}, systemAppend: "", model: "m", onSay: (_k: string, text: string) => says.push(text),
      onTurn: (_k: string, state: string) => log.at(-1) !== state && log.push(state),
      onStoppedMidAction: (_k: string, why?: string) => (log.push("notice"), reasons.push(why)),
      onMessageDropped: (_k: string, said: string[], opts: { error?: string; fresh: boolean }) => (log.push("dropped"), drops.push({ said, ...opts })),
      onStartFailure: (_k: string, why: string) => failures.push(why),
      makeBackend: () => new ScriptedBackend(scripts()),
    } as never);
    return { manager, log, failures, says, reasons, drops };
  }

  const cases: Array<[string, AgentEvent[], "crash" | "end"]> = [
    ["a crash during an action", [callsTool], "crash"],
    ["a crash after an action", [callsTool, finishesTool], "crash"],
    ["an end without an error during an action", [callsTool], "end"],
  ];
  it.each(cases)("%s: the message is not sent again, the user is told", async (_what, events, how) => {
    const turns: string[] = [];
    const { manager, log, failures } = run(() => [endsAfter(events, how), answers(turns)]);
    manager.send("tab", "render it", { mid: "m1", fromUser: true });
    await waitFor(() => log.includes("notice"));
    expect(log.slice(-2)).toEqual(["notice", "done"]); // the panel's spinner stops
    await wait(400); // the next start comes after 250 ms
    expect(turns).toEqual([]);
    expect(manager.hasHeldMail()).toBe(false);
    // The next message goes alone; the interrupted one is not slipped in with it.
    manager.send("tab", "go on", { mid: "m2", fromUser: true });
    await waitFor(() => turns.length > 0);
    expect(turns).toEqual(["go on"]);
    expect(failures).toEqual([]);
    expect(log.filter((l) => l === "notice")).toHaveLength(1);
    await manager.stopAll();
  });

  it("a message that waited behind the interrupted one is still delivered", async () => {
    const turns: string[] = [];
    let crash!: () => void;
    const gate = new Promise<void>((r) => (crash = r));
    const { manager, log } = run(() => [
      async function* (channel) {
        await channel.next();
        yield callsTool;
        await gate;
        throw new Error(CRASH);
      },
      answers(turns),
    ]);
    manager.send("tab", "render it", { mid: "m1", fromUser: true });
    await waitFor(() => log.includes("working"));
    manager.send("tab", "waits", { mid: "m2", fromUser: true });
    crash();
    await waitFor(() => turns.length > 0);
    expect(turns).toEqual(["waits"]);
    await manager.stopAll();
  });

  /** An agent that was given a run completion, and what became of it. */
  function withCompletion(scripts: Script[]) {
    const got = { told: 0, working: false, acked: [] as string[], returned: [] as string[] };
    const agent = new PanelAgent(
      "tab",
      {
        mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {},
        onToolCall: () => (got.working = true),
        onStoppedMidAction: () => got.told++,
        onEventDelivered: (_t: string, tokens: string[]) => got.acked.push(...tokens),
        onEventUndelivered: (_t: string, tokens: string[]) => got.returned.push(...tokens),
      } as never,
      new ScriptedBackend(scripts),
    );
    void agent.start();
    agent.send("the render is done", { completionOnly: true, eventTokens: ["t1"] });
    return { agent, got };
  }

  it("a run completion the model had read is settled, not replayed", async () => {
    const turns: string[] = [];
    const { agent, got } = withCompletion([endsAfter([callsTool], "crash"), answers(turns)]);
    await waitFor(() => got.told > 0);
    await wait(400);
    expect([got.acked, got.returned, turns]).toEqual([["t1"], [], []]);
    await agent.stop();
  });

  it("only its own run completions are settled: an answer that joined the turn goes back", async () => {
    let die!: () => void;
    const gate = new Promise<void>((r) => (die = r));
    const { agent, got } = withCompletion([
      async function* (channel) {
        await channel.next();
        yield callsTool;
        await gate;
        throw new Error(CRASH);
      },
      answers([]),
    ]);
    await waitFor(() => got.working);
    expect(agent.attachTurnToken("aa1")).toBe(true);
    die();
    await waitFor(() => got.told > 0);
    expect([got.acked, got.returned]).toEqual([["t1"], ["aa1"]]);
    await agent.stop();
  });

  it("an answer that joined a turn without an action goes back too, while the message is sent again", async () => {
    let die!: () => void;
    const gate = new Promise<void>((r) => (die = r));
    const turns: string[] = [];
    let begun = false;
    const { agent, got } = withCompletion([
      async function* (channel) {
        await channel.next();
        begun = true;
        await gate;
        throw new Error(CRASH);
      },
      async function* (channel) {
        turns.push((await channel.next()).value.text);
        yield { type: "result", ok: true, subtype: "success", turn: 1 };
        await channel.next();
      },
    ]);
    await waitFor(() => begun);
    agent.attachTurnToken("aa1");
    die();
    await waitFor(() => got.acked.length > 0);
    expect([turns, got.acked, got.returned]).toEqual([["the render is done"], ["t1"], ["aa1"]]);
    await agent.stop();
  });

  const words: AgentEvent[] = [{ type: "assistant_delta", text: "Sure", turn: 1 }];

  it("two crashes with the same message: it is shown with the error, and never joins a later one", async () => {
    const taken: string[] = [];
    const { manager, log, failures, drops } = run(() => [endsAfter(words, "crash", taken), endsAfter(words, "crash", taken), answers(taken)]);
    manager.send("tab", "first", { mid: "m1", fromUser: true });
    await waitFor(() => log.includes("dropped"));
    expect(log.slice(-1)).toEqual(["done"]); // the panel's spinner stops
    expect(drops).toEqual([{ said: ["first"], error: CRASH, fresh: false }]);
    expect(manager.hasHeldMail()).toBe(false);
    manager.send("tab", "second", { mid: "m2", fromUser: true });
    await waitFor(() => taken.length > 2);
    expect(taken).toEqual(["first", "first", "second"]);
    expect([failures, log.includes("notice")]).toEqual([[], false]);
    await manager.stopAll();
  });

  it("a message that came later is not given up with the one that crashed", async () => {
    const taken: string[] = [];
    const { manager, log, drops } = run(() => [endsAfter([], "crash", taken), endsAfter([], "crash", taken), answers(taken)]);
    manager.send("tab", "bad", { mid: "m1", fromUser: true });
    await waitFor(() => taken.length === 1);
    manager.send("tab", "good", { mid: "m2", fromUser: true }); // in the pause: it goes out with the repeat
    await waitFor(() => taken.length === 3);
    expect(taken[1]).toMatch(/bad[\s\S]*good/);
    expect(taken[2]).toBe("good");
    expect(drops).toEqual([{ said: ["bad"], error: CRASH, fresh: false }]);
    expect(log.filter((l) => l === "dropped")).toHaveLength(1);
    await manager.stopAll();
  });

  it("when the next message ends the session twice as well, the old conversation is left behind", async () => {
    const resumed: Array<string | undefined> = [];
    const dies = (ms: number): Script => async function* (channel, opts) {
      resumed.push(opts.resume);
      yield { type: "session", sessionId: "s1" };
      await channel.next();
      await wait(ms);
      throw new Error(CRASH);
    };
    const taken: string[] = [];
    const healthy: Script = async function* (channel, opts) {
      resumed.push(opts.resume);
      yield* answers(taken)(channel, opts);
    };
    const { manager, drops, failures } = run(() => [dies(0), dies(0), dies(0), dies(0), healthy]);
    manager.send("tab", "one", { mid: "m1", fromUser: true });
    await waitFor(() => drops.length === 1);
    manager.send("tab", "two", { mid: "m2", fromUser: true });
    await waitFor(() => drops.length === 2);
    expect(drops.map((d) => d.fresh)).toEqual([false, true]);
    expect(resumed).toEqual([undefined, "s1", "s1", "s1"]);
    // Four quick ends also make the agent give up; the next message starts a new one.
    expect(failures).toHaveLength(1);
    await manager.stopAll();
  });

  it("a completion that ends two sessions goes back as received, so its replays are bounded", async () => {
    const back: unknown[] = [];
    const drops: unknown[] = [];
    const agent = new PanelAgent(
      "tab",
      {
        mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {},
        onMessageDropped: (...a: unknown[]) => drops.push(a),
        onEventUndelivered: (_t: string, tokens: string[], opts: unknown) => back.push([tokens, opts]),
      } as never,
      new ScriptedBackend([endsAfter([], "end"), endsAfter([], "end"), answers([])]),
    );
    void agent.start();
    agent.send("the render is done", { completionOnly: true, eventTokens: ["t1"] });
    await waitFor(() => back.length > 0);
    expect([back, drops]).toEqual([[[["t1"], { carried: true }]], []]);
    await agent.stop();
  });

  it.each<[string, (m: PanelAgentManager) => void]>([
    ["a run error notice", (m) => void m.injectRunError("tab", "node 5 broke")],
    ["the panel's own message after a restart", (m) => m.send("tab", "[panel] restarted", { said: "[panel] restarted" })],
  ])("%s that ends two sessions is reported, but not quoted as the user's", async (_what, send) => {
    const taken: string[] = [];
    const { manager, drops } = run(() => [answersOnce(taken), endsAfter([], "crash", taken), endsAfter([], "crash", taken), answers(taken)]);
    manager.send("tab", "hello", { mid: "m1", fromUser: true });
    await waitFor(() => taken.length === 1);
    send(manager);
    await waitFor(() => drops.length === 1);
    expect(taken[1]).not.toContain("hello");
    expect(drops).toEqual([{ said: [], error: CRASH, fresh: false }]);
    await manager.stopAll();
  });

  it("the user hears of a new conversation, even when only run completions ended the old one", async () => {
    const taken: string[] = [];
    const drops: unknown[] = [];
    const agent = new PanelAgent(
      "tab",
      {
        mcpServers: {}, systemAppend: "", model: "m", onSay: () => {}, onTurn: () => {},
        onMessageDropped: (_t: string, ...a: unknown[]) => drops.push(a),
      } as never,
      new ScriptedBackend([...Array.from({ length: 4 }, () => endsAfter([], "crash", taken)), answers(taken)]),
    );
    void agent.start();
    const done = (token: string) => agent.send("the render is done", { completionOnly: true, eventTokens: [token] });
    done("t1");
    await waitFor(() => taken.length === 2);
    await wait(50);
    expect(drops).toEqual([]); // it goes back to its journal
    done("t2");
    await waitFor(() => drops.length > 0);
    expect(drops).toEqual([[[], { error: CRASH, fresh: true }]]);
    await agent.stop();
  });

  // Codex, Gemini and the others report a failed turn as an event; the session lives on.
  const failsWith = (events: AgentEvent[]): Script =>
    async function* (channel) {
      await channel.next();
      yield* events;
      yield { type: "result", ok: false, subtype: "error_during_execution", turn: 1 };
      await channel.next();
    };
  const broke: AgentEvent = { type: "error", message: "stream closed" };
  it.each<[string, AgentEvent[], string]>([
    ["an error", [callsTool, broke], "stream closed"],
    ["only a failed result", [callsTool, finishesTool], "error_during_execution"],
  ])("%s after an action: the same notice, and no invitation to try again", async (_what, events, why) => {
    const { manager, log, says, reasons } = run(() => [failsWith(events)]);
    manager.send("tab", "render it", { mid: "m1", fromUser: true });
    await waitFor(() => log.includes("done") && log.includes("notice"));
    expect([reasons, says]).toEqual([[why], []]);
    await manager.stopAll();
  });

  it("an error, then a crash, after an action: one notice", async () => {
    const { manager, log } = run(() => [endsAfter([callsTool, broke], "crash"), answers([])]);
    manager.send("tab", "render it", { mid: "m1", fromUser: true });
    await waitFor(() => log.at(-1) === "done");
    expect(log.filter((l) => l === "notice")).toHaveLength(1);
    await manager.stopAll();
  });

  it("an error before any action still says that nothing was lost", async () => {
    const { manager, log, says } = run(() => [failsWith([broke])]);
    manager.send("tab", "render it", { mid: "m1", fromUser: true });
    await waitFor(() => log.at(-1) === "done");
    expect(says).toEqual([expect.stringContaining("Nothing was lost")]);
    expect(log).not.toContain("notice");
    await manager.stopAll();
  });

  it("the second try begins an action and crashes: no third try, nothing kept", async () => {
    const taken: string[] = [];
    const { manager, log } = run(() => [endsAfter([], "crash", taken), endsAfter([callsTool], "crash", taken), answers(taken)]);
    manager.send("tab", "render it", { mid: "m1", fromUser: true });
    await waitFor(() => log.includes("notice"));
    await wait(400);
    expect(taken).toEqual(["render it", "render it"]);
    expect(manager.hasHeldMail()).toBe(false);
    await manager.stopAll();
  });

  it("an action in an earlier, finished turn doesn't count for the next message", async () => {
    const turns: string[] = [];
    const { manager, log } = run(() => [
      async function* (channel) {
        await channel.next();
        yield callsTool;
        yield { type: "result", ok: true, subtype: "success", turn: 1 };
        await channel.next();
        throw new Error(CRASH);
      },
      answers(turns),
    ]);
    manager.send("tab", "one", { mid: "m1", fromUser: true });
    await waitFor(() => log.includes("done"));
    manager.send("tab", "two", { mid: "m2", fromUser: true });
    await waitFor(() => turns.length > 0);
    expect(turns).toEqual(["two"]);
    expect(log).not.toContain("notice");
    await manager.stopAll();
  });

  it("a missing resume target doesn't use up the one repeat", async () => {
    const turns: string[] = [];
    const backend = new ScriptedBackend([
      async function* (channel) {
        await channel.next();
        throw new Error("No conversation found with session ID: x");
      },
      endsAfter([], "crash"),
      answers(turns),
    ]);
    const { agent } = makeAgent(backend);
    void agent.start("x");
    agent.send("hello", { mid: "m1" });
    await waitFor(() => turns.length > 0);
    expect(turns).toEqual(["hello"]);
    await agent.stop();
  });

  it("stopping the agent during an action is not a crash", async () => {
    const { agent, got } = withCompletion([
      async function* (channel) {
        await channel.next();
        yield callsTool;
        await channel.next(); // ends when the agent is stopped
      },
    ]);
    await waitFor(() => got.working);
    await agent.stop();
    await wait(50);
    expect([got.told, got.acked, got.returned]).toEqual([0, [], ["t1"]]);
  });
});
