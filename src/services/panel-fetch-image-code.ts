/**
 * The panel image relay's TYPED failure reason (comfyui-mcp-panel#2217).
 *
 * The panel's `fetch_image` rejects with a closed set of codes (`too_large`,
 * `timeout`, `network_error`, ...). Until the panel published that code as a
 * reply FIELD, it reached us only as prose in `msg.error`, which
 * `panel-image-relay.ts` deliberately never parses — so an image the panel
 * refused for size read as a generic `PANEL_FETCH_FAILED`.
 *
 * The panel now sends `fetch_image_code` (plus `fetch_image_bytes` /
 * `fetch_image_max_bytes` for `too_large`) on a failed `fetch_image` reply.
 * This module reads that field and nothing else:
 *
 *  - OWN fields only, so a polluted `Object.prototype` cannot invent one;
 *  - a code outside the known set answers `null` (an older or newer panel
 *    behaves exactly as before);
 *  - the parsed value travels on the rejection through a module-private
 *    WeakMap, never as a settable property, so an error from anywhere else
 *    cannot claim to carry it.
 */
import { hasOwnField } from "./panel-refusal.js";

export const PANEL_FETCH_IMAGE_CODES: ReadonlySet<string> = new Set([
  "invalid_input",
  "api_unavailable",
  "invalid_origin",
  "redirect_error",
  "invalid_mime",
  "http_error",
  "timeout",
  "too_large",
  "read_error",
  "encode_error",
  "invalid_config",
  "network_error",
]);

export interface PanelFetchImageCode {
  code: string;
  bytes?: number;
  maxBytes?: number;
}

const carried = new WeakMap<object, PanelFetchImageCode>();

function ownSafeInteger(msg: Record<string, unknown>, key: string): number | undefined {
  if (!hasOwnField(msg, key)) return undefined;
  const value = msg[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The typed reason on a panel `{ok:false}` reply, or null. */
export function readPanelFetchImageCode(msg: unknown): PanelFetchImageCode | null {
  if (!msg || typeof msg !== "object" || !hasOwnField(msg, "fetch_image_code")) return null;
  const record = msg as Record<string, unknown>;
  const code = record.fetch_image_code;
  if (typeof code !== "string" || !PANEL_FETCH_IMAGE_CODES.has(code)) return null;
  const out: PanelFetchImageCode = { code };
  if (code === "too_large") {
    const bytes = ownSafeInteger(record, "fetch_image_bytes");
    const maxBytes = ownSafeInteger(record, "fetch_image_max_bytes");
    if (bytes !== undefined) out.bytes = bytes;
    if (maxBytes !== undefined && maxBytes > 0) out.maxBytes = maxBytes;
  }
  return out;
}

export function attachPanelFetchImageCode<E extends Error>(err: E, info: PanelFetchImageCode): E {
  carried.set(err, { ...info });
  return err;
}

/** The typed reason a bridge rejection carries, or null. */
export function panelFetchImageCodeOf(err: unknown): PanelFetchImageCode | null {
  if (!err || typeof err !== "object") return null;
  const info = carried.get(err);
  return info ? { ...info } : null;
}
