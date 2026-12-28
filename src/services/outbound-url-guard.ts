import { lookup as dnsLookupCb, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { Agent, type Dispatcher } from "undici";
import { ValidationError } from "../utils/errors.js";
import { innerIpv4, isSpecialUse, isStandIn } from "../utils/special-address.js";

/**
 * Shared guard for requests the server sends to a URL its caller chose (#3008).
 *
 * Two tiers:
 * - ALWAYS refused: link-local (169.254.0.0/16, fe80::/10) and cloud-metadata
 *   addresses and hostnames. Nothing legitimate is uploaded there.
 * - Refused unless the caller opts in: loopback, RFC 1918, CGNAT, IPv6
 *   unique-local, unspecified and special-use ranges. A LAN bucket or a local gateway is a real
 *   target for some users, so `allowPrivate` (an env opt-in at the call site)
 *   lifts this tier only.
 *
 * Every resolved address is checked, and `guardedDispatcher` re-checks the
 * address the socket actually connects to, so a hostname cannot pass the
 * preflight and then rebind to an internal address.
 */

/** Opt-in env for loopback/private upload destinations. */
export const ALLOW_PRIVATE_UPLOAD_ENV = "COMFYUI_MCP_ALLOW_PRIVATE_UPLOAD";

export function privateUploadTargetsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[ALLOW_PRIVATE_UPLOAD_ENV] ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export type AddressClass = "public" | "private" | "link-local" | "metadata";

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

// Metadata services that sit outside 169.254.0.0/16.
const METADATA_ADDRESSES = new Set([
  "fd00:ec2::254", // AWS IMDS over IPv6
  "100.100.100.200", // Alibaba Cloud
]);

const DEFAULT_DNS_TIMEOUT_MS = 5_000;

const dnsLookupAll = promisify(dnsLookupCb) as (
  hostname: string,
  options: { all: true; verbatim: boolean },
) => Promise<LookupAddress[]>;

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

function canonicalIpv6(addr: string): string {
  try {
    return new URL(`http://[${addr.toLowerCase()}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return addr.toLowerCase();
  }
}

function classifyIpv4(ip: string): AddressClass {
  if (METADATA_ADDRESSES.has(ip)) return "metadata";
  const [a, b] = ip.split(".").map(Number);
  if (a === 169 && b === 254) return "link-local";
  if (a === 0 || a === 127 || a === 10) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private"; // CGNAT
  return isSpecialUse(ip) ? "private" : "public";
}

/** Classify a literal IPv4/IPv6 address. Non-IP input is classified "public". */
export function classifyAddress(address: string): AddressClass {
  const raw = stripBrackets(address);
  const family = isIP(raw);
  if (family === 4) return classifyIpv4(raw);
  if (family !== 6) return "public";
  const low = canonicalIpv6(raw);
  if (METADATA_ADDRESSES.has(low)) return "metadata";
  // IPv4-mapped (::ffff:a.b.c.d canonicalizes to ::ffff:xxxx:xxxx).
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(low);
  if (mapped) {
    const hi = Number.parseInt(mapped[1], 16);
    const lo = Number.parseInt(mapped[2], 16);
    return classifyIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (/^fe[89ab]/.test(low)) return "link-local";
  if (low === "::1" || low === "::") return "private";
  if (/^f[cd]/.test(low)) return "private"; // unique-local fc00::/7
  const inside = innerIpv4(low);
  if (inside) return classifyIpv4(inside);
  return isSpecialUse(low) ? "private" : "public";
}

function refusal(host: string, address: string | undefined, cls: AddressClass): ValidationError {
  const target = address && address !== host ? `"${host}" (resolves to ${address})` : `"${host}"`;
  if (cls === "link-local" || cls === "metadata") {
    return new ValidationError(
      `Refusing to send a request to ${target}: link-local and cloud-metadata addresses are never ` +
        `allowed as an outbound destination.`,
    );
  }
  return new ValidationError(
    `Refusing to send a request to ${target}: it is a loopback or private-network address, or one for a special use. ` +
      `Set ${ALLOW_PRIVATE_UPLOAD_ENV}=1 on the MCP server to allow uploads to local or LAN hosts.`,
  );
}

/** Throw if an address of class `cls` is not an allowed destination. */
function checkClass(
  host: string,
  address: string | undefined,
  cls: AddressClass,
  allowPrivate: boolean,
): void {
  if (cls === "public") return;
  if (cls === "private" && allowPrivate) return;
  throw refusal(host, address, cls);
}

export function hostnameClass(host: string): AddressClass | undefined {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (METADATA_HOSTNAMES.has(h)) return "metadata";
  if (h === "localhost" || h.endsWith(".localhost")) return "private";
  return undefined;
}

export interface OutboundGuardOptions {
  allowPrivate: boolean;
  dnsTimeoutMs?: number;
  /** Test seam. */
  lookup?: (hostname: string) => Promise<LookupAddress[]>;
}

/**
 * Validate an http(s) URL the caller supplied before any request is sent:
 * scheme, literal host, then every address the hostname resolves to.
 */
export async function assertOutboundHttpTarget(rawUrl: string, opts: OutboundGuardOptions): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new ValidationError("Invalid URL.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ValidationError(`Only http:// and https:// URLs are allowed (got "${u.protocol}").`);
  }
  const host = stripBrackets(u.hostname);
  if (!host) throw new ValidationError("URL has no host.");

  const named = hostnameClass(host);
  if (named) checkClass(host, undefined, named, opts.allowPrivate);
  if (isIP(host)) {
    const cls = classifyAddress(host);
    const inside = isIP(host) === 6 ? innerIpv4(canonicalIpv6(host)) ?? "" : host;
    checkClass(host, undefined, cls === "public" && isStandIn(inside) ? "private" : cls, opts.allowPrivate);
    return u;
  }

  const lookup = opts.lookup ?? ((h: string) => dnsLookupAll(h, { all: true, verbatim: true }));
  const timeoutMs = opts.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS;
  let results: LookupAddress[];
  let timer: NodeJS.Timeout | undefined;
  try {
    results = await Promise.race([
      lookup(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    throw new ValidationError(`Could not resolve host "${host}": ${(err as Error)?.message ?? String(err)}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!results?.length) throw new ValidationError(`Host "${host}" did not resolve to any address.`);
  for (const r of results) checkClass(host, r.address, classifyAddress(r.address), opts.allowPrivate);
  return u;
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * An undici dispatcher whose connect-time DNS lookup applies the same policy,
 * so the address the socket connects to is the one that was checked.
 */
export function guardedDispatcher(opts: { allowPrivate: boolean }): Dispatcher {
  const lookup = (hostname: string, options: { all?: boolean }, callback: LookupCallback): void => {
    dnsLookupCb(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const list = addresses as LookupAddress[];
      try {
        for (const a of list) checkClass(hostname, a.address, classifyAddress(a.address), opts.allowPrivate);
      } catch (e) {
        return callback(e as NodeJS.ErrnoException, []);
      }
      if (options.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
  return new Agent({ connect: { lookup } as never });
}
