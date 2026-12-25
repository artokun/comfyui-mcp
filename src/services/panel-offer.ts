import { isNewer } from "./self-update.js";

/** What the Comfy Registry gives Manager for a plain update. */
export interface OfferedPanel {
  version: string;
  flagged: boolean;
}

/** Undefined when the registry didn't say. */
export async function readOfferedPanel(): Promise<OfferedPanel | undefined> {
  try {
    const res = await fetch("https://api.comfy.org/nodes/comfyui-agent-panel/install", { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return undefined;
    const { version, status } = (await res.json()) as { version?: unknown; status?: unknown };
    return typeof version === "string" ? { version, flagged: status === "NodeVersionStatusFlagged" } : undefined;
  } catch {
    return undefined;
  }
}

/** The order would have put an older panel in place, so it wasn't sent. */
export class OlderPanelOfferedError extends Error {
  constructor(offered: string, installed: string) {
    super(
      `The panel update was not ordered: the Comfy Registry offers version ${offered} at the moment, and the installed ` +
        `version ${installed} is newer. Nothing was changed.`,
    );
    this.name = "OlderPanelOfferedError";
  }
}

/** Throws when the version on offer is known to be older than the installed one. */
export function assertNotOlder(offered: string | undefined, installed: string | undefined): void {
  if (offered && installed && isNewer(installed, offered)) throw new OlderPanelOfferedError(offered, installed);
}
