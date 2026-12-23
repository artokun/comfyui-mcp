import { isIP } from "node:net";

/**
 * A pod's address, or its id alone, can be all it takes to use that ComfyUI, and people
 * share logs when they ask for help. In a log the start is enough to tell pods apart.
 */

const RUNPOD = /\b([a-z0-9]{6,})-(\d+)\.proxy\.runpod\.net\b/gi;
const POD_ID = /\b(pod )(?=[a-z]*\d)([a-z0-9]{12,})\b/g;
const known = new Set<string>();

const start = (name: string): string => `${name.slice(0, 4)}…`;

/** Addresses on this computer and its network say nothing to anyone else. */
function reachableFromOutside(host: string): boolean {
  if (isIP(host.replace(/^\[|\]$/g, ""))) {
    return !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[(::1?|f[cde]))/i.test(host);
  }
  return host.includes(".") && !/\.(local|localhost|lan|home|internal)$/i.test(host);
}

/** Remembers a ComfyUI's address, so that the log shortens it from now on. */
export function keepAddressShort(url: string): void {
  if (!URL.canParse(url)) return;
  const host = new URL(url).hostname;
  if (/\.proxy\.runpod\.net$/i.test(host)) shortenAddresses(host);
  else if (reachableFromOutside(host)) known.add(host);
}

export function shortenAddresses(text: string): string {
  let out = text.replace(RUNPOD, (_all, id: string, port: string) => {
    known.add(id);
    return `${start(id)}-${port}.proxy.runpod.net`;
  });
  for (const name of known) {
    if (!out.toLowerCase().includes(name.toLowerCase())) continue;
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<![a-z0-9])${literal}(?![a-z0-9])`, "gi"), start(name));
  }
  return out.replace(POD_ID, (_all, before: string, id: string) => before + start(id));
}
