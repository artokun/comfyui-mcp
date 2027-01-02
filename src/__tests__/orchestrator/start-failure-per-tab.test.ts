// Issue #250 — a backend whose prepare() rejects at agent start (e.g. an
// OpenAI-dialect provider 401ing on an invalid API key) must degrade THAT TAB
// ONLY. Before the fix, every start failure ended the whole bridge, including
// healthy sessions on different providers.
//
// Contract under test:
//  (a) a start failure must not disturb another tab's live agent;
//  (b) it produces the per-tab degraded notification (onStartFailure when
//      wired, else the onSay fallback);
//  (c) the tab's slot stays RECOVERABLE: after the user fixes the key, a new
//      send on the SAME tab spawns a fresh agent that works;
//  (d) the same holds for an agent that ends right after each start, and for one
//      whose files npm is just replacing.

import { describe, expect, it, beforeAll } from "vitest";
import type {
  AgentBackend,
  AgentEvent,
  BackendStartOptions,
  ModelChoice,
} from "../../orchestrator/agent-backend.js";
import { CLAUDE_CAPABILITIES } from "../../orchestrator/agent-backend.js";
import { NeedsModelError } from "../../orchestrator/ollama-backend.js";
import { needsModelSay } from "../../orchestrator/start-failure-notice.js";
import { PackageIncompleteError } from "../../services/package-files.js";

let PanelAgentManager: typeof import("../../orchestrator/panel-agent.js").PanelAgentManager;

beforeAll(async () => {
  ({ PanelAgentManager } = await import("../../orchestrator/panel-agent.js"));
});

/** A backend whose prepare() rejects — the #250 repro: OllamaBackend.prepare()
 *  throwing `endpoint ... rejected the key (http 401)` on an invalid key. */
class Rejecting401Backend implements AgentBackend {
  readonly id = "moonshot" as const;
  readonly capabilities = CLAUDE_CAPABILITIES;
  prepareCalls = 0;

  async prepare(): Promise<void> {
    this.prepareCalls += 1;
    throw new Error("endpoint https://api.moonshot.ai/v1 rejected the key (http 401)");
  }

  async *run(): AsyncGenerator<AgentEvent> {
    throw new Error("run() must never be reached when prepare() rejects");
  }

  async interrupt(): Promise<void> {}
  async listModels(): Promise<ModelChoice[]> {
    return [];
  }
}

/** A healthy backend that records turns and completes them immediately. */
class HealthyBackend implements AgentBackend {
  readonly id = "claude" as const;
  readonly capabilities = CLAUDE_CAPABILITIES;
  runCount = 0;
  turnTexts: string[] = [];

  async *run(opts: BackendStartOptions): AsyncGenerator<AgentEvent> {
    this.runCount += 1;
    yield { type: "session", sessionId: `sess-${this.runCount}` };
    for await (const turn of opts.channel) {
      this.turnTexts.push(turn.text);
      yield { type: "result", ok: true, subtype: "success" };
    }
  }

  async interrupt(): Promise<void> {}
  async listModels(): Promise<ModelChoice[]> {
    return [];
  }
}

/** A backend whose session ends IMMEDIATELY every time — drives the bounded
 *  self-restart loop to its give-up threshold . */
class InstantlyDroppingBackend implements AgentBackend {
  readonly id = "claude" as const;
  readonly capabilities = CLAUDE_CAPABILITIES;
  runCount = 0;

  async *run(): AsyncGenerator<AgentEvent> {
    this.runCount += 1;
    // Return immediately: "session ended" with zero events.
  }

  async interrupt(): Promise<void> {}
  async listModels(): Promise<ModelChoice[]> {
    return [];
  }
}

interface Recorded {
  says: Array<{ tab: string; text: string }>;
  startFailures: Array<{ tab: string; message: string; unread: boolean; needs?: object }>;
}

