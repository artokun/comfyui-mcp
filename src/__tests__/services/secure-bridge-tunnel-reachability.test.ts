import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// cloudflared reports a quick tunnel as created and registered before Cloudflare
// has published its hostname. Usually that gap is a second or two. On a bad day
// it was more than six minutes: NXDOMAIN from every resolver including the
// zone's own nameservers, HTTP 530 from the edge, and then the tunnel worked.
// The orchestrator used to print its "secure panel bridge ready" banner for a
// URL that did not resolve, with nothing in its output saying why the panel was
// not connecting, so people restarted it, which threw away a tunnel that was
// about to come alive and started the wait again.
//
// These tests pin what replaced that: keep the tunnel and keep advertising it,
// say once that we are waiting on Cloudflare, hold the banner until the hostname
// is published, replace a tunnel only after a long window (a bounded number of
// times), and say once when even that did not help.
//
// Nothing here touches the network: DNS, the HTTP request through the tunnel,
// the cloudflared process and the pod's advertise route are all faked, and time
// is vitest's.

const OLD_ENV = process.env;
const POD = "https://pod-3000.proxy.example";
const TOKEN = "tok-secret-0123456789";
const TICKET = "ticket-0123456789";
const NOTICE_MS = 25_000;
const RECREATE_MS = 10 * 60_000;
const HEALTH_MS = 30_000;
const CONFIRM_MS = 60_000;
const START_RETRY_MS = 10_000;
/** Longer than the slowest gap between two probes of a waiting tunnel. */
const PROBE_GAP_MS = 6000;
const T1 = "t1.tunnels.example";
const T2 = "t2.tunnels.example";
const T3 = "t3.tunnels.example";
const wss = (host: string): string => `wss://${host}/?token=${TICKET}&proof=1`;
/** The URL shown to the user on this machine, with the real token. */
const own = (host: string): string => `wss://${host}/?token=${TOKEN}`;

type Dns = "published" | "nxdomain" | "blocked";

interface FakeTunnel {
  url: string;
  host: string;
  running: boolean;
  stop: ReturnType<typeof vi.fn>;
  getState(): { status: string; url: string | null; error: null };
}

/** The world as the watchdog sees it, per tunnel hostname. */
interface World {
  dns: Map<string, Dns>;
  /** What the system's caching resolver says, when it differs from `dns`. */
  recursive: Map<string, Dns>;
  http: Map<string, number | Error>;
  tunnels: FakeTunnel[];
  startTunnel: ReturnType<typeof vi.fn>;
  resolveHostname: ReturnType<typeof vi.fn>;
  resolveRecursive: ReturnType<typeof vi.fn>;
  httpStatus: ReturnType<typeof vi.fn>;
  fetchMock: ReturnType<typeof vi.fn>;
  onReady: ReturnType<typeof vi.fn>;
}

function dnsError(code: string): Error {
  return Object.assign(new Error(`queryA ${code}`), { code });
}

