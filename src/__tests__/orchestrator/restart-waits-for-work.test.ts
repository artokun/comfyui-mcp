// An update may be loaded only when nothing is running. The restarter, the agent
// manager, the queue monitor and the download records here are the real ones.
// The update was installed by another process, which is how a bridge usually gets it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_CAPABILITIES,
  type AgentBackend,
  type AgentEvent,
  type BackendStartOptions,
} from "../../orchestrator/agent-backend.js";
import { PanelAgentManager } from "../../orchestrator/panel-agent.js";
import { workBlocker } from "../../orchestrator/work-blocker.js";
import { setProgressDir } from "../../services/download-progress.js";
import { QueueMonitor } from "../../services/queue-monitor.js";
import { SelfRestarter } from "../../services/self-restart.js";

const MINUTE = 60_000;
const COMFY = "http://127.0.0.1:59991";

/** A turn that runs until the test ends it. */
class HeldTurn implements AgentBackend {
  readonly id = "claude" as const;
  readonly capabilities = CLAUDE_CAPABILITIES;
  started = false;
  end: () => void = () => {};
  private ended = new Promise<void>((resolve) => (this.end = resolve));

  async *run(opts: BackendStartOptions): AsyncGenerator<AgentEvent> {
    yield { type: "session", sessionId: "held" };
    for await (const _turn of opts.channel) {
      this.started = true;
      await this.ended;
      yield { type: "result", ok: true, subtype: "success" };
    }
  }
  async interrupt(): Promise<void> {}
  async listModels() {
    return [];
  }
}

const monitor = QueueMonitor as unknown as {
  url: string | null;
  stopped: boolean;
  busy: boolean;
  state: { runningPromptId: string | null; pendingPromptIds: string[]; queueRemaining: number };
  onMessage(text: string): void;
};
let queue: { queue_running: unknown[]; queue_pending: unknown[] };
let dir: string;
let turn: HeldTurn;
let manager: PanelAgentManager;
let downloads: { active: number; unreported: number };

const job = (id: string) => [1, id, { "1": { class_type: "KSampler" } }, {}, []];

/** A bridge started as 1.2.3, two hours ago, with 1.2.4 now on disk. */
async function armedRestart() {
  let uptime = 120 * MINUTE;
  let onDisk = "1.2.3";
  const spawn = vi.fn(() => true);
  const restarter = new SelfRestarter({
    env: () => ({}),
    detectInstall: () => ({ mode: "global", packageDir: "/pkg", currentVersion: onDisk, isDevLink: false }),
    checkAndSelfUpdate: async () => ({ action: "up-to-date", mode: "global", from: onDisk, to: onDisk }) as never,
    uptimeMs: () => uptime,
    allIdle: () =>
      workBlocker({
        manager,
        heldDuringGen: new Map(),
        activeDownloads: () => downloads.active,
        unreportedDownloads: () => downloads.unreported,
      }) === undefined,
    replacementProblem: async () => undefined,
    spawnReplacement: spawn,
    releasePanelLock: () => {},
    exit: () => {},
  });
  onDisk = "1.2.4";
  await restarter.updateTick();
  uptime += 5 * MINUTE; // past the wait for the other process's install
  return {
    /** One look of the 5 second timer. */
    restarts: async () => {
      restarter.tryRestart();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      return spawn.mock.calls.length > 0;
    },
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "restart-waits-"));
  setProgressDir(dir);
  downloads = { active: 0, unreported: 0 };
  turn = new HeldTurn();
  manager = new PanelAgentManager({
    mcpServers: {},
    systemAppend: "",
    model: "claude-test",
    onSay: () => {},
    onTurn: () => {},
    onSeen: () => {},
    makeBackend: () => turn,
  } as never);
  queue = { queue_running: [], queue_pending: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown) => ({ ok: true, json: async () => (String(url).includes("/history") ? {} : queue) })),
  );
  monitor.url = COMFY;
  monitor.stopped = false;
  monitor.busy = false;
  Object.assign(monitor.state, { runningPromptId: null, pendingPromptIds: [], queueRemaining: 0 });
});

afterEach(async () => {
  turn.end();
  await manager.stopAll();
  monitor.stopped = true;
  monitor.busy = false;
  Object.assign(monitor.state, { runningPromptId: null, pendingPromptIds: [], queueRemaining: 0 });
  vi.unstubAllGlobals();
  setProgressDir("");
  await rm(dir, { recursive: true, force: true });
});

