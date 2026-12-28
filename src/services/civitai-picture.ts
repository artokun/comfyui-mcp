import { CIVITAI_HEADERS, discard, readBounded } from "./civitai-panel-session.js";
import { civitaiDisabled } from "./model-resolver.js";
import { assertHostResolvesSafe, isBlockedHost } from "./workflow-url.js";

/**
 * Fetch one sample picture straight from CivitAI's public picture server, without any
 * sign-in or ComfyUI credential.
 */

const ACCOUNT = "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA"; // the server's public path
const PICTURE = /^([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_=,-]{1,200})\/x\.(jpeg|jpg|png|webp|gif)$/;
const MAX_REQUESTS = 4;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Where CivitAI keeps its files: its own sites, Backblaze B2 and its R2 delivery worker. */
function isCivitaiStorage(host: string): boolean {
  return ["civitai.com", "civitai.red", "backblazeb2.com"].some((d) => host === d || host.endsWith(`.${d}`)) ||
    (host.startsWith("civitai-delivery-worker-prod.") && host.endsWith(".r2.cloudflarestorage.com"));
}

/** The address rebuilt from its checked parts, or undefined when it is anything else. */
export function civitaiPictureUrl(raw: string): string | undefined {
  const parts = raw.startsWith(`${ACCOUNT}/`) ? PICTURE.exec(raw.slice(ACCOUNT.length + 1)) : null;
  return parts ? `${ACCOUNT}/${parts[1]}/${parts[2]}/x.${parts[3]}` : undefined;
}

/** The picture's bytes, or undefined when CivitAI gave no picture within the limits. */
export async function fetchCivitaiPicture(
  start: string,
  opts: { maxBytes: number; timeoutMs: number; resolvesPublic?: (host: string) => Promise<void> },
): Promise<Buffer | undefined> {
  if (civitaiDisabled()) return undefined;
  const signal = AbortSignal.timeout(opts.timeoutMs);
  let url = start;
  for (let request = 0; request < MAX_REQUESTS; request += 1) {
    const res = await fetch(url, { headers: CIVITAI_HEADERS, redirect: "manual", signal });
    if (REDIRECTS.has(res.status)) {
      await discard(res);
      const target = new URL(res.headers.get("location") ?? "", url);
      const host = target.hostname.toLowerCase();
      if (target.protocol !== "https:" || target.port || target.username || target.password ||
          !isCivitaiStorage(host) || isBlockedHost(host)) return undefined;
      await (opts.resolvesPublic ?? assertHostResolvesSafe)(host);
      url = target.href;
      continue;
    }
    const type = res.headers.get("content-type") ?? "";
    // The storage server states a length, but nothing depends on it: the read is bounded.
    if (res.status !== 200 || !type.startsWith("image/") ||
        Number(res.headers.get("content-length") ?? 0) > opts.maxBytes) {
      await discard(res);
      return undefined;
    }
    return readBounded(res, opts.maxBytes);
  }
  return undefined;
}