function makeWorld(): World {
  const dns = new Map<string, Dns>();
  const recursive = new Map<string, Dns>();
  const http = new Map<string, number | Error>();
  const tunnels: FakeTunnel[] = [];
  const startTunnel = vi.fn(async () => {
    const host = `t${tunnels.length + 1}.tunnels.example`;
    const tunnel: FakeTunnel = {
      url: `https://${host}`,
      host,
      running: true,
      stop: vi.fn(() => {
        tunnel.running = false;
      }),
      getState: () => ({
        status: tunnel.running ? "running" : "stopped",
        url: tunnel.running ? tunnel.url : null,
        error: null,
      }),
    };
    tunnels.push(tunnel);
    return tunnel;
  });
  const resolveHostname = vi.fn(async (host: string) => {
    const answer = dns.get(host) ?? "nxdomain";
    if (answer === "nxdomain") throw dnsError("ENOTFOUND");
    if (answer === "blocked") throw dnsError("ETIMEOUT");
    return ["192.0.2.10"];
  });
  const resolveRecursive = vi.fn(async (host: string) => {
    const answer = recursive.get(host) ?? dns.get(host) ?? "nxdomain";
    if (answer === "nxdomain") throw dnsError("ENOTFOUND");
    if (answer === "blocked") throw dnsError("ETIMEOUT");
    return ["192.0.2.20"];
  });
  const httpStatus = vi.fn(async (host: string) => {
    const answer = http.get(host) ?? 426;
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  return {
    dns,
    recursive,
    http,
    tunnels,
    startTunnel,
    resolveHostname,
    resolveRecursive,
    httpStatus,
    fetchMock,
    onReady: vi.fn(),
  };
}

/** Bodies of the advertise_bridge POSTs made so far. */
function advertised(w: World): string[] {
  return w.fetchMock.mock.calls
    .filter(([u]) => String(u).includes("/comfyui_mcp_panel/advertise_bridge"))
    .map(([, init]) => (JSON.parse(String((init as RequestInit).body)) as { url: string }).url);
}

async function setup(w: World, extra: Record<string, unknown> = {}) {
  vi.stubGlobal("fetch", w.fetchMock);
  // The first advertise to a pod prints a pairing banner; keep it out of the run.
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const { setupSecureBridge } = await import("../../services/secure-bridge.js");
  (await import("../../services/credential-addresses.js")).addComfyuiStart(POD);
  const { logger } = await import("../../utils/logger.js");
  const log = {
    info: vi.spyOn(logger, "info").mockImplementation(() => {}),
    warn: vi.spyOn(logger, "warn").mockImplementation(() => {}),
    error: vi.spyOn(logger, "error").mockImplementation(() => {}),
  };
  const bridge = await setupSecureBridge({
    bridgePort: 9199,
    comfyuiUrl: POD,
    token: TOKEN,
    ticket: TICKET,
    bridge: {} as never,
    onReady: w.onReady,
    tunnelWatch: {
      startTunnel: w.startTunnel,
      probe: {
        resolveHostname: w.resolveHostname,
        resolveRecursive: w.resolveRecursive,
        httpStatus: w.httpStatus,
      },
      startRetryDelayMs: START_RETRY_MS,
      noticeAfterMs: NOTICE_MS,
      recreateAfterMs: RECREATE_MS,
      maxTunnelAttempts: 3,
      healthIntervalMs: HEALTH_MS,
      healthConfirmWindowMs: CONFIRM_MS,
      ...extra,
    },
  });
  const lines = (spy: ReturnType<typeof vi.spyOn>): string[] => spy.mock.calls.map((c) => String(c[0]));
  return { bridge, log, lines };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  process.env = { ...OLD_ENV };
  process.env.COMFYUI_URL = "http://127.0.0.1:8188";
  delete process.env.COMFYUI_MCP_TUNNEL_BACKEND;
  delete process.env.COMFYUI_MCP_RELAY_URL;
  // The pairing key store must not be the developer's real one.
  process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE = join(
    mkdtempSync(join(tmpdir(), "tunnel-reach-")),
    "bridge-pairing.json",
  );
});

afterEach(() => {
  vi.useRealTimers();
  process.env = OLD_ENV;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("quick tunnel reachable on the first probe", () => {
  it("is ready at once: banner callback, one advertise, one tunnel, nothing said about waiting", async () => {
    const w = makeWorld();
    w.dns.set(T1, "published");
    const { bridge, log, lines } = await setup(w);

    // No timer has to fire for the happy path — only pending promises settle.
    await vi.advanceTimersByTimeAsync(0);

    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(own(T1));
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(w.onReady).toHaveBeenCalledWith(own(T1));
    expect(advertised(w)).toEqual([wss(T1)]);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(lines(log.info).some((l) => l.includes("reachable now"))).toBe(false);
    // The request through the tunnel is pinned to what DNS just answered.
    expect(w.httpStatus).toHaveBeenCalledWith(T1, ["192.0.2.10"], expect.any(Number));
    bridge.stop();
  });

  it("returns before the check finishes, so start-up never waits on Cloudflare", async () => {
    const w = makeWorld(); // t1 is NXDOMAIN and stays that way
    const { bridge } = await setup(w);
    expect(bridge.status()).toBe("waiting");
    expect(bridge.wssUrl).toBe(own(T1));
    expect(w.onReady).not.toHaveBeenCalled();
    bridge.stop();
  });
});

describe("quick tunnel whose hostname is published late", () => {
  it("says nothing extra when the hostname appears within a few seconds", async () => {
    const w = makeWorld();
    const { bridge, log, lines } = await setup(w);

    await vi.advanceTimersByTimeAsync(1500);
    expect(bridge.status()).toBe("waiting");
    expect(w.onReady).not.toHaveBeenCalled();
    // Advertised from the start: the panel retries until the name exists.
    expect(advertised(w)).toEqual([wss(T1)]);

    w.dns.set(T1, "published");
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);

    expect(bridge.status()).toBe("ready");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(w.resolveHostname.mock.calls.length).toBeGreaterThan(1);
    expect(log.warn).not.toHaveBeenCalled();
    expect(lines(log.info).some((l) => l.includes("reachable now"))).toBe(false);
    bridge.stop();
  });

  it("keeps the tunnel for minutes, says once that it is waiting, and once that it is up", async () => {
    const w = makeWorld();
    const { bridge, log, lines } = await setup(w);
    const waiting = () => lines(log.warn).filter((l) => l.includes("waiting on Cloudflare"));

    // Nothing is said in the first seconds: most tunnels are up by then.
    await vi.advanceTimersByTimeAsync(NOTICE_MS - 5000);
    expect(waiting()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(5000 + PROBE_GAP_MS);
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]).toContain(T1);
    expect(waiting()[0]).toContain("has not published its hostname yet");
    expect(waiting()[0]).toContain("several minutes");
    expect(waiting()[0]).toContain("connect by itself");
    expect(waiting()[0]).toContain("Restarting comfyui-mcp will not speed this up");
    expect(waiting()[0]).not.toContain("wss://");

    // Four minutes in: the same tunnel, still advertised on every heartbeat,
    // no banner, and the notice has not been repeated.
    await vi.advanceTimersByTimeAsync(4 * 60_000 - NOTICE_MS - PROBE_GAP_MS);
    expect(bridge.status()).toBe("waiting");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(w.onReady).not.toHaveBeenCalled();
    expect(await bridge.advertise(POD)).toBe(true);
    expect(advertised(w).at(-1)).toBe(wss(T1));
    expect(lines(log.warn)).toHaveLength(1);
    expect(log.error).not.toHaveBeenCalled();

    w.dns.set(T1, "published");
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);

    expect(bridge.status()).toBe("ready");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(w.onReady).toHaveBeenCalledWith(own(T1));
    const up = lines(log.info).filter((l) => l.includes("reachable now"));
    expect(up).toHaveLength(1);
    expect(up[0]).toContain(T1);
    expect(up[0]).toContain("about 4 minutes after the tunnel was created");
    expect(up[0]).not.toContain("wss://");
    expect(lines(log.warn)).toHaveLength(1);
    expect(log.error).not.toHaveBeenCalled();

    // Later heartbeats and health checks add nothing to either message.
    await vi.advanceTimersByTimeAsync(5 * HEALTH_MS);
    expect(waiting()).toHaveLength(1);
    expect(lines(log.info).filter((l) => l.includes("reachable now"))).toHaveLength(1);
    bridge.stop();
  });

  it("says so when this machine's own resolver still has the old answer cached", async () => {
    const w = makeWorld();
    w.recursive.set(T1, "nxdomain"); // lags the nameservers
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(60_000);

    w.dns.set(T1, "published");
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);

    // The nameservers are the authority: a lagging cache is not a dead tunnel.
    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledTimes(1);
    const up = lines(log.info).filter((l) => l.includes("reachable now"));
    expect(up).toHaveLength(1);
    expect(up[0]).toContain('still has its earlier "not found" answer cached');
    expect(up[0]).toContain("clears by itself");
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("waits out an edge that answers 530 before the tunnel's route is up", async () => {
    const w = makeWorld();
    w.dns.set(T1, "published");
    w.http.set(T1, 530);
    const { bridge } = await setup(w);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(bridge.status()).toBe("waiting");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);

    w.http.set(T1, 426);
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);
    expect(bridge.status()).toBe("ready");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    bridge.stop();
  });
});

