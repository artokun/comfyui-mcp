// #2903 / #2915 regressions for the Codex lane:
//  - the neutral effort guard must accept "ultra", or set_options drops it;
//  - CodexBackend.setModel must exist and change the model the NEXT turn/start
//    carries (PanelAgent treats setModel as live and never restarts for it);
//  - a native Windows codex.exe must be spawned without a shell, and a .cmd
//    shim must get cmd-quoted args, so the JSON-array `-c` overrides survive.

import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type BackendModule = typeof import("../../orchestrator/codex-backend.js");
let CodexBackend: BackendModule["CodexBackend"];
let planCodexSpawn: BackendModule["planCodexSpawn"];
let quoteCmdArg: BackendModule["quoteCmdArg"];
let resolveWindowsCommand: BackendModule["resolveWindowsCommand"];
let isEffort: typeof import("../../orchestrator/panel-agent.js").isEffort;

beforeAll(async () => {
  vi.resetModules();
  ({ CodexBackend, planCodexSpawn, quoteCmdArg, resolveWindowsCommand } = await import(
    "../../orchestrator/codex-backend.js"
  ));
  ({ isEffort } = await import("../../orchestrator/panel-agent.js"));
});

const CATALOG = [
  { id: "gpt-6-astra", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { id: "gpt-5.6-sol", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] },
];

describe("neutral effort guard (#2915)", () => {
  it("accepts ultra, so a set_options with effort:'ultra' is not dropped", () => {
    expect(isEffort("ultra")).toBe(true);
    expect(isEffort("max")).toBe(true);
    expect(isEffort("bogus")).toBe(false);
  });
});

describe("CodexBackend live setModel (#2903)", () => {
  it("makes the next turn/start carry the newly selected model", async () => {
    let turnN = 0;
    const turnStarts: Array<Record<string, unknown>> = [];
    const client = {
      notificationHandler: null as ((message: unknown) => void) | null,
      exitError: null,
      exitPromise: new Promise(() => {}),
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "thread/start") return { thread: { id: "thread-1" }, model: "gpt-5.6-sol" };
        if (method === "turn/start") {
          turnStarts.push(params);
          turnN += 1;
          return { turn: { id: `turn-${turnN}` } };
        }
        if (method === "mcpServerStatus/list") return { data: [] };
        throw new Error(`unexpected request: ${method}`);
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const backend = new CodexBackend({ model: "gpt-5.6-sol" });
    Object.assign(backend, { client, liveCatalog: CATALOG });

    // A channel we feed by hand, one message per turn.
    const pending: Array<(v: IteratorResult<{ text: string }>) => void> = [];
    const queued: string[] = [];
    const channel: AsyncIterable<{ text: string }> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise((resolve) => {
            const t = queued.shift();
            if (t !== undefined) resolve({ value: { text: t }, done: false });
            else pending.push(resolve);
          }),
      }),
    };
    const send = (text: string) => {
      const r = pending.shift();
      if (r) r({ value: { text }, done: false });
      else queued.push(text);
    };

    const iterator = backend.run({ channel, effort: "ultra" });
    let results = 0;
    const drain = (async () => {
      for (let i = 0; i < 200; i += 1) {
        const { value, done } = await iterator.next();
        if (done) break;
        if ((value as { type?: string }).type === "result" && ++results === 2) break;
      }
    })();
    const waitFor = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i += 1) await new Promise((r) => setImmediate(r));
      expect(cond()).toBe(true);
    };
    const complete = (id: string) =>
      client.notificationHandler?.({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id, status: "completed" } },
      });

    send("first");
    await waitFor(() => turnStarts.length === 1 && (backend as any).turnId === "turn-1");
    expect(turnStarts[0].model).toBe("gpt-5.6-sol");
    complete("turn-1");
    await waitFor(() => results === 1);

    // The picker change mid-session: no restart, the next turn must use it.
    await backend.setModel("gpt-6-astra");
    send("second");
    await waitFor(() => turnStarts.length === 2 && (backend as any).turnId === "turn-2");
    expect(turnStarts[1].model).toBe("gpt-6-astra");
    expect(turnStarts[1].effort).toBe("ultra");
    complete("turn-2");
    await drain;
  });

  it("ignores a model outside the account catalog (keeps the current one)", async () => {
    const backend = new CodexBackend({ model: "gpt-5.6-sol" });
    Object.assign(backend, { liveCatalog: CATALOG });
    await backend.setModel("claude-opus-4");
    await backend.setModel("gpt-4-not-listed");
    expect((backend as any).resolveTurnModel()).toBe("gpt-5.6-sol");
    await backend.setModel("gpt-6-astra");
    expect((backend as any).resolveTurnModel()).toBe("gpt-6-astra");
  });
});

