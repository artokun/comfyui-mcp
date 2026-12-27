import { logger } from "../utils/logger.js";
import { COMFYUI_PAIRING, mayCarry, originOf, startIsUnknown } from "./credential-addresses.js";
import { checkOwnPod, podAnswerIsMissing } from "./own-pods.js";

/** A ComfyUI elsewhere over https. Its page can't reach a plain ws:// bridge, so it needs a
 *  tunnel and a paired browser. */
export function isRemoteHttpsUrl(address: string): boolean {
  try {
    const { hostname, protocol } = new URL(address);
    return protocol === "https:" && !["127.0.0.1", "localhost", "[::1]", "0.0.0.0", ""].includes(hostname);
  } catch {
    return false;
  }
}

/** May the page of this ComfyUI get a tunnel, a pairing key and a pairing link? */
export const mayPair = (address: string): boolean => isRemoteHttpsUrl(address) && mayCarry(COMFYUI_PAIRING, address);

/** What the desktop app is told as the ComfyUI in use. It opens that with the pairing key that
 *  is saved for it, so an address that nobody confirmed isn't named. */
export const addressForApp = (current: string): string | undefined =>
  isRemoteHttpsUrl(current) && !mayPair(current) ? undefined : current;

export interface PodPairingOptions {
  /** The ComfyUI in use. */
  target: () => string;
  /** --insecure-bridge: no tunnel. The person's own pods are still looked up. */
  insecure: boolean;
  /** Starts the tunnel or relay, once. */
  open: (address: string) => Promise<void>;
  advertise: (address: string) => Promise<unknown>;
}

function whyClosed(address: string, origin: string): string {
  if (podAnswerIsMissing(address)) return "RunPod hasn't answered yet whether this pod is yours. ComfyUI-MCP keeps asking and goes on by itself.";
  if (startIsUnknown(address)) return "after its update, ComfyUI-MCP can't tell whether it was started with this address. Restart ComfyUI-MCP once.";
  return `the address isn't confirmed. If it is your ComfyUI, confirm it in the panel, choose it in the ComfyUI MCP app, or run \`comfyui-mcp connect ${origin}\`.`;
}

/** Asked at the start, at every hello, at every change of ComfyUI and every few seconds,
 *  because the answer can change: the person confirms the address, or RunPod answers late. */
export function createPodPairing(o: PodPairingOptions): () => Promise<void> {
  let busy: string | undefined; // a slow pod must not collect overlapping requests
  const said = new Set<string>();
  return async () => {
    const address = o.target();
    if (!isRemoteHttpsUrl(address) || busy === address) return;
    busy = address;
    try {
      await checkOwnPod(address);
      if (o.insecure) return;
      if (!mayPair(address)) {
        const why = `[secure-bridge] no secure connection for the Agent panel on ${originOf(address)}: ${whyClosed(address, originOf(address)!)}`;
        if (!said.has(why)) logger.warn(why);
        said.add(why);
        return;
      }
      await o.open(address);
      if (o.target() === address) await o.advertise(address);
    } finally {
      if (busy === address) busy = undefined;
    }
  };
}
