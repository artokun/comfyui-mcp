// Is a cloudflared quick tunnel actually reachable from the outside?
//
// cloudflared reports a quick tunnel as created and registered as soon as its
// own side is up, and warns that the hostname "may take some time to be
// reachable". Usually that is a second or two. It can be minutes: on a bad day
// hostnames were still NXDOMAIN at the zone's own nameservers six minutes after
// the tunnel registered, and did appear later. Meanwhile cloudflared keeps
// running and reports nothing wrong, the panel cannot connect, and nothing on
// our side said why. The tunnel is NOT dead during that time; throwing it away
// and making another only restarts the wait.
//
// This module answers the question with two checks:
//
//   1. DNS, asked of the zone's AUTHORITATIVE nameservers. Not the system
//      resolver: a recursive resolver caches "no such name" for the zone's
//      negative TTL (60 s for trycloudflare.com), so asking it once before the
//      record exists would make every later retry in the window fail too, and
//      would poison the same cache the user's browser is about to use.
//      Authoritative servers have no cache to poison.
//   2. One HTTPS GET through the tunnel to the local bridge, pinned to the
//      addresses DNS just returned. The bridge is a WebSocket server and answers
//      a plain GET with 426; the edge answers 530 when it has no route to the
//      tunnel. No token is sent and no WebSocket is opened, so the probe never
//      shows up as a panel connection.
//
// Every answer is one of three, and the third matters: a machine that cannot
// reach the nameservers or the edge directly (a locked-down network, a mandatory
// proxy) proves nothing about the tunnel. That is "unknown", never "unpublished",
// so the watchdog built on this never reports a tunnel it merely cannot see as
// unpublished.

import { promises as dnsPromises } from "node:dns";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

/**
 * reachable   — a request went through the tunnel and the origin answered.
 * unpublished — positive evidence Cloudflare is not serving the hostname
 *               (NXDOMAIN, or 530 from the edge).
 * unknown     — this machine could not tell either way.
 */
export type TunnelReachability = "reachable" | "unpublished" | "unknown";

export interface TunnelProbeResult {
  state: TunnelReachability;
  /** Short reason for logs. Never contains the bridge token. */
  detail: string;
  /** Set when "unpublished" rests on the nameservers' NXDOMAIN alone, with no
   *  request attempted. */
  dnsVerdict?: boolean;
}

export interface TunnelProbeDeps {
  /** Cache-free DNS answer for the hostname. Resolves its addresses; rejects
   *  with a Node dns error (`code: "ENOTFOUND"` means the name does not exist). */
  resolveHostname(hostname: string): Promise<string[]>;
  /** The same question put to the system's own (recursive, caching) resolver.
   *  Asked at most once per verdict, only to double-check an NXDOMAIN before a
   *  tunnel is given up on. */
  resolveRecursive(hostname: string): Promise<string[]>;
  /** One GET through the tunnel, resolving the HTTP status. `addresses`, when
   *  given, pins the connection to them instead of resolving again. */
  httpStatus(hostname: string, addresses: string[] | undefined, timeoutMs: number): Promise<number>;
  /** Wait between probes. */
  sleep(ms: number): Promise<void>;
}

const DNS_TIMEOUT_MS = 2000;
const HTTP_TIMEOUT_MS = 5000;
const NS_CACHE_MS = 10 * 60_000;
const FIRST_GAP_MS = 500;
// A wait can last minutes (Cloudflare has been seen publishing a hostname more
// than six minutes after the tunnel registered), so the steady-state gap is a
// few seconds: one small UDP query per look.
const MAX_GAP_MS = 5000;
/** This many inconclusive probes in a row means this machine cannot see the
 *  tunnel at all, and waiting out the rest of the window would only delay the
 *  caller's fallback. */
const MAX_CONSECUTIVE_UNKNOWN = 4;

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

/** A dns error that means "could not ask", as opposed to "asked, no such name". */
function inconclusive(message: string): Error {
  return Object.assign(new Error(message), { code: "EAUTHUNKNOWN" });
}

const nsCache = new Map<string, { at: number; servers: string[] }>();

/**
 * Addresses of the nameservers authoritative for `hostname`'s zone. Walks up
 * from the parent label until a zone answers NS, so it needs no list of public
 * suffixes. The NS names themselves are long-lived records, so resolving them
 * through the system's resolver poisons nothing.
 */
