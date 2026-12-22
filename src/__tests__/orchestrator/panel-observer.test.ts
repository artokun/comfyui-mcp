import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import WebSocket, { type WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PANEL_HANDSHAKE_INSTRUCTIONS } from "../../handshake-instructions.js";
import { StopAdmission, createGuardedStop } from "../../orchestrator/stop-control.js";
import { UiBridge } from "../../services/ui-bridge.js";
import { startPanelMcpHttpServer, type PanelMcpHttpServer } from "../../orchestrator/panel-mcp-http.js";

const tools = [
  "panel_get_errors", "panel_graph_outline", "panel_query_graph", "panel_strip_workflow",
  "panel_ui_render", "panel_view_nodes_in_viewport", "panel_view_selected",
];

describe("external panel observer v1 (#2736)", () => {
  let bridge: UiBridge;
  let server: PanelMcpHttpServer;
  const clients: Client[] = [];
  const sockets: WebSocket[] = [];
  const sent: Array<{ tab: string; cmd: string; rid: string }> = [];
  let hold = false;

  beforeEach(async () => {
    hold = false;
    sent.length = 0;
    bridge = new UiBridge(0);
    bridge.onPanelMessage = () => {};
    bridge.start();
    expect(await bridge.whenReady()).toBe(true);
    server = await startPanelMcpHttpServer(bridge, 0);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const socket of sockets.splice(0)) socket.terminate();
    await Promise.all(clients.splice(0).map(c => c.close()));
    await Promise.all([server.stop(), bridge.stop()]);
  });

  async function connect(url = server.observerUrl) {
    const client = new Client({ name: "observer-test", version: "1" });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(new URL(url));
    await client.connect(transport);
    return { client, id: transport.sessionId! };
  }

  async function tab(tabId: string, headless = false) {
    const address = (bridge as unknown as { wss: WebSocketServer }).wss.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    const socket = new WebSocket("ws://127.0.0.1:" + address.port);
    sockets.push(socket);
    await once(socket, "open");
    socket.on("message", bytes => {
      const frame = JSON.parse(bytes.toString());
      if (!frame.rid) return;
      sent.push({ tab: tabId, cmd: frame.cmd, rid: frame.rid });
      if (!hold) socket.send(JSON.stringify({
        rid: frame.rid, ok: true, result: { nodes: [{ id: 42, type: "Fixture" }], node_count: 1 },
      }));
    });
    socket.send(JSON.stringify({ type: "hello", tab_id: tabId, title: tabId, headless }));
    await vi.waitFor(() => expect(bridge.tabs().some(t => t.tab_id === tabId)).toBe(true));
    return socket;
  }

  async function raw(url: string, id?: string, name?: string, args: Record<string, unknown> = {}) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream", "content-type": "application/json",
        ...(id && { "mcp-session-id": id }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 721,
        ...(name ? { method: "tools/call", params: { name, arguments: args } } : { method: "tools/list" }),
      }),
    });
    const body = (await response.text()).trim();
    const data = body.split(/\r?\n/).find(line => line.startsWith("data:"));
    return { status: response.status, rpc: JSON.parse(data ? data.slice(5).trim() : body) };
  }

  it("registers only the seven reviewed tools and rejects raw calls without dispatch", async () => {
    await tab("canvas");
    const { client, id } = await connect();
    const listed = await client.listTools();
    expect(listed.tools.map(t => t.name).sort()).toEqual(tools);
    expect(client.getInstructions()).toContain("interactive");
    for (const name of ["panel_run", "panel_add_node", "panel_ui_update", "call_tool"]) {
      const { rpc } = await raw(server.observerUrl, id, name, { class_type: "KSampler" });
      expect(JSON.stringify(rpc)).toMatch(/not found|unknown tool/i);
    }
    expect(sent).toEqual([]);
    const visible = await client.callTool({ name: "panel_view_selected", arguments: {} });
    expect(visible.isError).not.toBe(true);
    expect(JSON.stringify(visible.content)).toContain("Fixture");
    expect(sent.map(f => f.cmd)).toEqual(["graph_view_selected"]);
  });

  it("only exposes the live workflow form of strip", async () => {
    await tab("canvas");
    const { client } = await connect();
    for (const args of [{ pack: "sample" }, { path: "example.json" }, { graph: {} }]) {
      const result = await client.callTool({ name: "panel_strip_workflow", arguments: args });
      expect(result.isError).toBe(true);
    }
    expect(sent).toEqual([]);
  });

  it("keeps operator allow and deny rules as an independent ceiling", async () => {
    vi.stubEnv("COMFYUI_MCP_TOOL_ALLOW", "panel_run,panel_graph_outline,panel_query_graph");
    vi.stubEnv("COMFYUI_MCP_TOOL_DENY", "panel_query_graph");
    const { client, id } = await connect();
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(["panel_graph_outline"]);
    for (const name of ["panel_query_graph", "panel_run"]) {
      expect(JSON.stringify((await raw(server.observerUrl, id, name)).rpc)).toMatch(/not found|unknown tool/i);
    }
  });

  it("lists zero tools under the safe preset unless the operator opts a read back in", async () => {
    vi.stubEnv("COMFYUI_MCP_TOOL_PRESET", "safe");
    const empty = await connect();
    expect((await empty.client.listTools()).tools).toEqual([]);
    const denied = await raw(server.observerUrl, empty.id, "panel_graph_outline");
    expect(JSON.stringify(denied.rpc)).toMatch(/not found|unknown tool/i);
    vi.stubEnv("COMFYUI_MCP_TOOL_ALLOW", "panel_graph_outline,panel_run");
    const narrow = await connect();
    expect((await narrow.client.listTools()).tools.map(t => t.name)).toEqual(["panel_graph_outline"]);
    expect((await empty.client.listTools()).tools).toEqual([]);
  });

  it("binds live cards to an interactive canvas and never queues an offline delivery", async () => {
    const { client } = await connect();
    const render = () => client.callTool({
      name: "panel_ui_render",
      arguments: { spec: { root: "title", components: [{ id: "title", type: "Text", text: "Summary" }] } },
    });
    await tab("headless", true);
    expect((await render()).structuredContent).toMatchObject({ status: "not_observed" });
    await expect(bridge.send({ cmd: "show_media" }, { tabId: "canvas", noMailbox: true })).rejects.toThrow();
    await tab("canvas");
    expect((await render()).isError).not.toBe(true);
    expect(sent.map(f => [f.tab, f.cmd])).toEqual([["canvas", "ui_render"]]);
  });

  it("scopes sessions to profile and target, preserving the full-control route", async () => {
    const observer = await connect();
    const full = await connect(server.urlFor("orchestrator"));
    expect(full.client.getInstructions()).toBe(PANEL_HANDSHAKE_INSTRUCTIONS);
    const url = server.urlFor("wf:workflows/a.json");
    const legacy = await connect(url);
    expect((await full.client.listTools()).tools.map(t => t.name)).toContain("panel_run");
    expect((await legacy.client.listTools()).tools.map(t => t.name)).toContain("panel_add_node");
    expect((await raw(server.observerUrl, full.id)).status).toBe(404);
    expect((await raw(server.urlFor("orchestrator"), observer.id)).status).toBe(404);
    expect((await raw(url, full.id)).status).toBe(404);
    expect((await raw(server.observerUrl, observer.id)).status).toBe(200);
    expect((await raw(url, legacy.id)).status).toBe(200);
  });

  it("never interprets an unknown profile or encoded alias as an agent route", async () => {
    for (const path of ["panel-agent-v2/orchestrator", "panel-agent-v1/wrong", "panel-agent-v1", "panel-agent-v1%2Forchestrator", "panel-agent-v1/%", "%2Fpanel-agent-v1%2Forchestrator"]) {
      const url = new URL("/" + path, server.observerUrl).href;
      expect((await raw(url)).status).toBe(404);
    }
  });

  it("refuses missing or ambiguous canvases without guessing from hello order", async () => {
    const { client } = await connect();
    const read = () => client.callTool({ name: "panel_view_selected", arguments: {} });
    expect((await read()).structuredContent).toMatchObject({ status: "not_observed" });
    await tab("phone", true);
    expect((await read()).structuredContent).toMatchObject({ status: "not_observed" });
    const first = await tab("one");
    await tab("two");
    expect((await read()).structuredContent).toMatchObject({ status: "ambiguous" });
    expect(sent).toEqual([]);
    first.send(JSON.stringify({ type: "user_message", text: "here" }));
    await vi.waitFor(() => expect(bridge.liveLastActiveTabId()).toBe("one"));
    expect((await read()).isError).not.toBe(true);
    expect(sent.map(f => f.tab)).toEqual(["one"]);
  });

  it("keeps a read in flight through HTTP disconnect and refuses a managed stop", async () => {
    const { id } = await connect();
    const socket = await tab("canvas");
    const admission = new StopAdmission();
    bridge.stopAdmission = admission;
    const stop = createGuardedStop({
      admission, blockers: () => [], targetGeneration: () => 1,
      queue: async () => ({ queue_running: [], queue_pending: [] }),
      teardown: async () => {},
    });
    hold = true;
    const controller = new AbortController();
    const reply = fetch(server.observerUrl, {
      method: "POST", signal: controller.signal,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": id },
      body: JSON.stringify({ jsonrpc: "2.0", id: 823, method: "tools/call",
        params: { name: "panel_view_selected", arguments: {} } }),
    }).then(r => r.text()).catch(() => {});
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    controller.abort();
    await reply;
    expect(await stop()).toEqual({ status: "refused", reasons: ["request_in_progress"] });
    socket.send(JSON.stringify({ rid: sent[0].rid, ok: true, result: { nodes: [] } }));
    await vi.waitFor(() => expect(admission.pending).toBe(false));
    expect(await stop()).toEqual({ status: "stopped" });
    expect((await raw(server.observerUrl, id)).status).toBe(503);
  });

  it("rejects a reply that spans a change in the selected canvas", async () => {
    const { client } = await connect();
    const socket = await tab("a");
    hold = true;
    const call = client.callTool({ name: "panel_view_selected", arguments: {} });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await tab("b");
    socket.send(JSON.stringify({ rid: sent[0].rid, ok: true, result: { nodes: ["obsolete"] } }));
    const result = await call;
    expect(result.structuredContent).toMatchObject({ status: "target_changed" });
    expect(JSON.stringify(result)).not.toContain("obsolete");
    expect(sent).toHaveLength(1);
  });

  it("does not park or replay reads after a drop, even if the tab reconnects", async () => {
    const { client } = await connect();
    const socket = await tab("a");
    hold = true;
    const call = client.callTool({ name: "panel_view_selected", arguments: {} });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    socket.terminate();
    const result = await call;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "target_changed" });
    await tab("a");
    hold = false;
    expect((await client.callTool({ name: "panel_view_selected", arguments: {} })).isError).not.toBe(true);
    expect(sent).toHaveLength(2);
  });
});
