import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// cloudflared reports a quick tunnel as created and registered while Cloudflare
// never publishes its hostname: NXDOMAIN from every resolver including the
// zone's own nameservers, and HTTP 530 from the edge. The orchestrator used to
// print its "secure panel bridge ready" banner and advertise that dead URL every
// five seconds forever, with nothing in its output saying why the panel never
// connected. These tests pin the watchdog that replaced that: verify before
// advertising, replace a dead tunnel a bounded number of times, say so once.
//
// Nothing here touches the network: DNS, the HTTP request through the tunnel,
// the cloudflared process and the pod's advertise route are all faked, and time
// is vitest's.

const OLD_ENV = process.env;
const POD = "https://pod-3000.proxy.example";
const TOKEN = "tok-secret-0123456789";
const WINDOW_MS = 30_000;
const HEALTH_MS = 30_000;
const CONFIRM_MS = 15_000;
const START_RETRY_MS = 10_000;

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
      reachableWindowMs: WINDOW_MS,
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
  it("is ready at once: banner callback, one advertise, one tunnel, no waiting", async () => {
    const w = makeWorld();
    w.dns.set("t1.tunnels.example", "published");
    const { bridge } = await setup(w);

    // No timer has to fire for the happy path — only pending promises settle.
    await vi.advanceTimersByTimeAsync(0);

    const url = `wss://t1.tunnels.example/?token=${TOKEN}`;
    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(url);
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(w.onReady).toHaveBeenCalledWith(url);
    expect(advertised(w)).toEqual([url]);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    // The request through the tunnel is pinned to what DNS just answered.
    expect(w.httpStatus).toHaveBeenCalledWith("t1.tunnels.example", ["192.0.2.10"], expect.any(Number));
    bridge.stop();
  });

  it("returns before verification finishes, so start-up never waits on Cloudflare", async () => {
    const w = makeWorld(); // t1 is NXDOMAIN and stays that way
    const { bridge } = await setup(w);
    expect(bridge.status()).toBe("verifying");
    expect(w.onReady).not.toHaveBeenCalled();
    bridge.stop();
  });
});

describe("quick tunnel reachable after a retry", () => {
  it("keeps the same tunnel when its hostname appears inside the window", async () => {
    const w = makeWorld();
    const { bridge } = await setup(w);

    await vi.advanceTimersByTimeAsync(1500);
    expect(bridge.status()).toBe("verifying");
    // A heartbeat during verification must not hand the pod an unverified URL.
    expect(await bridge.advertise(POD)).toBe(false);
    expect(advertised(w)).toEqual([]);
    expect(w.onReady).not.toHaveBeenCalled();

    w.dns.set("t1.tunnels.example", "published");
    await vi.advanceTimersByTimeAsync(5000);

    expect(bridge.status()).toBe("ready");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(advertised(w)).toEqual([`wss://t1.tunnels.example/?token=${TOKEN}`]);
    expect(w.resolveHostname.mock.calls.length).toBeGreaterThan(1);
    bridge.stop();
  });

  it("waits out an edge that answers 530 before the tunnel's route is up", async () => {
    const w = makeWorld();
    w.dns.set("t1.tunnels.example", "published");
    w.http.set("t1.tunnels.example", 530);
    const { bridge } = await setup(w);

    await vi.advanceTimersByTimeAsync(2000);
    expect(bridge.status()).toBe("verifying");

    w.http.set("t1.tunnels.example", 426);
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.status()).toBe("ready");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    bridge.stop();
  });

  it("tears down a tunnel that never appears and uses the next one", async () => {
    const w = makeWorld();
    w.dns.set("t2.tunnels.example", "published");
    const { bridge, log, lines } = await setup(w);

    await vi.advanceTimersByTimeAsync(WINDOW_MS + 5000);

    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    expect(w.tunnels[0].stop).toHaveBeenCalled();
    expect(w.tunnels[1].stop).not.toHaveBeenCalled();
    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(w.onReady).toHaveBeenCalledWith(`wss://t2.tunnels.example/?token=${TOKEN}`);
    // The dead tunnel's URL never reached the pod.
    expect(advertised(w)).toEqual([`wss://t2.tunnels.example/?token=${TOKEN}`]);
    const replaced = lines(log.warn).filter((l) => l.includes("requesting a new tunnel"));
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toContain("t1.tunnels.example");
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });
});