function makeManager(
  makeBackend: (key: string) => AgentBackend | undefined,
  opts: { wireStartFailure?: boolean } = {},
  extra: Record<string, unknown> = {},
): { manager: InstanceType<typeof PanelAgentManager>; rec: Recorded } {
  const rec: Recorded = { says: [], startFailures: [] };
  const manager = new PanelAgentManager({
    mcpServers: {},
    systemAppend: "",
    model: "claude-test",
    onSay: (tab: string, text: string) => rec.says.push({ tab, text }),
    onTurn: () => {},
    makeBackend,
    ...(opts.wireStartFailure === false
      ? {}
      : {
          onStartFailure: (tab: string, message: string, _files: boolean, unread: boolean, needs?: object) =>
            rec.startFailures.push({ tab, message, unread, needs }),
        }),
    ...extra,
  } as never);
  return { manager, rec };
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("per-tab start failure (issue #250)", () => {
  it("a 401 in prepare() degrades ONLY that tab: onStartFailure fires, and another tab keeps working", async () => {
    const bad = new Rejecting401Backend();
    const good = new HealthyBackend();
    const badTab = "tab-moonshot::moonshot";
    const goodTab = "tab-claude::claude";
    const { manager, rec } = makeManager((key) => (key === badTab ? bad : good));

    // Healthy tab first — it must survive the other tab's start failure.
    manager.send(goodTab, "hello healthy");
    await waitFor(() => good.turnTexts.length >= 1);

    // Bad-key tab: prepare() rejects with the 401.
    manager.send(badTab, "hello moonshot");
    await waitFor(() => rec.startFailures.length >= 1);

    // (b) the per-tab degraded notification carries the honest error…
    expect(rec.startFailures[0]!.tab).toBe(badTab);
    expect(rec.startFailures[0]!.message).toMatch(/rejected the key \(http 401\)/);
    // The dead agent was dropped — the slot is empty, not wedged.
    expect(manager.hasLiveAgent(badTab)).toBe(false);

    // The HEALTHY tab is untouched: still live, still processes turns.
    expect(manager.hasLiveAgent(goodTab)).toBe(true);
    manager.send(goodTab, "still alive?");
    await waitFor(() => good.turnTexts.length >= 2);
    expect(good.turnTexts).toContain("still alive?");

    await manager.stopAll();
  });

  it("sendHeld starts the agent again with the message that the missing key held up", async () => {
    const good = new HealthyBackend();
    let locked = true;
    const { manager, rec } = makeManager(() => (locked ? new Rejecting401Backend() : good));
    const tab = "tab::ollama";
    expect(manager.sendHeld(tab)).toBe(false);
    manager.send(tab, "hello");
    await waitFor(() => rec.startFailures.length === 1);
    locked = false;
    expect(manager.sendHeld(tab)).toBe(true);
    await waitFor(() => good.turnTexts.length === 1);
    expect(good.turnTexts).toEqual(["hello"]);
    expect(manager.sendHeld(tab)).toBe(false);
    await manager.stopAll();
  });

  it("says which model there is when Auto may load none, keeps the message, and sends it once one is picked", async () => {
    const needsModel = { address: "http://gpu-box:11434", model: "large:32b", size: 35.2e9, only: true };
    class NoneForAuto extends Rejecting401Backend {
      override async prepare(): Promise<void> {
        throw new NeedsModelError(needsModel);
      }
    }
    const good = new HealthyBackend();
    let picked = false;
    const { manager, rec } = makeManager(() => (picked ? good : new NoneForAuto()));
    const tab = "tab::ollama";
    manager.send(tab, "hello");
    await waitFor(() => rec.startFailures.length === 1);
    expect(rec.startFailures[0]).toMatchObject({ unread: true, needs: { needsModel } });
    expect(needsModelSay(needsModel)).toBe("⚠️ gpu-box has only one model for the agent, large:32b (35.2 GB). Auto doesn't load one above 20 GB unless you pick it.");
    expect(needsModelSay({ ...needsModel, address: "http://127.0.0.1:11434", only: false })).toContain("Ollama has only models that Auto doesn't load");
    expect(needsModelSay({ address: needsModel.address, model: "a", only: true })).toContain("doesn't say how large it is");
    expect(needsModelSay({ address: needsModel.address, only: false })).toContain("Pick one in the model menu");
    picked = true;
    expect(manager.sendHeld(tab)).toBe(true);
    await waitFor(() => good.turnTexts.length === 1);
    expect(good.turnTexts).toEqual(["hello"]);
    await manager.stopAll();
  });

  it("without onStartFailure wired, falls back to a per-tab onSay", async () => {
    const bad = new Rejecting401Backend();
    const { manager, rec } = makeManager(() => bad, { wireStartFailure: false });
    const tab = "tab-glm::glm";

    manager.send(tab, "hi");
    await waitFor(() => rec.says.some((s) => s.text.includes("could not start")));

    const say = rec.says.find((s) => s.text.includes("could not start"))!;
    expect(say.tab).toBe(tab);
    expect(say.text).toMatch(/^⚠️/);
    expect(say.text).toMatch(/http 401/);

    await manager.stopAll();
  });

  it("the tab is RECOVERABLE: after the key is fixed, a new send on the SAME tab starts a working agent", async () => {
    const bad = new Rejecting401Backend();
    const good = new HealthyBackend();
    let keyFixed = false;
    const { manager, rec } = makeManager(() => (keyFixed ? good : bad));
    const tab = "tab-moonshot::moonshot";

    // First attempt: bad key → per-tab failure, slot cleared.
    manager.send(tab, "first try");
    await waitFor(() => rec.startFailures.length >= 1);
    expect(manager.hasLiveAgent(tab)).toBe(false);

    // User fixes the key (factory now builds a healthy backend) and retries.
    keyFixed = true;
    manager.send(tab, "second try");
    await waitFor(() => good.turnTexts.length >= 1);
    const delivered = good.turnTexts.join("\n\n");
    expect(delivered).toContain("second try");
    // Held mail (issue #256): the message that hit the FAILED start is no
    // longer dropped — the fresh agent re-delivers it ahead of the retry.
    expect(delivered).toContain("first try");
    expect(delivered.indexOf("first try")).toBeLessThan(delivered.indexOf("second try"));
    expect(manager.hasLiveAgent(tab)).toBe(true);

    await manager.stopAll();
  });

  it("an agent that ends right after every start: this conversation says so, keeps the message, and the next one works", async () => {
    const healthy = new HealthyBackend();
    let broken = true;
    const { manager, rec } = makeManager(() => (broken ? new InstantlyDroppingBackend() : healthy));
    const tab = "tab-drop::claude";
    manager.send(tab, "hello");
    // 4 immediate session drops (~250ms apart) trip the give-up threshold.
    await waitFor(() => rec.startFailures.length >= 1, 10_000);
    expect(rec.startFailures[0]).toMatchObject({ tab, message: expect.stringMatching(/ended right after/) });
    expect(manager.agentsIdle()).toBe(true);
    broken = false;
    manager.send(tab, "again");
    await waitFor(() => healthy.turnTexts.join().includes("again"));
    expect(healthy.turnTexts.join()).toContain("hello");
    await manager.stopAll();
  }, 15_000);

  describe("while npm replaces comfyui-mcp", () => {
    /** Files that are being replaced until done() or fail(). */
    const replacing = () => {
      let settle: { ok: () => void; bad: (e: Error) => void };
      let promise: Promise<void> | undefined = new Promise<void>((ok, bad) => (settle = { ok, bad }));
      return {
        wait: () => promise,
        done: () => { promise = undefined; settle.ok(); },
        fail: () => settle.bad(new PackageIncompleteError("package.json is missing")),
      };
    };

    it("waits with the start, says so, and then delivers every message in order", async () => {
      const healthy = new HealthyBackend();
      const files = replacing();
      const waiting: string[] = [];
      const { manager, rec } = makeManager(() => healthy, {}, {
        waitForFiles: files.wait, onWaitingForFiles: (tab: string) => waiting.push(tab),
      });
      manager.send("t::claude", "one");
      manager.send("t::claude", "two");
      await waitFor(() => waiting.length > 0);
      expect(healthy.runCount).toBe(0);
      expect(manager.allIdle()).toBe(false); // no restart may drop them
      files.done();
      await waitFor(() => /one[^]*two/.test(healthy.turnTexts.join()));
      expect(waiting).toEqual(["t::claude"]);
      expect(rec.startFailures).toEqual([]);
      await manager.stopAll();
    });

    it("an agent that already failed because its files vanished is started again after the update", async () => {
      const healthy = new HealthyBackend();
      const files = replacing();
      let gap = false;
      const { manager, rec } = makeManager(() => (gap ? healthy : new InstantlyDroppingBackend()), {}, {
        waitForFiles: () => (gap ? files.wait() : undefined),
      });
      manager.send("t::claude", "not lost");
      gap = true;
      await new Promise((r) => setTimeout(r, 1500));
      expect(healthy.runCount).toBe(0);
      files.done();
      await waitFor(() => healthy.turnTexts.join().includes("not lost"));
      expect(rec.startFailures).toEqual([]);
      await manager.stopAll();
    });

    it("a chat that began new keeps its history when its agent is started again", async () => {
      // The first session answers once and then breaks, together with every restart of it.
      const seen: Array<string | undefined> = [];
      let gap = false;
      class BreaksInTheGap extends HealthyBackend {
        override async *run(opts: BackendStartOptions): AsyncGenerator<AgentEvent> {
          if (this.runCount++) return;
          yield { type: "session", sessionId: "first-session" };
          for await (const turn of opts.channel) {
            this.turnTexts.push(turn.text);
            if (gap) throw new Error("Claude Code process exited with code 1");
            yield { type: "result", ok: true, subtype: "success" };
          }
        }
      }
      class Resumes extends HealthyBackend {
        override async *run(opts: BackendStartOptions): AsyncGenerator<AgentEvent> {
          seen.push(opts.resume);
          yield { type: "session", sessionId: opts.resume ?? "another-session" };
          for await (const turn of opts.channel) {
            this.turnTexts.push(turn.text);
            yield { type: "result", ok: true, subtype: "success" };
          }
        }
      }
      const first = new BreaksInTheGap();
      const second = new Resumes();
      const stored = new Map<string, string>();
      const owner = new Map<string, string | undefined>();
      const files = replacing();
      const { manager, rec } = makeManager(() => (gap ? second : first), {}, {
        waitForFiles: () => (gap ? files.wait() : undefined),
        identityForKey: () => "this-chat",
        sessionStore: {
          get: (k: string) => stored.get(k),
          set: (k: string, sid: string, who?: string) => (stored.set(k, sid), owner.set(k, who), true),
          identityOf: (k: string) => owner.get(k),
          previewLedger: () => undefined,
          setPreviewLedger: () => {},
          clear: () => true,
        },
      });
      manager.send("t::claude", "before the update");
      await waitFor(() => stored.get("t::claude") === "first-session" && first.turnTexts.length === 1);
      gap = true;
      manager.send("t::claude", "in the gap");
      await waitFor(() => rec.startFailures.length > 0 || first.runCount >= 4, 10_000);
      await new Promise((r) => setTimeout(r, 500));
      files.done();
      await waitFor(() => second.turnTexts.join().includes("in the gap"));
      expect(seen).toEqual(["first-session"]);
      expect(stored.get("t::claude")).toBe("first-session");
      expect(second.turnTexts.join().match(/in the gap/g)).toHaveLength(1);
      await manager.stopAll();
    }, 15_000);

    it("gives up after the wait, marks it as an update, and keeps the message", async () => {
      const healthy = new HealthyBackend();
      const files = replacing();
      const failures: unknown[][] = [];
      let over = false;
      let waits = 0;
      const { manager } = makeManager(() => healthy, {}, {
        waitForFiles: () => (waits++, over ? undefined : files.wait()),
        onStartFailure: (...a: unknown[]) => failures.push(a),
      });
      manager.send("t::claude", "kept");
      files.fail();
      await waitFor(() => failures.length > 0);
      expect(waits).toBe(1); // reporting it doesn't start another wait
      expect(failures).toEqual([["t::claude", expect.stringContaining("package.json is missing"), true, true]]);
      over = true;
      manager.send("t::claude", "next");
      await waitFor(() => /kept[^]*next/.test(healthy.turnTexts.join()));
      await manager.stopAll();
    });
  });
});
