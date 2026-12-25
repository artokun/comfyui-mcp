// The healer with the real Manager client in between, against a simulated Manager 4.7.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BASE = "https://pod.example";

vi.mock("../../config.js", async () => ({
  ...(await vi.importActual<typeof import("../../config.js")>("../../config.js")),
  getComfyUIBaseUrl: () => "https://pod.example",
  getComfyUIAuthHeaders: () => ({}),
  isRemoteMode: () => true,
}));
vi.mock("../../services/panel-pin-guard.js", async () => ({
  ...(await vi.importActual<typeof import("../../services/panel-pin-guard.js")>("../../services/panel-pin-guard.js")),
  withPanelPinGuard: (_op: string, _id: string, run: () => unknown) => run(),
}));

import { isOutdatedComfyUIRefusal, resetManagerApiCacheForTests, setQueueTimingForTests, updateCustomNode } from "../../services/node-management.js";
import { createPanelHealer } from "../../services/panel-remote-heal.js";

interface Task { ui_id: string; kind: string; params: Record<string, unknown> }

/** Manager 4.7 with the panel installed as `pack`. */
function manager(pack: Record<string, unknown>, result: (task: Task) => string) {
  const tasks: Task[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    switch (url.pathname) {
      case "/comfyui_mcp_panel/version":
        return json({ version: "1.1.0" });
      case "/v2/manager/queue/status":
        return json({ is_processing: false, total_count: 0, done_count: tasks.length, in_progress_count: 0, pending_count: 0 });
      case "/v2/manager/is_legacy_manager_ui":
        return json({ is_legacy_manager_ui: false });
      case "/v2/manager/version":
        return new Response("V4.7");
      case "/v2/manager/queue/task":
        tasks.push(JSON.parse(String(init?.body)) as Task);
        return new Response(null, { status: 200 });
      case "/v2/manager/queue/start":
        return new Response(null, { status: 200 });
      case "/v2/customnode/installed":
        return json({ "comfyui-mcp-panel": { enabled: true, ...pack } });
      case "/v2/manager/queue/history": {
        const task = tasks.find((t) => t.ui_id === url.searchParams.get("ui_id"));
        const said = task && result(task);
        return json({ history: task ? { ui_id: task.ui_id, kind: task.kind, result: said, status: { status_str: said === "success" ? "success" : "error" } } : {} });
      }
      default:
        return json({}, 404);
    }
  });
  return tasks;
}

async function heal() {
  let at = 0;
  const restart = vi.fn(async () => undefined);
  const say = vi.fn((_line: string) => true);
  const log: string[] = [];
  await createPanelHealer({
    target: () => ({ base: BASE, holds: () => true }),
    disabled: () => false,
    availableVersion: async () => "1.2.2",
    restartedFor: () => undefined,
    noteRestart: () => {},
    idle: async () => true,
    restart,
    now: () => at,
    sleep: async (ms) => void (at += ms),
    tell: (line) => void log.push(line),
  })({ tabId: "t", panelVersion: "1.1.0", canProve: false, origin: BASE, here: () => true, hold: () => {}, reload: async () => true, say } as never);
  return { restart, said: say.mock.calls.map(([line]) => line), log, tookMs: at };
}

const GIT = { ver: "0c174590aa00bb11cc22dd33ee44ff5566778899", cnr_id: "comfyui-agent-panel", aux_id: "artokun/comfyui-mcp-panel" };

describe("the panel update against Manager 4.7", () => {
  beforeEach(() => {
    resetManagerApiCacheForTests();
    setQueueTimingForTests({ pollIntervalMs: 1, startupGraceMs: 0 } as never);
  });
  afterEach(() => void vi.unstubAllGlobals());

  it("says what to do at once when the panel is on a branch without a remote", async () => {
    const tasks = manager(GIT, () => "Not updatable branch: my-work");
    const { restart, said, log, tookMs } = await heal();
    expect(tasks.map((t) => t.kind)).toEqual(["update"]);
    expect(tookMs).toBeLessThan(10_000);
    expect(restart).not.toHaveBeenCalled();
    expect(said).toEqual([expect.stringMatching(/If you use git, leave the folder.*Move the panel's folder out of custom_nodes to another place/)]);
    expect(said[0]).not.toMatch(/reinstall|my-work/);
    expect(log).toEqual([expect.stringMatching(/Not updatable branch: my-work/)]);
  });

  const REGISTRY = { ver: "1.1.0", cnr_id: "comfyui-agent-panel", aux_id: null };

  it("restarts for an install that Manager says went through", async () => {
    const tasks = manager(REGISTRY, () => "success");
    const { restart } = await heal();
    expect(tasks.map((t) => t.kind)).toEqual(["install"]);
    expect(restart).toHaveBeenCalledOnce();
  });

  it("does not take an update as done when Manager's result can't be read", async () => {
    const tasks = manager(REGISTRY, () => "");
    const { restart, said, log } = await heal();
    expect(tasks.map((t) => t.kind)).toEqual(["install"]);
    expect(restart).not.toHaveBeenCalled();
    expect(said).toEqual([expect.stringMatching(/could not be updated automatically/)]);
    expect(log).toEqual([expect.stringMatching(/its result could not be read/)]);
  });

  it.each([
    "failed",
    "This action is not allowed by the current security configuration. See the terminal for details.",
    "Installation blocked by security policy",
  ])("sends nothing more after Manager refused the install: %s", async (answer) => {
    const tasks = manager(REGISTRY, () => answer);
    const { restart, said, tookMs } = await heal();
    expect(tasks.map((t) => t.kind)).toEqual(["install"]);
    expect(restart).not.toHaveBeenCalled();
    expect(tookMs).toBeLessThan(10_000);
    expect(said).toEqual([expect.stringMatching(/security level of ComfyUI Manager/)]);
  });

  it("keeps the answer of a Manager that finds ComfyUI too old, given when its list is read", async () => {
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));
      if (pathname === "/comfyui_mcp_panel/version") return new Response("", { status: 404 });
      if (pathname === "/manager/version") return new Response("V3.46");
      if (pathname === "/manager/queue/status") return new Response('{"total_count":0,"done_count":0,"in_progress_count":0,"is_processing":false}');
      return pathname.startsWith("/v2/") ? new Response("", { status: 404 }) : new Response('{"error": "comfyui_outdated"}', { status: 403 });
    });
    const err = await updateCustomNode({ id: "comfyui-agent-panel" }).catch((e: unknown) => e);
    expect(isOutdatedComfyUIRefusal(err)).toBe(true);
    const { restart, said, tookMs } = await heal();
    expect(restart).not.toHaveBeenCalled();
    expect(tookMs).toBeLessThan(10_000);
    expect(said).toEqual([expect.stringMatching(/needs to update ComfyUI first/)]);
    expect(said[0]).not.toMatch(/security level/);
  });
});