describe("quick tunnel never reachable", () => {
  it("says so once, advertises nothing, prints no banner, and stops trying", async () => {
    const w = makeWorld(); // every hostname is NXDOMAIN
    const { bridge, log, lines } = await setup(w);

    await vi.advanceTimersByTimeAsync(3 * WINDOW_MS + 10_000);

    expect(bridge.status()).toBe("failed");
    expect(bridge.wssUrl).toBe("");
    expect(w.startTunnel).toHaveBeenCalledTimes(3);
    for (const t of w.tunnels) expect(t.stop).toHaveBeenCalled();
    expect(w.onReady).not.toHaveBeenCalled();

    const errors = lines(log.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Cloudflare never published its hostname");
    expect(errors[0]).toContain("on Cloudflare's side");
    expect(errors[0]).toContain("--insecure-bridge");
    expect(errors[0]).toContain("COMFYUI_MCP_INSECURE_BRIDGE=1");
    expect(errors[0]).toContain("COMFYUI_MCP_TUNNEL_BACKEND=relay");
    expect(errors[0]).toContain("t3.tunnels.example"); // hostname only
    expect(errors[0]).not.toContain("wss://");

    // The caching resolver is asked once per tunnel, at the end of its window —
    // never while a retry could still be poisoned by its negative cache.
    expect(w.resolveRecursive).toHaveBeenCalledTimes(3);

    // The orchestrator keeps calling advertise every 5 s and on every panel
    // hello. None of that may reach the pod, start a tunnel, or log again.
    for (let i = 0; i < 20; i += 1) {
      expect(await bridge.advertise(POD)).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(advertised(w)).toEqual([]);
    expect(w.fetchMock).not.toHaveBeenCalled();
    expect(w.startTunnel).toHaveBeenCalledTimes(3);
    expect(lines(log.error)).toHaveLength(1);
    bridge.stop();
  });

  it("treats a hostname that resolves but stays 530 at the edge the same way", async () => {
    const w = makeWorld();
    for (const n of [1, 2, 3]) {
      w.dns.set(`t${n}.tunnels.example`, "published");
      w.http.set(`t${n}.tunnels.example`, 530);
    }
    const { bridge, log, lines } = await setup(w);

    await vi.advanceTimersByTimeAsync(3 * WINDOW_MS + 10_000);

    expect(bridge.status()).toBe("failed");
    expect(lines(log.error)).toHaveLength(1);
    expect(advertised(w)).toEqual([]);
    expect(w.onReady).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("never logs the bridge token", async () => {
    const w = makeWorld();
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(3 * WINDOW_MS + 10_000);
    for (const line of [...lines(log.info), ...lines(log.warn), ...lines(log.error)]) {
      expect(line).not.toContain(TOKEN);
    }
    bridge.stop();
  });
});

describe("quick tunnel that dies later", () => {
  it("is reported once, dropped from the heartbeat, and replaced", async () => {
    const w = makeWorld();
    w.dns.set("t1.tunnels.example", "published");
    w.dns.set("t2.tunnels.example", "published");
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.status()).toBe("ready");

    // A few healthy checks: nothing changes, nothing is logged about it.
    await vi.advanceTimersByTimeAsync(3 * HEALTH_MS);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(lines(log.warn)).toEqual([]);

    // Cloudflare drops the hostname. Stretch the replacement's verification so
    // the gap between "dead" and "replaced" is observable.
    w.dns.set("t1.tunnels.example", "nxdomain");
    w.dns.set("t2.tunnels.example", "nxdomain");
    await vi.advanceTimersByTimeAsync(HEALTH_MS + CONFIRM_MS + 5000);

    expect(w.tunnels[0].stop).toHaveBeenCalled();
    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    expect(bridge.status()).toBe("verifying");
    expect(bridge.wssUrl).toBe("");
    const before = advertised(w).length;
    for (let i = 0; i < 3; i += 1) expect(await bridge.advertise(POD)).toBe(false);
    expect(advertised(w)).toHaveLength(before);

    w.dns.set("t2.tunnels.example", "published");
    await vi.advanceTimersByTimeAsync(5000);

    const next = `wss://t2.tunnels.example/?token=${TOKEN}`;
    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(next);
    expect(w.onReady).toHaveBeenCalledTimes(2);
    expect(w.onReady).toHaveBeenLastCalledWith(next);
    expect(advertised(w).at(-1)).toBe(next);

    const died = lines(log.warn).filter((l) => l.includes("no longer reachable"));
    expect(died).toHaveLength(1);
    expect(died[0]).toContain("t1.tunnels.example");
    expect(died[0]).not.toContain(TOKEN);
    expect(log.error).not.toHaveBeenCalled();

    // And the replacement is watched in turn.
    await vi.advanceTimersByTimeAsync(3 * HEALTH_MS);
    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    bridge.stop();
  });

  it("does not replace a tunnel over one bad look", async () => {
    const w = makeWorld();
    w.dns.set("t1.tunnels.example", "published");
    const { bridge, log } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);

    w.http.set("t1.tunnels.example", 530);
    await vi.advanceTimersByTimeAsync(HEALTH_MS + 1000); // first failed check
    w.http.set("t1.tunnels.example", 426);
    await vi.advanceTimersByTimeAsync(CONFIRM_MS + HEALTH_MS);

    expect(bridge.status()).toBe("ready");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("replaces a tunnel whose cloudflared process exited, without probing first", async () => {
    const w = makeWorld();
    w.dns.set("t1.tunnels.example", "published");
    w.dns.set("t2.tunnels.example", "published");
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);

    w.tunnels[0].running = false;
    await vi.advanceTimersByTimeAsync(HEALTH_MS + 1000);

    expect(w.startTunnel).toHaveBeenCalledTimes(2);
    expect(bridge.wssUrl).toBe(`wss://t2.tunnels.example/?token=${TOKEN}`);
    expect(lines(log.warn).filter((l) => l.includes("cloudflared exited"))).toHaveLength(1);
    bridge.stop();
  });

  it("gives the one final message when no replacement comes up either", async () => {
    const w = makeWorld();
    w.dns.set("t1.tunnels.example", "published");
    const { bridge, log, lines } = await setup(w);
    await vi.advanceTimersByTimeAsync(0);

    w.dns.set("t1.tunnels.example", "nxdomain");
    await vi.advanceTimersByTimeAsync(HEALTH_MS + CONFIRM_MS + 3 * WINDOW_MS + 20_000);

    expect(bridge.status()).toBe("failed");
    expect(w.startTunnel).toHaveBeenCalledTimes(4); // the original + three replacements
    const errors = lines(log.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("stopped being reachable");
    expect(errors[0]).toContain("--insecure-bridge");
    expect(errors[0]).toContain("COMFYUI_MCP_TUNNEL_BACKEND=relay");
    expect(await bridge.advertise(POD)).toBe(false);
    bridge.stop();
  });
});

describe("a machine that cannot see the tunnel either way", () => {
  it("advertises anyway, with one warning, and never tears the tunnel down", async () => {
    const w = makeWorld();
    w.dns.set("t1.tunnels.example", "blocked");
    w.http.set("t1.tunnels.example", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const { bridge, log, lines } = await setup(w);

    // A few inconclusive probes settle it; the full window is not sat out.
    await vi.advanceTimersByTimeAsync(5000);

    expect(bridge.status()).toBe("ready");
    expect(w.onReady).toHaveBeenCalledTimes(1);
    expect(advertised(w)).toEqual([`wss://t1.tunnels.example/?token=${TOKEN}`]);
    expect(lines(log.warn).filter((l) => l.includes("could not confirm"))).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10 * HEALTH_MS);
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });
});

describe("a nameserver answer the system's resolver contradicts", () => {
  it("keeps a tunnel that resolves and answers, whatever the nameservers said", async () => {
    const w = makeWorld(); // nameservers: NXDOMAIN for t1, all window long
    w.recursive.set("t1.tunnels.example", "published");
    const { bridge, log } = await setup(w);

    await vi.advanceTimersByTimeAsync(WINDOW_MS + 5000);

    expect(bridge.status()).toBe("ready");
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.tunnels[0].stop).not.toHaveBeenCalled();
    expect(advertised(w)).toEqual([`wss://t1.tunnels.example/?token=${TOKEN}`]);
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });
});

describe("a replacement cloudflared cannot be started", () => {
  it("paces its attempts and says that no replacement could be started", async () => {
    const w = makeWorld();
    w.dns.set("t1.tunnels.example", "published");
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

    expect(bridge.status()).toBe("failed");
    expect(startTimes).toHaveLength(3);
    expect(startTimes[1] - startTimes[0]).toBeGreaterThanOrEqual(START_RETRY_MS);
    expect(startTimes[2] - startTimes[1]).toBeGreaterThanOrEqual(START_RETRY_MS);
    const errors = lines(log.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("no replacement could be started");
    expect(errors[0]).toContain("status 429");
    expect(errors[0]).toContain("--insecure-bridge");
    expect(await bridge.advertise(POD)).toBe(false);
    bridge.stop();
  });
});

describe("stop()", () => {
  it("kills the tunnel and ends verification and health checks", async () => {
    const w = makeWorld();
    const { bridge } = await setup(w);
    await vi.advanceTimersByTimeAsync(2000);
    bridge.stop();
    const probes = w.resolveHostname.mock.calls.length;

    await vi.advanceTimersByTimeAsync(5 * WINDOW_MS);

    expect(bridge.status()).toBe("stopped");
    expect(w.tunnels[0].stop).toHaveBeenCalled();
    expect(w.startTunnel).toHaveBeenCalledTimes(1);
    expect(w.resolveHostname.mock.calls.length).toBeLessThanOrEqual(probes + 1);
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