async function authoritativeServers(hostname: string): Promise<string[]> {
  const labels = hostname.split(".").filter(Boolean);
  const system = new dnsPromises.Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
  for (let i = 1; labels.length - i >= 2; i += 1) {
    const zone = labels.slice(i).join(".");
    const cached = nsCache.get(zone);
    if (cached && Date.now() - cached.at < NS_CACHE_MS) return cached.servers;
    let names: string[];
    try {
      names = await system.resolveNs(zone);
    } catch {
      continue;
    }
    const servers: string[] = [];
    for (const name of names.slice(0, 3)) {
      try {
        servers.push(...(await system.resolve4(name)).slice(0, 1));
      } catch {
        // one nameserver's address not resolving is not fatal
      }
    }
    if (servers.length) {
      nsCache.set(zone, { at: Date.now(), servers });
      return servers;
    }
  }
  throw inconclusive(`no authoritative nameserver found for ${hostname}`);
}

async function resolveAuthoritative(hostname: string): Promise<string[]> {
  const servers = await authoritativeServers(hostname);
  const resolver = new dnsPromises.Resolver({ timeout: DNS_TIMEOUT_MS, tries: 2 });
  resolver.setServers(servers);
  return resolver.resolve4(hostname);
}

function pinnedLookup(addresses: string[]): LookupFunction {
  const records = addresses.map((address) => ({ address, family: isIP(address) || 4 }));
  return ((_hostname: string, options: unknown, callback: unknown) => {
    const cb = (typeof options === "function" ? options : callback) as (
      err: NodeJS.ErrnoException | null,
      address: string | { address: string; family: number }[],
      family?: number,
    ) => void;
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all;
    if (all) cb(null, records);
    else cb(null, records[0].address, records[0].family);
  }) as LookupFunction;
}

function getStatus(
  hostname: string,
  addresses: string[] | undefined,
  timeoutMs: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = httpsRequest(
      {
        host: hostname,
        servername: hostname,
        path: "/",
        method: "GET",
        // No keep-alive pool: a probe every half minute must not hold a socket.
        agent: false,
        timeout: timeoutMs,
        headers: { "User-Agent": "comfyui-mcp-tunnel-probe" },
        ...(addresses?.length ? { lookup: pinnedLookup(addresses) } : {}),
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
    });
    req.on("error", reject);
    req.end();
  });
}

const defaultDeps: TunnelProbeDeps = {
  resolveHostname: resolveAuthoritative,
  resolveRecursive: (hostname) =>
    new dnsPromises.Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 }).resolve4(hostname),
  httpStatus: getStatus,
  sleep: (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms).unref?.();
    }),
};

/** One DNS + HTTP check of a quick-tunnel hostname. Never throws. */
export async function probeTunnelOnce(
  hostname: string,
  deps: Partial<TunnelProbeDeps> = {},
): Promise<TunnelProbeResult> {
  const d = { ...defaultDeps, ...deps };

  let addresses: string[] | undefined;
  try {
    addresses = await d.resolveHostname(hostname);
  } catch (err) {
    if (errorCode(err) === "ENOTFOUND") {
      // Stop here: an HTTP attempt would resolve through the system's caching
      // resolver, which is exactly the lookup this module exists to avoid.
      return { state: "unpublished", detail: `${hostname} is not in DNS (NXDOMAIN)`, dnsVerdict: true };
    }
    // Could not ask the nameservers. The HTTP check below still can settle it.
    addresses = undefined;
  }

  try {
    const status = await d.httpStatus(hostname, addresses?.length ? addresses : undefined, HTTP_TIMEOUT_MS);
    if (status === 530) {
      return { state: "unpublished", detail: `the Cloudflare edge answers HTTP 530 for ${hostname}` };
    }
    if (status >= 200 && status < 500) {
      return { state: "reachable", detail: `HTTP ${status} through ${hostname}` };
    }
    return { state: "unknown", detail: `HTTP ${status} through ${hostname}` };
  } catch (err) {
    if (errorCode(err) === "ENOTFOUND") {
      return { state: "unpublished", detail: `${hostname} does not resolve (ENOTFOUND)` };
    }
    const why = errorCode(err) || (err instanceof Error ? err.message : String(err));
    return { state: "unknown", detail: `could not connect to ${hostname} (${why})` };
  }
}

