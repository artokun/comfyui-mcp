import { PROOF_PANEL_VERSION } from "./bridge-pairing.js";
import { isNewer } from "./self-update.js";

let newest = PROOF_PANEL_VERSION;

/** Remembers the newest panel the Comfy Registry has offered, so that texts name it. */
export function noteNewestPanel(version: string): void {
  if (isNewer(version, newest)) newest = version;
}

export function newestPanel(): string {
  return newest;
}

/** The step in ComfyUI-Manager. The Install button on the card itself can take an old version, and
 *  ComfyUI's versions differ in which entry they call "Latest". */
export function chooseVersionStep(atLeast = newest): string {
  return (
    `Click the version number on its card, choose ${atLeast} or newer (go by the number), ` +
    `scroll down in that list and press the Install button there`
  );
}

/** For tool answers that ask to update the panel on ComfyUI's own computer. The caller goes on
 *  with the restart. */
export function updateInManager(atLeast?: string): string {
  return (
    `update the ComfyUI-MCP panel in ComfyUI-Manager: search for "comfyui-agent-panel". ` +
    chooseVersionStep(atLeast)
  );
}