describe("quick tunnel whose hostname is never published", () => {
  it("is replaced only after the long window, and the new URL is advertised at once", async () => {
    const w = makeWorld();
    const { bridge, log, lines } = await setup(w);

    await vi.advanceTimersByTimeAsync(RECREATE_MS - 10_000);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(bridge.status()).toBe("waiting");

    await vi.advanceTimersByTimeAsync(20_000);
    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    expect(w.tunnels[0].stop).toHaveBeenCalled();
    expect(w.tunnels[1].stop).not.toHaveBeenCalled();
    expect(bridge.status()).toBe("waiting");
    expect(bridge.wssUrl).toBe(own(T2));
    expect(advertised(w).at(-1)).toBe(wss(T2));
    const replaced = lines(log.warn).filter((l) => l.includes("requesting a new tunnel"));
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toContain(T1);
    expect(replaced[0]).toContain("still not published after 10 minutes");
    expect(replaced[0]).toContain("attempt 2/3");
    expect(w.onReady).not.toHaveBeenCalled();

    w.dns.set(T2, "published");
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);

    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(w.onReady).toHaveBeenCalledWith(own(T2));
    const up = lines(log.info).filter((l) => l.includes("reachable now"));
    expect(up).toHaveLength(1);
    expect(up[0]).toContain(T2);
    // One "waiting" notice for the whole episode, not one per tunnel.
    expect(lines(log.warn).filter((l) => l.includes("waiting on Cloudflare"))).toHaveLength(1);
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("stops after a bounded number of tunnels, says so once, and keeps the last one advertised", async () => {
    const w = makeWorld(); // every hostname is NXDOMAIN
    const { bridge, log, lines } = await setup(w);

    await vi.advanceTimersByTimeAsync(3 * RECREATE_MS + 30_000);

    expect(bridge.status()).toBe("stalled");
    expect(w.startTunnel).toHaveBeenCalledTimes(3);
    expect(w.tunnels[0].stop).toHaveBeenCalled();
    expect(w.tunnels[1].stop).toHaveBeenCalled();
    // The last tunnel is not thrown away: it may still come alive.
    expect(w.tunnels[2].stop).not.toHaveBeenCalled();
    expect(bridge.wssUrl).toBe(own(T3));
    expect(w.onReady).not.toHaveBeenCalled();

    const errors = lines(log.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Cloudflare has still not published its hostname");
    expect(errors[0]).toContain("3 tunnels tried, about 10 minutes each");
    expect(errors[0]).toContain("on Cloudflare's side");
    expect(errors[0]).toContain("keeps the last tunnel open and advertised");
    expect(errors[0]).toContain("--insecure-bridge");
    expect(errors[0]).toContain("COMFYUI_MCP_INSECURE_BRIDGE=1");
    expect(errors[0]).toContain("COMFYUI_MCP_TUNNEL_BACKEND=relay");
    expect(errors[0]).toContain(T3); // hostname only
    expect(errors[0]).not.toContain("wss://");
    expect(lines(log.warn).filter((l) => l.includes("waiting on Cloudflare"))).toHaveLength(1);

    // The caching resolver is asked sparingly (each "no such name" it gives is
    // one it then caches): before the notice, and once as each window closes.
    expect(w.resolveRecursive.mock.calls.length).toBeLessThanOrEqual(4);

    // The orchestrator keeps calling advertise every 5 s and on every panel
    // hello. That keeps reaching the pod, and starts or logs nothing new.
    for (let i = 0; i < 20; i += 1) {
      expect(await bridge.advertise(POD)).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
    }
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(advertised(w).at(-1)).toBe(wss(T3));
    expect(w.startTunnel).toHaveBeenCalledTimes(3);
    expect(w.tunnels[2].stop).not.toHaveBeenCalled();
    expect(lines(log.error)).toHaveLength(1);
    expect(bridge.status()).toBe("stalled");
    bridge.stop();
  });

  it("still picks the last tunnel up if Cloudflare publishes it after all", async () => {
    const w = makeWorld();
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(3 * RECREATE_MS + 30_000);
    expect(bridge.status()).toBe("stalled");

    w.dns.set(T3, "published");
    await vi.advanceTimersByTimeAsync(HEALTH_MS + 1000);

    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(w.onReady).toHaveBeenCalledWith(own(T3));
    expect(w.startTunnel).toHaveBeenCalledTimes(3);
    const up = lines(log.info).filter((l) => l.includes("reachable now"));
    expect(up).toHaveLength(1);
    expect(up[0]).toContain(T3);
    expect(lines(log.error)).toHaveLength(1);
    bridge.stop();
  });

  it("treats a hostname that resolves but stays 530 at the edge the same way", async () => {
    const w = makeWorld();
    for (const host of [T1, T2, T3]) {
      w.dns.set(host, "published");
      w.http.set(host, 530);
    }
    const { bridge, log, lines } = await setup(w);

    await vi.advanceTimersByTimeAsync(RECREATE_MS - 10_000);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * RECREATE_MS + 40_000);

    expect(bridge.status()).toBe("stalled");
    expect(w.startTunnel).toHaveBeenCalledTimes(3);
    expect(lines(log.error)).toHaveLength(1);
    expect(w.onReady).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("never logs the bridge token or the full URL", async () => {
    const w = makeWorld();
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(3 * RECREATE_MS + 30_000);
    w.dns.set(T3, "published");
    await vi.advanceTimersByTimeAsync(HEALTH_MS + 1000);
    expect(bridge.status()).toBe("ready");
    const all = [...lines(log.info), ...lines(log.warn), ...lines(log.error)];
    expect(all.length).toBeGreaterThan(5);
    for (const line of all) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain("?token=tok");
    }
    bridge.stop();
  });
});

describe("cloudflared exits while its tunnel is still unpublished", () => {
  it("does not sit out the window for a process that is gone", async () => {
    const w = makeWorld();
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(5000);

    w.tunnels[0].running = false;
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);

    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    expect(bridge.wssUrl).toBe(own(T2));
    expect(advertised(w).at(-1)).toBe(wss(T2));
    const gone = lines(log.warn).filter((l) => l.includes("exited before its hostname was published"));
    expect(gone).toHaveLength(1);
    expect(gone[0]).toContain(T1);

    w.dns.set(T2, "published");
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);
    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledWith(own(T2));
    bridge.stop();
  });
});