/**
 * Double-check an NXDOMAIN from the nameservers before acting on it.
 *
 * The authoritative lookup is the careful one, but it is also the one place this
 * module could be systematically wrong (the wrong zone walked, a nameserver that
 * answers differently from the one resolvers reach). If the system's resolver
 * can resolve the hostname and a request gets through, the tunnel works and the
 * NXDOMAIN was ours to doubt. Asked sparingly, because every "no such name" this
 * resolver hands out is one it then caches: once before the user is told the
 * tunnel is slow, and once when the window closes.
 */
async function secondOpinion(
  hostname: string,
  verdict: TunnelProbeResult,
  d: TunnelProbeDeps,
): Promise<TunnelProbeResult> {
  if (verdict.state !== "unpublished" || !verdict.dnsVerdict) return verdict;
  try {
    const addresses = await d.resolveRecursive(hostname);
    if (!addresses.length) return verdict;
    const status = await d.httpStatus(hostname, addresses, HTTP_TIMEOUT_MS);
    if (status >= 200 && status < 500) {
      return { state: "reachable", detail: `HTTP ${status} through ${hostname}` };
    }
    if (status === 530) {
      return { state: "unpublished", detail: `the Cloudflare edge answers HTTP 530 for ${hostname}` };
    }
    return { state: "unknown", detail: `HTTP ${status} through ${hostname}` };
  } catch {
    return verdict;
  }
}

export interface WaitForTunnelOpts {
  /** How long to keep probing before giving a verdict. */
  windowMs: number;
  deps?: Partial<TunnelProbeDeps>;
  /** Checked between probes; a cancelled wait returns "unknown" at once. */
  isCancelled?: () => boolean;
  /** Called at most once, the first time a probe still finds the hostname
   *  unpublished `slowAfterMs` into the wait (and the system's resolver does
   *  not contradict it). The wait carries on afterwards. */
  slowAfterMs?: number;
  onSlow?: (result: TunnelProbeResult) => void;
}

/**
 * Does the system's own resolver see the hostname yet?
 *
 * Asked only AFTER the nameservers have published it. A resolver that was asked
 * too early keeps its "no such name" answer for the zone's negative TTL and has
 * been seen lagging the nameservers by about two minutes, so a hostname that is
 * live can still fail in a browser on this machine for a while. false means
 * exactly that lag; undefined means the resolver could not be asked.
 */
export async function localResolverSees(
  hostname: string,
  deps: Partial<TunnelProbeDeps> = {},
): Promise<boolean | undefined> {
  const d = { ...defaultDeps, ...deps };
  try {
    return (await d.resolveRecursive(hostname)).length > 0;
  } catch (err) {
    return errorCode(err) === "ENOTFOUND" ? false : undefined;
  }
}

/**
 * Probe until the tunnel is reachable or the window closes. Returns as soon as
 * one probe gets through, so a healthy tunnel costs one or two probes. When the
 * window closes the LAST probe decides: "unpublished" only if Cloudflare was
 * still not serving the hostname at the end (and the system's resolver agrees),
 * "unknown" if that last look was inconclusive. A run of inconclusive probes
 * ends the wait early with "unknown".
 */
export async function waitForTunnelReachable(
  hostname: string,
  opts: WaitForTunnelOpts,
): Promise<TunnelProbeResult> {
  const d = { ...defaultDeps, ...opts.deps };
  const startedAt = Date.now();
  const deadline = startedAt + opts.windowMs;
  let saidSlow = false;
  let gap = FIRST_GAP_MS;
  let last: TunnelProbeResult = { state: "unknown", detail: "not checked" };
  let unknownRun = 0;
  for (;;) {
    if (opts.isCancelled?.()) return { state: "unknown", detail: "cancelled" };
    last = await probeTunnelOnce(hostname, d);
    if (last.state === "reachable") return last;
    unknownRun = last.state === "unknown" ? unknownRun + 1 : 0;
    if (unknownRun >= MAX_CONSECUTIVE_UNKNOWN) return last;
    if (
      !saidSlow &&
      opts.onSlow &&
      opts.slowAfterMs !== undefined &&
      last.state === "unpublished" &&
      Date.now() - startedAt >= opts.slowAfterMs
    ) {
      saidSlow = true;
      // About to tell the user Cloudflare is slow: make sure it is not just our
      // view of the nameservers that is wrong.
      const second = await secondOpinion(hostname, last, d);
      if (second.state === "reachable") return second;
      opts.onSlow(last);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return secondOpinion(hostname, last, d);
    await d.sleep(Math.min(gap, remaining));
    gap = Math.min(Math.round(gap * 1.5), MAX_GAP_MS);
  }
}
