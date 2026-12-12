import { createReadStream } from "node:fs";
import { ModelError } from "../../utils/errors.js";
import { redactUrlForLogs } from "../download-auth.js";
import {
  assertOutboundHttpTarget,
  guardedDispatcher,
  privateUploadTargetsAllowed,
} from "../outbound-url-guard.js";
import type { StorageUploadResult, StorageUploadSource } from "./types.js";

export function isHttpUrl(url: string): boolean {
  return url.startsWith("http://") || url.startsWith("https://");
}

function redactedRedirectLocation(location: string, baseUrl: string): string {
  try {
    return redactUrlForLogs(new URL(location, baseUrl).toString());
  } catch {
    return "[INVALID_REDIRECT_LOCATION]";
  }
}

export async function uploadHttpFile(
  source: StorageUploadSource,
  destination: { url: string },
): Promise<StorageUploadResult> {
  // #3008: the URL comes from the caller. Refuse link-local/metadata always and
  // loopback/private unless the operator opted in, then pin that policy to the
  // address the socket connects to (no DNS-rebinding window).
  const allowPrivate = privateUploadTargetsAllowed();
  await assertOutboundHttpTarget(destination.url, { allowPrivate });
  const init: RequestInit & { duplex?: "half" } = {
    method: "PUT",
    redirect: "manual",
    headers: source.contentType ? { "Content-Type": source.contentType } : undefined,
    body: source.path ? createReadStream(source.path) : source.data,
  };
  if (source.path) init.duplex = "half";

  // Node's fetch types and the direct undici dependency expose distinct
  // Dispatcher type copies with the same runtime contract (see download-proxy.ts).
  const routedInit: Record<string, unknown> = { ...init, dispatcher: guardedDispatcher({ allowPrivate }) };
  const response = await fetch(destination.url, routedInit as RequestInit);
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    throw new ModelError(`HTTP upload redirect rejected: ${response.status} ${response.statusText}`, {
      url: redactUrlForLogs(destination.url),
      status: response.status,
      location: location ? redactedRedirectLocation(location, destination.url) : undefined,
    });
  }
  if (!response.ok) {
    throw new ModelError(`HTTP upload failed: ${response.status} ${response.statusText}`, {
      url: redactUrlForLogs(destination.url),
      status: response.status,
    });
  }
  return { provider: "http", url: redactUrlForLogs(destination.url) };
}
