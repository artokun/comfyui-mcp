/**
 * The human-facing side of a stale panel launcher.
 *
 * Kept out of panel-launcher.ts on purpose: that file is copied verbatim to
 * ~/.comfyui-mcp/launcher/broker.mjs and may import nothing but Node built-ins,
 * so it cannot reach the translation catalog.
 */
import { tr } from "../i18n/index.js";
import {
  capPanelLauncherLogs,
  inspectPanelLauncherInstall,
  type InstallLauncherOptions,
  type PanelLauncherInstallState,
} from "./panel-launcher.js";

/**
 * One line for a login service that is registered but cannot start, or null.
 *
 * It names what is missing and both ways out, and takes neither: whether to
 * repair or remove a launcher is the user's decision.
 */
export function panelLauncherStaleNotice(
  state: Pick<PanelLauncherInstallState, "problem" | "registration" | "missing">,
): string | null {
  if (!state.problem) return null;
  return tr(
    "cli.launcher_stale",
    "ComfyUI MCP panel launcher: the login service is registered ({service}) but {missing} is missing, so it cannot start. Repair it with `comfyui-mcp launcher install` or remove it with `comfyui-mcp launcher uninstall`.",
    { service: state.registration ?? "", missing: state.missing ?? "" },
  );
}

export type StaleLauncherCheckOptions = Pick<
  InstallLauncherOptions,
  "home" | "platform" | "exec" | "appData"
> & {
  /** Where the line goes; `connect` passes stderr. */
  write?: (line: string) => void;
};

/**
 * The `connect` start-up check. Returns the notice it wrote, or null.
 *
 * `connect` works without the launcher, and a broken login service fails where
 * nobody is watching, so this is the one place a user is certain to see it.
 * It reports; it never repairs or removes the install. The only thing it
 * changes on disk is the size of the service's own log: a registration written
 * before the service limited itself can still be appending on every respawn,
 * and that file has to stay bounded until the user acts on the notice.
 */
export function warnIfPanelLauncherStale(options: StaleLauncherCheckOptions = {}): string | null {
  try {
    const notice = panelLauncherStaleNotice(inspectPanelLauncherInstall(options));
    if (!notice) return null;
    (options.write ?? ((line: string) => void process.stderr.write(line)))(`\n ${notice}\n\n`);
    capPanelLauncherLogs(options.home);
    return notice;
  } catch {
    // Diagnostics must never stop the orchestrator from starting.
    return null;
  }
}