describe("quick tunnel that goes away later", () => {
  it("is reported once and replaced, and the replacement is advertised while it comes up", async () => {
    const w = makeWorld();
    w.dns.set(T1, "published");
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.status()).toBe("ready");

    // A few healthy checks: nothing changes, nothing is logged about it.
    await vi.advanceTimersByTimeAsync(3 * HEALTH_MS);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(lines(log.warn)).toEqual([]);

    // Cloudflare drops the hostname, and is slow to publish the replacement's.
    w.dns.set(T1, "nxdomain");
    await vi.advanceTimersByTimeAsync(HEALTH_MS + CONFIRM_MS + 5000);

    expect(w.tunnels[0].stop).toHaveBeenCalled();
    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    expect(bridge.status()).toBe("waiting");
    expect(bridge.wssUrl).toBe(own(T2));
    expect(await bridge.advertise(POD)).toBe(true);
    expect(advertised(w).at(-1)).toBe(wss(T2));
    expect(w.onReady).toHaveBeenCalledTimes(1);

    w.dns.set(T2, "published");
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);

    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledTimes(2);
    expect(w.onReady).toHaveBeenLastCalledWith(own(T2));

    const gone = lines(log.warn).filter((l) => l.includes("no longer reachable"));
    expect(gone).toHaveLength(1);
    expect(gone[0]).toContain(T1);
    expect(gone[0]).not.toContain(TOKEN);
    expect(log.error).not.toHaveBeenCalled();

    // And the replacement is watched in turn.
    await vi.advanceTimersByTimeAsync(3 * HEALTH_MS);
    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    bridge.stop();
  });

  it("does not replace a tunnel over a bad half minute", async () => {
    const w = makeWorld();
    w.dns.set(T1, "published");
    const { bridge, log } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);

    w.http.set(T1, 530);
    await vi.advanceTimersByTimeAsync(HEALTH_MS + CONFIRM_MS / 2); // mid-confirmation
    w.http.set(T1, 426);
    await vi.advanceTimersByTimeAsync(CONFIRM_MS + HEALTH_MS);

    expect(bridge.status()).toBe("ready");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("replaces a tunnel whose cloudflared process exited, without probing first", async () => {
    const w = makeWorld();
    w.dns.set(T1, "published");
    w.dns.set(T2, "published");
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);

    w.tunnels[0].running = false;
    await vi.advanceTimersByTimeAsync(HEALTH_MS + 1000);

    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(own(T2));
    expect(lines(log.warn).filter((l) => l.includes("cloudflared exited"))).toHaveLength(1);
    bridge.stop();
  });

  it("gives the one final message when no replacement is published either", async () => {
    const w = makeWorld();
    w.dns.set(T1, "published");
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);

    w.dns.set(T1, "nxdomain");
    await vi.advanceTimersByTimeAsync(HEALTH_MS + CONFIRM_MS + 3 * RECREATE_MS + 60_000);

    expect(bridge.status()).toBe("stalled");
    expect(w.startTunnel).toHaveBeenCalledTimes(4); // the original + three replacements
    const errors = lines(log.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("stopped being reachable");
    expect(errors[0]).toContain("has still not published the hostname of a replacement");
    expect(errors[0]).toContain("--insecure-bridge");
    expect(errors[0]).toContain("COMFYUI_MCP_TUNNEL_BACKEND=relay");
    // The last replacement stays open and advertised.
    expect(w.tunnels[3].stop).not.toHaveBeenCalled();
    expect(await bridge.advertise(POD)).toBe(true);
    bridge.stop();
  });
});

