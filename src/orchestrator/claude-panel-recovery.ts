import type {
  McpSdkServerConfigWithInstance,
  McpServerStatus,
  Options,
  Query,
} from "@anthropic-ai/claude-agent-sdk";

/** The factory reuses the original policy-filtered tool closures and live tab
 * binding, but never a transport another query may still have attached. */
export type PanelSdkServer = McpSdkServerConfigWithInstance & {
  rebindTab?: (tabId: string) => void;
  freshTransport?: () => McpSdkServerConfigWithInstance;
  panelToolCount?: number;
};

export const EMPTY_PANEL = "connected with zero tools";

/** Only a positive per-server inventory settles recovery of the live canvas.
 * A missing tools field is common on older CLIs. Never treat it as an outage. */
export function panelInventory(report: readonly McpServerStatus[]): number | undefined {
  const row = report.find((s) => s.name === "panel");
  if (row?.status !== "connected" || (row.source && row.source !== "sdk")) return;
  return Array.isArray(row.tools) ? row.tools.length : undefined;
}

/**
 * reconnectMcpServer("panel") rejects in-process servers (#1524, #2904).
 * setMcpServers replaces ALL in-process and previously dynamic registrations.
 * This is the only caller on this query. Keep process servers in the original
 * strict mcpServers option, never add them to that replacement set. Decline
 * if the host has another SDK server or an unexpected dynamic registration.
 */
export function canReplacePanel(
  servers: Options["mcpServers"],
  reported: readonly McpServerStatus[],
): boolean {
  if (Object.entries(servers ?? {}).some(([name, s]) => name !== "panel" && s.type === "sdk")) {
    return false;
  }
  return reported.every((row) => {
    if (row.name === "panel") return !row.source || row.source === "sdk";
    if (row.source === "sdk") return false;
    return row.source !== "dynamic" || Object.hasOwn(servers ?? {}, row.name);
  });
}

export async function replacePanel(
  q: Pick<Query, "setMcpServers">,
  create: () => McpSdkServerConfigWithInstance,
): Promise<void> {
  // Construct BEFORE detaching. A same-name update alone is a no-op in the
  // SDK. Even if the detach reply was lost, put the replacement back once.
  const panel = create();
  try {
    await q.setMcpServers({});
  } finally {
    const result = await q.setMcpServers({ panel });
    if (result.errors?.panel) throw new Error("SDK could not register the replacement panel server");
  }
}
