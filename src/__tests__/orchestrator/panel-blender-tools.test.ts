import { describe, expect, it } from "vitest";
import {
  buildPanelToolDefs,
  makePanelToolCtx,
  type PanelToolCtx,
} from "../../orchestrator/panel-tools.js";
import { WorkflowTargetStore } from "../../services/workflow-target-store.js";

function defByName(name: string) {
  const def = buildPanelToolDefs().find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found in buildPanelToolDefs()`);
  return def;
}

function fakeBridge(
  tabs: Array<{ id: string; headless: boolean }>,
  reply: (cmd: Record<string, unknown>) => unknown,
) {
  const sent: Array<{ cmd: Record<string, unknown>; tabId?: string; maxReconnectRetries?: number }> = [];
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const bridge = {
    send: async (cmd: Record<string, unknown>, opts?: { tabId?: string; maxReconnectRetries?: number }) => {
      sent.push({ cmd, tabId: opts?.tabId, maxReconnectRetries: opts?.maxReconnectRetries });
      return reply(cmd);
    },
    push: () => 1,
    isHeadless: (id: string) => byId.get(id)?.headless === true,
    canReach: (id: string) => byId.has(id),
    tabs: () => tabs.map((t) => ({ tab_id: t.id, title: t.id, connected_at: 0 })),
    resolveActiveTabId: () => tabs[0].id,
  } as unknown as PanelToolCtx["bridge"];
  return { bridge, sent };
}

describe("Blender tab tools", () => {
  it("registers the five Blender tools", () => {
    const names = buildPanelToolDefs().map((d) => d.name);
    for (const n of ["panel_open_blender", "panel_close_blender", "panel_blender_exec", "panel_blender_look", "panel_blender_select"]) {
      expect(names).toContain(n);
    }
  });

  it("panel_blender_exec returns the state as JSON and the picture as an IMAGE, one shot", async () => {
    const { bridge, sent } = fakeBridge([{ id: "desktop", headless: false }], () => ({
      ok: true,
      printed: "added 5",
      scene: { count: 5 },
      image: "AAAA",
      mimeType: "image/jpeg",
    }));
    const ctx = makePanelToolCtx(bridge, "desktop", new WorkflowTargetStore());
    const res = await defByName("panel_blender_exec").handler({ code: "print(1)" }, ctx);
    expect(res.isError).toBeFalsy();
    expect(sent).toEqual([
      { cmd: { cmd: "blender_exec", code: "print(1)", look: true }, tabId: "desktop", maxReconnectRetries: 0 },
    ]);
    const state = JSON.parse((res.content[0] as { text: string }).text);
    expect(state).toEqual({ ok: true, printed: "added 5", scene: { count: 5 } });
    expect(res.content[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/jpeg" });
  });

  it("returns the panel's error as a tool error", async () => {
    const { bridge } = fakeBridge([{ id: "desktop", headless: false }], () => ({ ok: false, error: "ReferenceError: foo is not defined" }));
    const ctx = makePanelToolCtx(bridge, "desktop", new WorkflowTargetStore());
    const res = await defByName("panel_blender_exec").handler({ code: "foo" }, ctx);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("ReferenceError: foo is not defined");
  });

  it("names an outdated panel when it replies with nothing", async () => {
    const { bridge } = fakeBridge([{ id: "desktop", headless: false }], () => undefined);
    const ctx = makePanelToolCtx(bridge, "desktop", new WorkflowTargetStore());
    const res = await defByName("panel_blender_look").handler({}, ctx);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/update the comfyui-mcp-panel pack/);
  });

  it("redirects a headless-bound session onto the desktop canvas (#624)", async () => {
    const { bridge, sent } = fakeBridge(
      [
        { id: "mobile", headless: true },
        { id: "desktop", headless: false },
      ],
      () => ({ ok: true, scene: { count: 0 } }),
    );
    const ctx = makePanelToolCtx(bridge, "mobile", new WorkflowTargetStore());
    const res = await defByName("panel_open_blender").handler({}, ctx);
    expect(res.isError).toBeFalsy();
    expect(sent.at(-1)).toMatchObject({ cmd: { cmd: "blender_open" }, tabId: "desktop" });
    expect(res.content).toHaveLength(1);
  });
});
