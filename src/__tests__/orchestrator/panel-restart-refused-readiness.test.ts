// #2897 — a REFUSED panel_restart_comfyui reported ready:true / graph_tools_ready:true
// while the tab's ComfyUI backend socket was still "reconnecting". The very next
// panel_graph_outline said mutations_ready:false and panel_set_workflow_target
// refused with reconnect-not-ready. `tabCanMutateGraph` is a panel CAPABILITY check;
// it never looked at whether the backend connection was up. The refusal now proves
// readiness with the same read-only workflow_list probe the rebind uses.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../comfyui/client.js", () => ({
  getObjectInfo: vi.fn(),
  backfillObjectInfo: vi.fn(),
  resetClient: vi.fn(),
  resetObjectInfoCache: vi.fn(),
}));

const { buildPanelToolDefs, __panelToolsTestHooks } = await import(
  "../../orchestrator/panel-tools.js"
);
import { attachWorkflowListReadiness } from "../../services/panel-workflow-readiness.js";
import { __processControlTestHooks } from "../../services/process-control.js";
import type { PanelToolCtx, ToolResult } from "../../orchestrator/panel-tools.js";

const text = (res: ToolResult): string =>
  res.content.find((c) => c.type === "text")!.text as string;
const parse = (res: ToolResult): Record<string, unknown> => JSON.parse(text(res));

type Probe = "ok" | "reconnecting" | "silent";

function makeCtx(probe: Probe): { ctx: PanelToolCtx; sends: Array<Record<string, unknown>> } {
  const sends: Array<Record<string, unknown>> = [];
  const bridge = {
    send: async (cmd: Record<string, unknown>) => {
      sends.push(cmd);
      if (cmd.cmd === "workflow_list") {
        if (probe === "reconnecting") {
          throw attachWorkflowListReadiness(
            new Error("workflow_list: reconnect-not-ready (backend socket reconnecting)"),
            { code: "reconnect-not-ready", ready: false, applied: false, stage: "pre-probe", retryable: true },
          );
        }
        if (probe === "silent") throw new Error('panel tab bound-ta did not reply to "workflow_list"');
        return { workflows: [], active: { path: "a.json" } };
      }
      if (cmd.cmd === "comfy_reboot") return { rebooting: true };
      return {};
    },
    // A `localhost` handshake origin against a 127.0.0.1 boot base: the identity
    // gate refuses (panel#1546) before any card, with the tab still bound.
    tabOrigin: () => "http://localhost:8188",
    tabServerOrigin: () => "http://localhost:8188",
    tabIsLocal: () => true,
    canReach: () => true,
  } as unknown as PanelToolCtx["bridge"];
  const ctx = {
    call: async () => {
      throw new Error("ctx.call must not be used by the restart handler");
    },
    confirm: async () => "yes",
    ensureReachable: () => {},
    bridge,
    tabId: "bound-tab",
    panelConnectionIdentity: () => ({ generation: 1, tabSessionId: "browser-tab-a" }),
    awaitPostRestartReachable: async () => true,
    // The panel CAN enforce the fence — the capability the old code relied on.
    tabCanMutateGraph: () => true,
  } as unknown as PanelToolCtx;
  return { ctx, sends };
}

const restartTool = () => buildPanelToolDefs().find((d) => d.name === "panel_restart_comfyui")!;

beforeEach(() => {
  __panelToolsTestHooks.setPanelRebootTiming({ settleMs: 0, budgetMs: 60, intervalMs: 5, probeTimeoutMs: 10 });
  __panelToolsTestHooks.setDeclineProbeTiming({ windowMs: 20, intervalMs: 5, probeTimeoutMs: 5 });
  __panelToolsTestHooks.setLocalRestartPreflight(async () => ({ ok: true }));
  __processControlTestHooks.reset();
});

afterEach(() => {
  __panelToolsTestHooks.setPanelRebootTiming(null);
  __panelToolsTestHooks.setHealthProbe(null);
  __panelToolsTestHooks.setLocalRestartPreflight(null);
  __panelToolsTestHooks.setDeclineProbeTiming(null);
  __processControlTestHooks.reset();
});

describe("#2897 a refused restart reports backend readiness, not panel capability", () => {
  it("REPRO: backend socket reconnecting → ready and graph_tools_ready are false", async () => {
    const { ctx, sends } = makeCtx("reconnecting");
    const body = parse(await restartTool().handler({}, ctx));

    expect(body.refused).toBe(true);
    expect(body.rebooting).toBe(false);
    expect(sends.some((c) => c.cmd === "comfy_reboot")).toBe(false);
    expect(body.ready).toBe(false);
    expect(body.graph_tools_ready).toBe(false);
    // The tab answering is a separate fact from the backend being ready.
    expect(body.panel_tab_reconnected).toBe(true);
    expect(body.backend_socket_ready).toBe(false);
    expect(body.graph_tools_readiness).toMatchObject({ code: "reconnect-not-ready", retryable: true });
    expect(String(body.note)).toMatch(/reconnect-not-ready/);
  });

  it("an unanswered probe proves nothing → not reported ready", async () => {
    const { ctx } = makeCtx("silent");
    const body = parse(await restartTool().handler({}, ctx));
    expect(body.refused).toBe(true);
    expect(body.graph_tools_ready).toBe(false);
    expect(body.backend_socket_ready).toBe("unknown");
    expect(body.graph_tools_readiness).toBeUndefined();
  });

  it("a proven-ready backend still reports ready (the #1819 contract holds)", async () => {
    const { ctx, sends } = makeCtx("ok");
    const body = parse(await restartTool().handler({}, ctx));
    expect(body.refused).toBe(true);
    expect(body.ready).toBe(true);
    expect(body.graph_tools_ready).toBe(true);
    expect(body.backend_socket_ready).toBe(true);
    // The probe is read-only; nothing else was sent.
    expect(sends).toEqual([{ cmd: "workflow_list" }]);
  });
});