describe("a machine that cannot see the tunnel either way", () => {
  it("treats the tunnel as usable, with one warning, and never tears it down", async () => {
    const w = makeWorld();
    w.dns.set(T1, "blocked");
    w.http.set(T1, Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const { bridge, log, lines } = await setup(w);

    // A few inconclusive probes settle it; the window is not sat out.
    await vi.advanceTimersByTimeAsync(5000);

    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(advertised(w)).toEqual([wss(T1)]);
    expect(lines(log.warn).filter((l) => l.includes("could not confirm"))).toHaveLength(1);
    expect(lines(log.warn).filter((l) => l.includes("waiting on Cloudflare"))).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(10 * HEALTH_MS);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });
});

describe("a nameserver answer the system's resolver contradicts", () => {
  it("believes a tunnel that resolves and answers, before telling anyone it is slow", async () => {
    const w = makeWorld(); // nameservers: NXDOMAIN for t1, however long we ask
    w.recursive.set(T1, "published");
    const { bridge, log } = await setup(w);

    await vi.advanceTimersByTimeAsync(NOTICE_MS + PROBE_GAP_MS);

    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });
});

describe("a replacement cloudflared cannot be started", () => {
  it("paces its attempts and says that no replacement could be started", async () => {
    const w = makeWorld();
    w.dns.set(T1, "published");
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.status()).toBe("ready");

    // Cloudflare rate-limits quick-tunnel creation; cloudflared exits at once.
    const startTimes: number[] = [];
    w.startTunnel.mockImplementation(async () => {
      startTimes.push(Date.now());
      throw new Error("quick tunnel provisioning failed with status 429");
    });
    w.tunnels[0].running = false;
    await vi.advanceTimersByTimeAsync(HEALTH_MS + 3 * START_RETRY_MS + 5000);

    expect(bridge.status()).toBe("stalled");
    expect(startTimes).toHaveLength(3);
    expect(startTimes[1] - startTimes[0]).toBeGreaterThanOrEqual(START_RETRY_MS);
    expect(startTimes[2] - startTimes[1]).toBeGreaterThanOrEqual(START_RETRY_MS);
    const errors = lines(log.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("no replacement could be started");
    expect(errors[0]).toContain("status 429");
    expect(errors[0]).toContain("No tunnel is open now");
    expect(errors[0]).toContain("--insecure-bridge");
    // With no tunnel open there is no URL to send.
    expect(bridge.wssUrl).toBe("");
    expect(await bridge.advertise(POD)).toBe(false);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(startTimes).toHaveLength(3);
    expect(lines(log.error)).toHaveLength(1);
    bridge.stop();
  });
});

describe("stop()", () => {
  it("kills the tunnel and ends the wait and the health checks", async () => {
    const w = makeWorld();
    const { bridge } = await setup(w);
    await vi.advanceTimersByTimeAsync(2000);
    bridge.stop();
    const probes = w.resolveHostname.mock.calls.length;
    const sent = advertised(w).length;

    await vi.advanceTimersByTimeAsync(3 * RECREATE_MS);

    expect(bridge.status()).toBe("stopped");
    expect(bridge.wssUrl).toBe("");
    expect(w.tunnels[0].stop).toHaveBeenCalled();
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.resolveHostname.mock.calls.length).toBeLessThanOrEqual(probes + 1);
    expect(await bridge.advertise(POD)).toBe(false);
    expect(advertised(w)).toHaveLength(sent);
    expect(w.onReady).not.toHaveBeenCalled();
  });
});

