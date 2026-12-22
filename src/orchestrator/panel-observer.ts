import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { UiBridge } from "../services/ui-bridge.js";
import { resolveToolSurfacePolicy, toolActionPolicyError, toolAllowed } from "../tools/tool-surface-filter.js";
import { buildPanelToolDefs, strictPanelSchema, type PanelToolCtx, type PanelToolDef, type ToolResult } from "./panel-tools.js";

export const PANEL_OBSERVER_PATH = "panel-agent-v1/orchestrator";
export const OBSERVER_INSTRUCTIONS =
  "Inspect one connected interactive ComfyUI canvas. Start with panel_graph_outline. " +
  "If no canvas is observed or the target is ambiguous, ask the operator to connect or choose a workflow. " +
  "Never substitute a headless workflow. This endpoint cannot edit or queue the graph.";

// Both lists are positive. Adding tools to the agent surface, or giving a read
// handler a new internal command, cannot silently expand this profile.
const v1 = new Map<string, readonly string[]>([
  ["panel_view_selected", ["graph_view_selected"]],
  ["panel_view_nodes_in_viewport", ["graph_view_nodes_in_viewport"]],
  ["panel_graph_outline", ["graph_outline"]],
  ["panel_query_graph", ["graph_query", "graph_get_object_info", "graph_serialize", "graph_get_state"]],
  ["panel_get_errors", ["graph_get_errors", "graph_get_object_info", "graph_query"]],
  ["panel_strip_workflow", ["graph_serialize", "graph_get_state", "graph_get_object_info"]],
  ["panel_ui_render", ["ui_render"]],
]);

function unavailable(status: "not_observed" | "ambiguous" | "target_changed"): ToolResult {
  const message = {
    not_observed: "Connect an interactive Agent Panel to observe the live canvas.",
    ambiguous: "Several interactive canvases are connected. Send a panel message from the intended canvas.",
    target_changed: "The canvas changed during this observation. No result is available for the original target.",
  }[status];
  const result = { status, message };
  return { isError: true, structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
}

async function observe(
  bridge: UiBridge,
  tool: PanelToolDef,
  allowed: readonly string[],
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = bridge.observeInteractiveCanvas();
  if (target.status !== "observed") return unavailable(target.status);
  const current = () => {
    const live = bridge.observeInteractiveCanvas();
    return live.status === "observed" && live.tabId === target.tabId && live.generation === target.generation;
  };
  const check = () => {
    if (!current()) throw new Error("The observer canvas changed");
  };
  const read = async (command: Record<string, unknown>, timeoutMs?: number) => {
    const cmd = command.cmd;
    if (typeof cmd !== "string" || !allowed.includes(cmd)) throw new Error("Command outside observer profile");
    check();
    const value = await bridge.send({ ...command, cmd }, {
      tabId: target.tabId, timeoutMs, maxReconnectRetries: 0, noMailbox: true, beforeDispatch: check,
    });
    check();
    return value;
  };

  // A call owns its target for all constituent reads. No agent session,
  // durable workflow pin, recovery permission or retry crosses this boundary.
  const ctx: PanelToolCtx = {
    tabId: target.tabId, bridge, observerRead: read,
    confirm: async () => "no",
    call: async (command, timeoutMs) => {
      try {
        const value = await read(command, timeoutMs);
        return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
      }
    },
  };
  try {
    const result = await tool.handler(args, ctx);
    return current() ? result : unavailable("target_changed");
  } catch (err) {
    if (!current()) return unavailable("target_changed");
    throw err;
  }
}

export function registerObserverTools(server: McpServer, bridge: UiBridge): void {
  const policy = resolveToolSurfacePolicy();
  let registered = false;
  for (const tool of buildPanelToolDefs()) {
    const allowed = v1.get(tool.name);
    if (!allowed || !toolAllowed(tool.name, policy)) continue;
    // The general strip tool also accepts files, packs and inline workflows.
    // Only its live-canvas form belongs on this route.
    const liveStrip = tool.name === "panel_strip_workflow";
    const definition = {
      description: liveStrip ? "Inspect a flattened copy of the currently observed live workflow." : tool.description,
      inputSchema: strictPanelSchema(liveStrip ? {} : tool.schema),
      annotations: { readOnlyHint: tool.name !== "panel_ui_render", destructiveHint: false },
    };
    const handler = async (args: Record<string, unknown>) => {
      const denied = toolActionPolicyError(tool.name, args, policy);
      if (denied) return denied;
      const done = bridge.stopAdmission?.begin();
      try {
        return await observe(bridge, tool, allowed, liveStrip ? {} : args);
      } finally {
        done?.();
      }
    };
    server.registerTool(tool.name, definition, handler as never);
    registered = true;
  }
  // The SDK installs these handlers lazily on first registration. A policy
  // withholding the entire profile must still give clients a valid empty list.
  if (!registered) {
    server.server.registerCapabilities({ tools: {} });
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    server.server.setRequestHandler(CallToolRequestSchema, async () => ({
      isError: true, content: [{ type: "text", text: "Tool not found in the configured observer profile." }],
    }));
  }
}
