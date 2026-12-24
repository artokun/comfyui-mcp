/**
 * #1963 — periodic panel version check, with APPLY gated the same way as the
 * orchestrator self-update.
 *
 * Hello-time panel-sync is a FLOOR check (the minimum this orchestrator
 * needs). Most panel fixes never raise that floor, so a pack three versions
 * behind still reads "healthy". This path asks the published pyproject for
 * the newest panel, which is a few KB and safe on a metered link, and only
 * runs the verified `runPanelAction("update")` when the caller says APPLY.
 *
 * Pin / dev-symlink / auto-install-off / remote still refuse to touch the
 * pack. A failed latest-version probe never applies — we do not churn nightly
 * just because GitHub did not answer.
 */

import { parsePyproject } from "./node-authoring.js";
import {
  isPanelAutoInstallDisabled,
  PANEL_REGISTRY_ID,
  PanelUpdateRefusedError,
  panelStatus,
  runPanelAction,
  type PanelStatus,
} from "./panel-installer.js";
import type { PanelNews } from "./panel-refusals.js";
import { isNewer } from "./self-update.js";
import { unreachableHostMessage } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { deferredAutoUpdateNote } from "./auto-update-gate.js";

/** Raw pyproject — the pack's published version, not GitHub Releases (those lag). */
export const PANEL_PYPROJECT_RAW_URL =
  "https://raw.githubusercontent.com/artokun/comfyui-mcp-panel/main/pyproject.toml";

const LATEST_TIMEOUT_MS = 5_000;

export type PanelAutoUpdateAction =
  | "up-to-date"
  | "deferred"
  | "updated"
  /** ComfyUI-Manager installs it when ComfyUI starts next. */
  | "prepared"
  /** ComfyUI-Manager doesn't allow it, or didn't install what it had prepared. */
  | "refused"
  | "skipped-disabled"
  | "skipped-dev"
  | "skipped-pin"
  | "unavailable";

export interface PanelAutoUpdateResult {
  action: PanelAutoUpdateAction;
  from?: string;
  to?: string;
  note?: string;
  /** ComfyUI Manager pulled a git copy; see gitCopyNote(). */
  gitCopy?: boolean;
  /** For the person, with "prepared" and "refused". */
  news?: PanelNews;
}

export interface PanelAutoUpdateDeps {
  env: () => NodeJS.ProcessEnv;
  panelStatus: () => Promise<PanelStatus>;
  latestVersion: () => Promise<string | undefined>;
  updatePanel: () => Promise<{ installedVersion?: string; gitCopy?: boolean; prepared?: PanelNews }>;
}

async function defaultLatestVersion(): Promise<string | undefined> {
  return getLatestPublishedPanelVersion();
}

const defaultDeps: PanelAutoUpdateDeps = {
  env: () => process.env,
  panelStatus: () => panelStatus(),
  latestVersion: defaultLatestVersion,
  updatePanel: async () => {
    const { result, prepared } = await runPanelAction("update", undefined, { automatic: true });
    const after = await panelStatus();
    return { installedVersion: after.installedVersion, gitCopy: result.gitCheckout, prepared };
  },
};

/**
 * Published panel version from the pack's pyproject on main. Never throws.
 * Refuses a body that is not this pack — a hijacked / wrong-repo response
 * must not become "latest".
 */
export async function getLatestPublishedPanelVersion(
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  let res: Response;
  try {
    res = await fetchImpl(PANEL_PYPROJECT_RAW_URL, {
      signal: AbortSignal.timeout(LATEST_TIMEOUT_MS),
      headers: { accept: "text/plain" },
    });
  } catch (err) {
    logger.debug(
      `[panel-auto-update] latest-version probe unreachable: ${
        unreachableHostMessage(err, PANEL_PYPROJECT_RAW_URL, "the panel version check").message
      }`,
    );
    return undefined;
  }
  if (!res.ok) {
    logger.debug(
      `[panel-auto-update] latest-version probe HTTP ${res.status} (host answered)`,
    );
    return undefined;
  }
  try {
    const toml = await res.text();
    const parsed = parsePyproject(toml);
    if (parsed.projectName !== PANEL_REGISTRY_ID) return undefined;
    const v = parsed.version?.trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

/**
 * One periodic tick: CHECK always (when we can), APPLY only when `apply` is
 * true. The caller owns the transport gate — this function must not re-derive
 * it, or the two will drift.
 */
export async function tickPanelAutoUpdate(
  opts: { apply: boolean; deps?: Partial<PanelAutoUpdateDeps> } = { apply: true },
): Promise<PanelAutoUpdateResult> {
  const deps: PanelAutoUpdateDeps = { ...defaultDeps, ...opts.deps };
  try {
    if (isPanelAutoInstallDisabled(deps.env())) {
      return { action: "skipped-disabled", note: "Panel auto-update disabled via COMFYUI_MCP_PANEL_AUTOINSTALL." };
    }

    const status = await deps.panelStatus();
    if (!status.applicable) {
      return { action: "unavailable", note: status.note || "Panel auto-update does not apply here." };
    }
    if (status.isDevSymlink) {
      return {
        action: "skipped-dev",
        from: status.installedVersion,
        note: "Dev symlink — panel auto-update will not modify it.",
      };
    }
    if (status.pin?.pinned) {
      return {
        action: "skipped-pin",
        from: status.installedVersion,
        note: "Panel is pinned — auto-update will not move it.",
      };
    }

    const latest = await deps.latestVersion();
    const current = status.installedVersion;
    if (!latest || !current) {
      return {
        action: "unavailable",
        from: current,
        to: latest,
        note: "Could not determine the latest published panel version. This is NOT evidence that you are up to date.",
      };
    }
    if (!isNewer(latest, current)) {
      return { action: "up-to-date", from: current, to: latest };
    }

    if (!opts.apply) {
      return {
        action: "deferred",
        from: current,
        to: latest,
        note: deferredAutoUpdateNote({ component: "panel", from: current, to: latest }),
      };
    }

    const after = await deps.updatePanel();
    if (after.prepared) return { action: "prepared", from: current, to: after.prepared.version, news: after.prepared };
    // A git copy can move without a new version number.
    const moved = after.installedVersion && after.installedVersion !== current ? ` ${current} → ${after.installedVersion}` : "";
    return {
      action: "updated",
      from: current,
      to: after.installedVersion ?? latest,
      note:
        `Updated ComfyUI-MCP panel${moved}. ` +
        `Restart ComfyUI to load it.`,
      ...(after.gitCopy ? { gitCopy: true } : {}),
    };
  } catch (err) {
    if (err instanceof PanelUpdateRefusedError) {
      logger.info(`[panel-auto-update] ${err.message}`);
      return { action: "refused", note: err.message, news: err.news };
    }
    logger.debug(
      `[panel-auto-update] tick failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {
      action: "unavailable",
      note: err instanceof Error ? err.message : String(err),
    };
  }
}
