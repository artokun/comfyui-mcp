import { bridgeTellsAboutLogin, mayCarry, onLoginHeldAtRedirect, originOf, podIdOf, readComfyuiLogin, startIsUnknown } from "./credential-addresses.js";
import { heldAtRedirectSay } from "./provider-keys.js";

/** Set for requests to ComfyUI. The Comfy API key travels with jobs only. */
const loginNames = () => readComfyuiLogin().names.filter((name) => name !== "COMFY_API_KEY");

/** A login for ComfyUI is set but isn't sent there: why, and what the user can do.
 *  Undefined when none is held back. */
export function heldLoginHint(): string | undefined {
  const { address } = readComfyuiLogin();
  const held = loginNames().filter((name) => !mayCarry(name, address));
  const to = originOf(address);
  if (!held.length || !to) return undefined;
  const at = `${to}${new URL(address).pathname.replace(/\/+$/, "")}`;
  return (
    `The login for ComfyUI is set (${held.join(", ")}) but isn't sent to ${to}, because ` +
    (startIsUnknown(to)
      ? "ComfyUI-MCP can't tell after its update whether it was started with this address. The user restarts ComfyUI-MCP once."
      : "this address isn't confirmed. If it is the user's ComfyUI, they confirm the address in the panel, choose it in the ComfyUI MCP app, " +
        `or start ComfyUI-MCP with \`comfyui-mcp connect ${at}\` or with COMFYUI_URL=${at}.` +
        (podIdOf(to) ? " If it is a pod of the user's own, ComfyUI-MCP sends the login by itself once RunPod has confirmed that." : ""))
  );
}

/** The hint when a login is held back, otherwise how to set one. */
export function loginHint(otherwise: string): string {
  return heldLoginHint() ?? otherwise;
}

const noted = new Set<string>();
const redirects: string[] = [];
onLoginHeldAtRedirect((from, to, signIn) => {
  redirects.push(heldAtRedirectSay(loginNames(), from, to, signIn));
});

type ToolResult = { content?: unknown };
/** Without a panel there is no chat to say it in, so the next tool result does, once. */
export function withHeldLoginNote<T>(result: T): T {
  const content = (result as ToolResult | undefined)?.content;
  if (bridgeTellsAboutLogin() || !Array.isArray(content)) return result;
  const notes = redirects.splice(0);
  const at = originOf(readComfyuiLogin().address) ?? "";
  const hint = noted.has(at) ? undefined : heldLoginHint();
  if (hint) {
    noted.add(at);
    notes.push(hint);
  }
  return notes.length ? { ...result, content: [...content, ...notes.map((text) => ({ type: "text", text }))] } : result;
}