describe("probeTunnelOnce", () => {
  const load = async () => (await import("../../services/tunnel-reachability.js")).probeTunnelOnce;

  it("NXDOMAIN is unpublished, and no request is made through a caching resolver", async () => {
    const probe = await load();
    const httpStatus = vi.fn();
    const r = await probe("t.tunnels.example", {
      resolveHostname: async () => {
        throw dnsError("ENOTFOUND");
      },
      httpStatus,
    });
    expect(r.state).toBe("unpublished");
    expect(httpStatus).not.toHaveBeenCalled();
  });

  it.each([
    [426, "reachable"],
    [401, "reachable"],
    [200, "reachable"],
    [530, "unpublished"],
    [502, "unknown"],
  ])("HTTP %i through a published hostname is %s", async (status, expected) => {
    const probe = await load();
    const r = await probe("t.tunnels.example", {
      resolveHostname: async () => ["192.0.2.10"],
      httpStatus: async () => status,
    });
    expect(r.state).toBe(expected);
  });

  it("falls back to an unpinned request when the nameservers cannot be asked", async () => {
    const probe = await load();
    const httpStatus = vi.fn(async () => 426);
    const r = await probe("t.tunnels.example", {
      resolveHostname: async () => {
        throw dnsError("ETIMEOUT");
      },
      httpStatus,
    });
    expect(r.state).toBe("reachable");
    expect(httpStatus).toHaveBeenCalledWith("t.tunnels.example", undefined, expect.any(Number));
  });

  it("a request that cannot resolve the hostname is unpublished; other failures are unknown", async () => {
    const probe = await load();
    const blocked = async () => {
      throw dnsError("ETIMEOUT");
    };
    const notFound = await probe("t.tunnels.example", {
      resolveHostname: blocked,
      httpStatus: async () => {
        throw dnsError("ENOTFOUND");
      },
    });
    const refused = await probe("t.tunnels.example", {
      resolveHostname: blocked,
      httpStatus: async () => {
        throw dnsError("ECONNREFUSED");
      },
    });
    expect(notFound.state).toBe("unpublished");
    expect(refused.state).toBe("unknown");
  });
});

describe("localResolverSees", () => {
  const load = async () => (await import("../../services/tunnel-reachability.js")).localResolverSees;

  it("is true once the resolver answers, false while it still says not found, undefined if it cannot be asked", async () => {
    const sees = await load();
    expect(await sees("t.tunnels.example", { resolveRecursive: async () => ["192.0.2.20"] })).toBe(true);
    expect(
      await sees("t.tunnels.example", {
        resolveRecursive: async () => {
          throw dnsError("ENOTFOUND");
        },
      }),
    ).toBe(false);
    expect(
      await sees("t.tunnels.example", {
        resolveRecursive: async () => {
          throw dnsError("ETIMEOUT");
        },
      }),
    ).toBeUndefined();
  });
});