describe("a restart into an update waits for running work", () => {
  it("restarts when nothing is running", async () => {
    expect(await (await armedRestart()).restarts()).toBe(true);
  });

  it("waits for an agent's turn, then restarts", async () => {
    manager.send("tab::claude", "a long task");
    await vi.waitFor(() => expect(turn.started).toBe(true));
    const bridge = await armedRestart();
    expect(await bridge.restarts()).toBe(false);
    turn.end();
    await vi.waitFor(() => expect(manager.allIdle()).toBe(true));
    expect(await bridge.restarts()).toBe(true);
  });

  it("waits for a download and for its agent to be told, then restarts", async () => {
    const record = join(dir, "control-job-a-owner.json");
    const now = Date.now();
    const write = (status: string) =>
      writeFile(
        record,
        JSON.stringify({
          id: "a", trayId: "t", progressId: "p", owner: "owner", status, updated: now, started_at: now - 1000,
          url: "https://huggingface.co/o/r/resolve/main/a.safetensors", target: COMFY,
          target_subfolder: "checkpoints", filename: "a.safetensors",
        }),
      );
    await write("downloading");
    const bridge = await armedRestart();
    expect(await bridge.restarts()).toBe(false);
    await write("done");
    downloads.unreported = 1;
    expect(await bridge.restarts()).toBe(false);
    downloads.unreported = 0;
    expect(await bridge.restarts()).toBe(true);
  });

  it("waits for a running render and the one queued behind it, then restarts", async () => {
    queue = { queue_running: [job("one")], queue_pending: [job("two")] };
    await QueueMonitor.poll();
    const bridge = await armedRestart();
    expect(await bridge.restarts()).toBe(false);
    queue = { queue_running: [], queue_pending: [job("two")] }; // between the two
    await QueueMonitor.poll();
    expect(await bridge.restarts()).toBe(false);
    queue = { queue_running: [], queue_pending: [] };
    await QueueMonitor.poll();
    expect(await bridge.restarts()).toBe(true);
  });

  it("waits for a render that is queued and has not started", async () => {
    queue = { queue_running: [], queue_pending: [job("one")] };
    await QueueMonitor.poll();
    const bridge = await armedRestart();
    expect(await bridge.restarts()).toBe(false);
  });

  it("waits for a render that ComfyUI has announced but the next poll has not seen", async () => {
    monitor.onMessage(JSON.stringify({ type: "status", data: { status: { exec_info: { queue_remaining: 1 } } } }));
    const bridge = await armedRestart();
    expect(await bridge.restarts()).toBe(false);
  });

  // The new ComfyUI may not be running, and then no poll would correct what the monitor knew.
  describe("when ComfyUI is switched during a render", () => {
    const ended = vi.fn();
    beforeEach(async () => {
      ended.mockClear();
      QueueMonitor.setTransitionHandlers({ onRunEnd: ended });
      queue = { queue_running: [job("one")], queue_pending: [job("two")] };
      await QueueMonitor.poll();
      vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("ECONNREFUSED"))));
    });
    afterEach(() => {
      QueueMonitor.stop();
      QueueMonitor.setTransitionHandlers({});
    });
    const switchTo = async (url: string) => {
      QueueMonitor.stop(); // as the orchestrator does it
      QueueMonitor.start(url);
      const duringSwitch = ended.mock.calls.length;
      await QueueMonitor.poll();
      return duringSwitch;
    };

    it("does not wait for the render of the old one", async () => {
      const bridge = await armedRestart();
      expect(await bridge.restarts()).toBe(false);
      // Messages held for that render go out, but only after the switch is complete.
      expect(await switchTo("http://127.0.0.1:59992")).toBe(0);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(QueueMonitor.snapshot()).toMatchObject({ running: false, runningPromptId: null, queueDepth: 0 });
      expect(await bridge.restarts()).toBe(true);
    });

    it("still waits when only the spelling of the address changed", async () => {
      const bridge = await armedRestart();
      await switchTo(COMFY.replace("127.0.0.1", "localhost"));
      expect(ended).not.toHaveBeenCalled();
      expect(await bridge.restarts()).toBe(false);
    });
  });
});
