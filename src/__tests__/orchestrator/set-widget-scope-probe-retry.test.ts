// #2942 — panel_set_widget's promoted-target preflight probes the node's scope
// with ONE graph_query, retries off. On a busy bridge (a long render holding the
// panel) that one probe can miss transiently; scope:null then skipped the ordinary
// root fast path and fell into graph_get_subgraph, which on the same busy bridge
// was indeterminate too, so an ordinary root node was refused as an "unresolved
// promoted container" and no graph_set_widget was dispatched.
//
// The initial probe now gets the same single re-read every later branch already
// has. A second miss stays fail-closed.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  __resetStaleSubgraphMappingForTest,
  buildPanelToolDefs,
  makePanelToolCtx,
  type PanelToolCtx,
  type ToolResult,
} from "../../orchestrator/panel-tools.js";
import { QueueMonitor } from "../../services/queue-monitor.js";
import { WorkflowTargetStore } from "../../services/workflow-target-store.js";

const TAB = "wf:2942-root";
const NODE_ID = 31;
const ROOT_GRAPH_IDENTITY = "graph:2942-root";
const WORKFLOW_UUID = "29420000-0000-4000-8000-000000000031";
const NODE_IDENTITY = "node-incarnation:31:save";

type QMPriv = {
  url: string | null;
  stopped: boolean;
  selfQueuedIds: Set<string>;
  lastSelfQueueTs: number | null;
  state: {
    connected: boolean;
    runningPromptId: string | null;
    pendingPromptIds: string[];
    currentNode: string | null;
    queueRemaining: number;
    lastServerAliveTs: number | null;
    lastFrameTs: number | null;
  };
};
const qm = QueueMonitor as QMPriv;

function defByName(name: string) {
  const def = buildPanelToolDefs().find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

const textOf = (result: ToolResult): string =>
  result.content.map((block) => (block as { text?: string }).text ?? "").join(" ");

beforeEach(() => {
  __resetStaleSubgraphMappingForTest();
  qm.url = "http://127.0.0.1:9999";
  qm.stopped = false;
  qm.selfQueuedIds.clear();
  qm.lastSelfQueueTs = null;
  qm.state.connected = true;
  qm.state.runningPromptId = null;
  qm.state.pendingPromptIds = [];
  qm.state.currentNode = null;
  qm.state.queueRemaining = 0;
  qm.state.lastServerAliveTs = Date.now();
  qm.state.lastFrameTs = Date.now();
});

afterEach(() => {
  __resetStaleSubgraphMappingForTest();
  qm.stopped = true;
  qm.url = null;
});

/** `queryMisses` graph_query calls fail transiently before the panel answers. */
function makeBusyBridge(queryMisses: number) {
  const calls: Array<Record<string, unknown>> = [];
  let misses = queryMisses;
  const viewing = { scope: "root" as const, workflow_uuid: WORKFLOW_UUID, graph_identity: ROOT_GRAPH_IDENTITY };
  const bridge = {
    send: async (cmd: Record<string, unknown>) => {
      calls.push({ ...cmd });
      if (cmd.cmd === "graph_query") {
        if (misses > 0) {
          misses -= 1;
          throw new Error(`panel tab ${TAB} did not reply to "graph_query" within 6000 ms`);
        }
        return {
          viewing,
          nodes: [
            {
              id: NODE_ID,
              type: "SaveImage",
              is_subgraph: false,
              node_identity: NODE_IDENTITY,
              widgets: { filename_prefix: "old" },
            },
          ],
        };
      }
      // The same busy bridge leaves the subgraph read indeterminate as well.
      if (cmd.cmd === "graph_get_subgraph") {
        throw new Error(`panel tab ${TAB} did not reply to "graph_get_subgraph" within 6000 ms`);
      }
      if (cmd.cmd === "graph_set_widget") {
        return { set: { node_id: cmd.node_id, widget: cmd.widget, previous: "old", value: cmd.value } };
      }
      return { ok: true };
    },
    push: () => 1,
    canReach: () => true,
    isHeadless: () => false,
    tabs: () => [{ tab_id: TAB, title: "wf", connected_at: 0 }],
    resolveActiveTabId: () => TAB,
    tabCanMutateGraph: () => true,
    tabGraphMutationCapability: () => ({ known: true, canMutate: true }),
    tabConnectionIdentity: () => ({ generation: 1, tabSessionId: "browser-tab-2942" }),
    tabExpectedNodeTypeFenceCapability: () => true,
    tabExpectedNodeIdentityFenceCapability: () => true,
    tabExpectedScopeGraphIdentityFenceCapability: () => true,
    tabPromotedTerminalWitnessCapability: () => true,
    tabPromotedParentRailFenceCapability: () => true,
    tabReceiverResolvable: () => true,
    workflowUuidFor: () => ({ known: true, uuid: WORKFLOW_UUID }),
    refreshWorkflowUuid: () => true,
    corroborateTabStamp: () => true,
    promotedScopeFor: () => ({
      known: true as const,
      scope: "root" as const,
      ownerNodeId: null,
      workflowUuid: WORKFLOW_UUID,
      graphIdentity: ROOT_GRAPH_IDENTITY,
    }),
  } as PanelToolCtx["bridge"];
  return { bridge, calls };
}

const setPrefix = (ctx: PanelToolCtx) =>
  defByName("panel_set_widget").handler(
    { node_id: NODE_ID, widget: "filename_prefix", value: "render" } as never,
    ctx,
  );

describe("#2942 a transient scope-probe miss does not misclassify a root node", () => {
  it("REPRO: one busy-bridge graph_query miss → re-probe → ordinary write dispatched", async () => {
    const harness = makeBusyBridge(1);
    const ctx = makePanelToolCtx(harness.bridge, TAB, new WorkflowTargetStore());

    const res = await setPrefix(ctx);

    expect(res.isError, textOf(res)).toBeFalsy();
    expect(textOf(res)).not.toMatch(/promoted container/);
    expect(harness.calls.filter((c) => c.cmd === "graph_get_subgraph")).toHaveLength(0);
    expect(harness.calls.filter((c) => c.cmd === "graph_set_widget")).toHaveLength(1);
  });

  it("a second miss stays fail-closed — nothing is written", async () => {
    const harness = makeBusyBridge(2);
    const ctx = makePanelToolCtx(harness.bridge, TAB, new WorkflowTargetStore());

    const res = await setPrefix(ctx);

    expect(res.isError).toBe(true);
    expect(harness.calls.filter((c) => c.cmd === "graph_set_widget")).toHaveLength(0);
  });
});