// Undo one cmd.exe parse pass: `^x` → `x`.
const uncaret = (s: string) => s.replace(/\^(.)/g, "$1");
// Parse ONE MSVCRT-quoted argv token (the rules a Rust/C runtime applies).
function msvcrtParseOne(s: string): string {
  let out = "";
  let inQuote = false;
  for (let i = 0; i < s.length; ) {
    let bs = 0;
    while (s[i] === "\\") {
      bs += 1;
      i += 1;
    }
    if (s[i] === '"') {
      out += "\\".repeat(Math.floor(bs / 2));
      if (bs % 2) out += '"';
      else inQuote = !inQuote;
      i += 1;
    } else {
      out += "\\".repeat(bs);
      if (i < s.length) out += s[i++];
    }
  }
  expect(inQuote).toBe(false);
  return out;
}

describe("Codex Windows spawn planning (#2903)", () => {
  const MCP_ARGS = 'mcp_servers.comfyui.args=["C:\\\\Program Files\\\\comfyui-mcp\\\\dist\\\\index.js","--stdio"]';
  const ARGS = ["app-server", "-c", MCP_ARGS, "-c", "notify=[]", "-c", 'sandbox_mode="danger-full-access"'];

  it("spawns a native codex.exe directly, with the argv untouched", () => {
    const plan = planCodexSpawn("C:\\Users\\me\\.codex\\vendor\\codex.exe", ARGS, { platform: "win32" });
    expect(plan.shell).toBe(false);
    expect(plan.cmd).toBe("C:\\Users\\me\\.codex\\vendor\\codex.exe");
    expect(plan.args).toEqual(ARGS);
  });

  it("resolves a bare PATH name to codex.exe and still skips the shell", () => {
    const plan = planCodexSpawn("codex", ARGS, {
      platform: "win32",
      resolve: () => "C:\\tools\\codex.exe",
    });
    expect(plan).toEqual({ cmd: "C:\\tools\\codex.exe", args: ARGS, shell: false });
  });

  it("uses a shell only for a .cmd shim, with args that survive cmd + the shim", () => {
    const plan = planCodexSpawn("codex", ARGS, {
      platform: "win32",
      resolve: () => "C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\codex.cmd",
    });
    expect(plan.shell).toBe(true);
    expect(uncaret(plan.cmd)).toBe("C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\codex.cmd");
    // Two cmd passes (cmd /c, then the shim's %*) and then the runtime's argv parser.
    expect(plan.args.map((a) => msvcrtParseOne(uncaret(uncaret(a))))).toEqual(ARGS);
  });

  it("runs the bundled .js launcher with node and no shell on every platform", () => {
    const plan = planCodexSpawn("/x/codex.js", ARGS, { platform: "win32", execPath: "/node" });
    expect(plan).toEqual({ cmd: "/node", args: ["/x/codex.js", ...ARGS], shell: false });
  });

  it("spawns directly on POSIX", () => {
    expect(planCodexSpawn("codex", ARGS, { platform: "darwin" })).toEqual({ cmd: "codex", args: ARGS, shell: false });
  });

  it("quoteCmdArg round-trips quotes and trailing backslashes (non-batch)", () => {
    for (const raw of ['a "b" c', "C:\\dir\\", 'x\\"y', "100%", "a&b|c"]) {
      expect(msvcrtParseOne(uncaret(quoteCmdArg(raw, false)))).toBe(raw);
    }
  });

  it("resolveWindowsCommand walks PATH x PATHEXT", () => {
    const env = { PATH: "C:\\a;C:\\b", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    const hit = resolveWindowsCommand("codex", env, (p) => p === "C:\\b\\codex.cmd");
    expect(hit).toBe("C:\\b\\codex.cmd");
    expect(resolveWindowsCommand("codex", env, () => false)).toBeNull();
    expect(resolveWindowsCommand("C:\\x\\codex.exe", env, () => false)).toBe("C:\\x\\codex.exe");
  });
});
