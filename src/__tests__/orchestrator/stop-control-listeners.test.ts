import { once } from "node:events";
import { createServer } from "node:net";
import WebSocket, { type WebSocketServer } from "ws";
import { describe, expect, it, vi } from "vitest";
import { UiBridge } from "../../services/ui-bridge.js";
import { startPanelMcpHttpServer } from "../../orchestrator/panel-mcp-http.js";
import { StopAdmission, createGuardedStop } from "../../orchestrator/stop-control.js";

describe("managed stop on live loopback listeners", () => {
  it("refuses during a bind, guards the teardown window, and releases both ports", async () => {
    const gate = new StopAdmission();
    const bridge = new UiBridge(0);
    bridge.stopAdmission = gate;
    bridge.onPanelMessage = () => {};
    bridge.start();
    expect(await bridge.whenReady()).toBe(true);
    const address = (bridge as unknown as { wss: WebSocketServer }).wss.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback port");
    const url = "ws://127.0.0.1:" + address.port;
    const panel = new WebSocket(url);
    const mcp = await startPanelMcpHttpServer(bridge, 0);
    const attempt = createGuardedStop({
      admission: gate,
      targetGeneration: () => 1,
      blockers: () => bridge.hasPendingWorkForStop() ? ["panel_work_pending"] : [],
      queue: async () => ({ queue_running: [], queue_pending: [] }),
      teardown: async () => {
        const rejected = new WebSocket(url);
        const [error] = await once(rejected, "error");
        expect(error.message).toContain("503");
        const response = await fetch(mcp.urlFor("new-tab"), { method: "POST", body: "{}" });
        expect(response.status).toBe(503);
        expect(bridge.tabs().length).toBe(1);
        await expect(bridge.send({ cmd: "graph_get" })).rejects.toThrow("stopping");
        await Promise.all([bridge.stop(), mcp.stop()]);
      },
    });
    try {
      if (panel.readyState === WebSocket.CONNECTING) await once(panel, "open");
      panel.send(JSON.stringify({ type: "hello", tab_id: "real-panel", title: "working" }));
      await vi.waitFor(() => expect(bridge.tabs().length).toBe(1));
      bridge.beginScopeRecovery("scope");
      expect(await attempt()).toEqual({ status: "refused", reasons: ["panel_work_pending"] });
      expect(panel.readyState).toBe(WebSocket.OPEN);
      bridge.endScopeRecovery("scope");
      bridge.armScopeRecoveryConsent("scope"); // permission for a future call, no request running
      const closed = once(panel, "close");
      expect(await attempt()).toEqual({ status: "stopped" });
      await closed;
      for (const port of [address.port, mcp.port]) {
        const server = createServer();
        server.listen(port, "127.0.0.1");
        await once(server, "listening");
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      panel.terminate();
      await Promise.allSettled([bridge.stop(), mcp.stop()]);
    }
  });
});
