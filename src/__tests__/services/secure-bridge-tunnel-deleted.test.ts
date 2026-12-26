import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Cloudflare deletes a quick tunnel that has had no connection for a while: a
// network drop, a laptop that slept. cloudflared does not exit when that
// happens. Once the network is back it retries the registration every few
// seconds, for ever, and every attempt is refused with "Unauthorized: Tunnel not
// found".
//
// In the field (`connect` against a remote https ComfyUI) that went on for 25
// minutes: more than 95 refusals in cloudflared's output, while the orchestrator
// re-advertised the dead wss:// URL to the pod every 5 seconds and logged
// "advertised the secure bridge URL to the pod panel" each time. The panel tab
// kept dialling a hostname that no longer existed. Only stopping `connect` and
// running it again, which made a new tunnel, fixed it.
//
// These tests pin what replaced that: the dead URL stops being advertised the
// moment cloudflared says the tunnel is gone, one line says what happened, a new
// tunnel is requested and its URL advertised; replacements are rationed, with a
// plain last message when the ration is spent; and a network drop cloudflared
// recovers from by itself changes nothing.
//
// The `cloudflared` package is faked, so no binary is run and no tunnel is ever
// created: the real startQuickTunnel reads the fake's stderr. DNS, the request
// through the tunnel and the pod's advertise route are faked too, and time is
// vitest's.

const h = vi.hoisted(() => {
  const { EventEmitter } = require("node:events") as typeof import("node:events");
  class FakeCloudflared extends EventEmitter {
    host = "";
    stopped = false;
    stop = vi.fn(() => {
      this.stopped = true;
    });
    /** Print lines on stderr, as cloudflared does. */
    say(...lines: string[]): void {
      for (const line of lines) this.emit("stderr", line);
    }
  }
  const world = {
    /** Every cloudflared started so far, successful or not. */
    started: [] as FakeCloudflared[],
    /** Clock readings (ms) at which each cloudflared was started. */
    startedAt: [] as number[],
    /** "ok": report a tunnel URL at once. "refused": exit before any URL.
     *  "hold": stay silent until the test calls open(). */
    mode: "ok" as "ok" | "refused" | "hold",
    opened: 0,
  };
  const open = (t: FakeCloudflared): void => {
    world.opened += 1;
    t.host = `t${world.opened}.tunnels.example`;
    t.emit("url", `https://${t.host}`);
  };
  return { FakeCloudflared, world, open };
});

vi.mock("cloudflared", () => ({
  bin: "/fake/cloudflared",
  install: vi.fn(async (to: string) => to),
  use: vi.fn(),
  Tunnel: {
    quick: () => {
      const t = new h.FakeCloudflared();
      h.world.started.push(t);
      h.world.startedAt.push(Date.now());
      const mode = h.world.mode;
      // After startQuickTunnel has attached its listeners.
      queueMicrotask(() => {
        if (mode === "ok") h.open(t);
        else if (mode === "refused") t.emit("exit", 1, null);
      });
      return t;
    },
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (p: string) => (p === "/fake/cloudflared" ? true : actual.existsSync(p)),
  };
});

import {
  NETWORK_UNREACHABLE,
  NO_NETWORK_ACTIVITY,
  REGISTERED,
  RETRYING,
  SERVE_TUNNEL_ERROR,
  TUNNEL_NOT_FOUND,
} from "../helpers/cloudflared-lines.js";

const OLD_ENV = process.env;
const POD = "https://pod-3000.proxy.example";
const TOKEN = "tok-secret-0123456789";
const TICKET = "ticket-0123456789";
const HEALTH_MS = 30_000;
const START_RETRY_MS = 10_000;
const DELETED_LIMIT = 3;
const DELETED_WINDOW_MS = 30 * 60_000;
const DELETED_BACKOFF_MS = 30_000;
const RECREATE_MS = 10 * 60_000;
/** Longer than the slowest gap between two probes of a waiting tunnel. */
const PROBE_GAP_MS = 6000;
const host = (n: number): string => `t${n}.tunnels.example`;
const wss = (n: number): string => `wss://${host(n)}/?token=${TICKET}&proof=1`;
/** The URL shown to the user on this machine, with the real token. */
const own = (n: number): string => `wss://${host(n)}/?token=${TOKEN}`;

function dnsError(code: string): Error {
  return Object.assign(new Error(`queryA ${code}`), { code });
}

/** Hostnames Cloudflare has NOT published; every other tunnel resolves at once. */
const unpublished = new Set<string>();
const fetchMock = vi.fn();
const onReady = vi.fn();

/** URLs sent to the pod's advertise_bridge route so far. */
function advertised(): string[] {
  return fetchMock.mock.calls
    .filter(([u]) => String(u).includes("/comfyui_mcp_panel/advertise_bridge"))
    .map(([, init]) => (JSON.parse(String((init as RequestInit).body)) as { url: string }).url);
}

async function setup(extra: Record<string, unknown> = {}) {
  vi.stubGlobal("fetch", fetchMock);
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
  const resolve = async (name: string): Promise<string[]> => {
    if (unpublished.has(name)) throw dnsError("ENOTFOUND");
    return ["192.0.2.10"];
  };
  const bridge = await setupSecureBridge({
    bridgePort: 9199,
    comfyuiUrl: POD,
    token: TOKEN,
    ticket: TICKET,
    bridge: {} as never,
    onReady,
    // No startTunnel here: the real startQuickTunnel runs, over the fake package.
    tunnelWatch: {
      probe: { resolveHostname: resolve, resolveRecursive: resolve, httpStatus: async () => 426 },
      startRetryDelayMs: START_RETRY_MS,
      recreateAfterMs: RECREATE_MS,
      maxTunnelAttempts: 3,
      healthIntervalMs: HEALTH_MS,
      deletedReplaceLimit: DELETED_LIMIT,
      deletedReplaceWindowMs: DELETED_WINDOW_MS,
      deletedReplaceBackoffMs: DELETED_BACKOFF_MS,
      ...extra,
    },
  });
  const lines = (spy: ReturnType<typeof vi.spyOn>): string[] => spy.mock.calls.map((c) => String(c[0]));
  /** Lines the bridge itself logged, without cloudflared's echoed output. */
  const said = (spy: ReturnType<typeof vi.spyOn>): string[] => lines(spy).filter((l) => !l.startsWith("[tunnel]"));
  return { bridge, log, lines, said };
}

/** The cloudflared serving tunnel number `n` (1-based, in start order). */
const cloudflared = (n: number) => h.world.started[n - 1];

/** What cloudflared prints once the network is back and its tunnel is gone. */
function sayDeleted(n: number): void {
  cloudflared(n).say(TUNNEL_NOT_FOUND, RETRYING, TUNNEL_NOT_FOUND, RETRYING);
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  h.world.started.length = 0;
  h.world.startedAt.length = 0;
  h.world.mode = "ok";
  h.world.opened = 0;
  unpublished.clear();
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 });
  onReady.mockReset();
  process.env = { ...OLD_ENV };
  process.env.COMFYUI_URL = "http://127.0.0.1:8188";
  delete process.env.COMFYUI_MCP_TUNNEL_BACKEND;
  delete process.env.COMFYUI_MCP_RELAY_URL;
  // The pairing key store must not be the developer's real one.
  process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE = join(
    mkdtempSync(join(tmpdir(), "tunnel-deleted-")),
    "bridge-pairing.json",
  );
});

afterEach(() => {
  vi.useRealTimers();
  process.env = OLD_ENV;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a network drop that cloudflared recovers from by itself", () => {
  it("keeps the tunnel, keeps advertising the same URL, and says nothing", async () => {
    const { bridge, said, log } = await setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.status()).toBe("ready");
    cloudflared(1).say(REGISTERED);

    // Fifteen minutes without a network, as cloudflared reports it.
    cloudflared(1).say(SERVE_TUNNEL_ERROR, RETRYING);
    for (let i = 0; i < 30; i += 1) {
      cloudflared(1).say(i % 6 === 5 ? NO_NETWORK_ACTIVITY : NETWORK_UNREACHABLE, RETRYING);
      await vi.advanceTimersByTimeAsync(HEALTH_MS);
    }
    cloudflared(1).say(REGISTERED);
    await vi.advanceTimersByTimeAsync(5 * HEALTH_MS);

    expect(h.world.started).toHaveLength(1);
    expect(cloudflared(1).stop).not.toHaveBeenCalled();
    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(own(1));
    expect(await bridge.advertise(POD)).toBe(true);
    expect(new Set(advertised())).toEqual(new Set([wss(1)]));
    expect(said(log.warn)).toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("is not tipped over by one stray refusal followed by a successful registration", async () => {
    const { bridge, said, log } = await setup();
    await vi.advanceTimersByTimeAsync(0);

    cloudflared(1).say(TUNNEL_NOT_FOUND, RETRYING, REGISTERED);
    await vi.advanceTimersByTimeAsync(HEALTH_MS);
    cloudflared(1).say(TUNNEL_NOT_FOUND, RETRYING, REGISTERED);
    await vi.advanceTimersByTimeAsync(HEALTH_MS);

    expect(h.world.started).toHaveLength(1);
    expect(bridge.wssUrl).toBe(own(1));
    expect(said(log.warn)).toEqual([]);
    bridge.stop();
  });
});

describe("a quick tunnel that Cloudflare has deleted", () => {
  it("stops advertising the dead URL, starts a new tunnel, advertises that, and says so once", async () => {
    const { bridge, said, log } = await setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.status()).toBe("ready");
    expect(advertised()).toEqual([wss(1)]);
    expect(onReady).toHaveBeenCalledTimes(1);

    // The network goes away, comes back, and the edge no longer knows the tunnel.
    cloudflared(1).say(SERVE_TUNNEL_ERROR, RETRYING);
    for (let i = 0; i < 10; i += 1) cloudflared(1).say(NETWORK_UNREACHABLE, RETRYING);
    expect(bridge.wssUrl).toBe(own(1)); // no verdict yet: nothing about the tunnel was said
    h.world.mode = "hold"; // the replacement's URL is not known yet
    sayDeleted(1);

    // At once, before anything is awaited: the old cloudflared is stopped and
    // there is no URL to hand out.
    expect(cloudflared(1).stop).toHaveBeenCalledTimes(1);
    expect(bridge.wssUrl).toBe("");
    expect(bridge.status()).toBe("waiting");
    const before = advertised().length;
    expect(await bridge.advertise(POD)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000); // four orchestrator re-advertise ticks' worth
    expect(await bridge.advertise(POD)).toBe(false);
    expect(advertised()).toHaveLength(before);

    // Exactly one new cloudflared was started, straight away.
    expect(h.world.started).toHaveLength(2);
    expect(h.world.startedAt[1] - h.world.startedAt[0]).toBeLessThan(1000);

    // Its tunnel comes up: the new URL is what the pod gets from now on.
    h.open(cloudflared(2));
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);
    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(own(2));
    expect(advertised().slice(before)).toEqual([wss(2)]);
    expect(await bridge.advertise(POD)).toBe(true);
    expect(advertised().at(-1)).toBe(wss(2));
    expect(onReady).toHaveBeenCalledTimes(2);
    expect(onReady).toHaveBeenLastCalledWith(own(2));

    const warnings = said(log.warn);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`Cloudflare deleted quick tunnel ${host(1)}`);
    expect(warnings[0]).toContain("Tunnel not found");
    expect(warnings[0]).toContain("stopped advertising it");
    expect(warnings[0]).toContain("is requesting a new tunnel now");
    expect(warnings[0]).toContain("Nothing needs doing");
    expect(warnings[0]).not.toContain(TOKEN);
    expect(log.error).not.toHaveBeenCalled();

    // The replacement is watched like any other tunnel, and nothing else starts.
    await vi.advanceTimersByTimeAsync(10 * HEALTH_MS);
    expect(h.world.started).toHaveLength(2);
    expect(cloudflared(2).stop).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("is replaced even while its hostname was still waiting to be published", async () => {
    unpublished.add(host(1));
    const { bridge, said, log } = await setup();
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.status()).toBe("waiting");

    sayDeleted(1);
    await vi.advanceTimersByTimeAsync(2 * PROBE_GAP_MS);

    // One replacement, not two: the wait that was running for tunnel 1 must not
    // also start a tunnel when it notices its cloudflared was stopped.
    expect(h.world.started).toHaveLength(2);
    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(own(2));
    expect(advertised().at(-1)).toBe(wss(2));
    expect(said(log.warn).filter((l) => l.includes("Cloudflare deleted quick tunnel"))).toHaveLength(1);
    expect(said(log.warn).some((l) => l.includes("exited before its hostname was published"))).toBe(false);
    bridge.stop();
  });

  it("is not double-handled by the health check that was looking at it", async () => {
    const { bridge, said, log } = await setup();
    await vi.advanceTimersByTimeAsync(0);

    // Cloudflare withdraws the hostname too, so the slow health check starts its
    // own confirmation window; cloudflared's verdict lands in the middle of it.
    unpublished.add(host(1));
    await vi.advanceTimersByTimeAsync(HEALTH_MS + 10_000);
    sayDeleted(1);
    await vi.advanceTimersByTimeAsync(3 * HEALTH_MS + 60_000);

    expect(h.world.started).toHaveLength(2);
    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(own(2));
    expect(said(log.warn)).toHaveLength(1);
    expect(said(log.warn)[0]).toContain("Cloudflare deleted quick tunnel");
    bridge.stop();
  });
});

describe("replacing deleted tunnels is rationed", () => {
  it("waits longer before each replacement, then stops and says what to do", async () => {
    const { bridge, said, log } = await setup();
    await vi.advanceTimersByTimeAsync(0);

    // Tunnels 1, 2 and 3 are each deleted a minute after coming up.
    for (let n = 1; n <= DELETED_LIMIT; n += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      const deletedAt = Date.now();
      sayDeleted(n);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(h.world.started).toHaveLength(n + 1);
      expect(bridge.wssUrl).toBe(own(n + 1));
      // Immediately, then after 30 s, then after 60 s.
      const waited = h.world.startedAt[n] - deletedAt;
      const expected = n === 1 ? 0 : DELETED_BACKOFF_MS * 2 ** (n - 2);
      expect(waited).toBeGreaterThanOrEqual(expected);
      expect(waited).toBeLessThan(expected + 1000);
    }
    const notices = said(log.warn).filter((l) => l.includes("Cloudflare deleted quick tunnel"));
    expect(notices).toHaveLength(DELETED_LIMIT);
    expect(notices[0]).toContain("is requesting a new tunnel now");
    expect(notices[1]).toContain("will request a new tunnel in 30 seconds");
    expect(notices[2]).toContain("will request a new tunnel in 60 seconds");
    expect(log.error).not.toHaveBeenCalled();

    // The fourth deletion inside half an hour is not replaced.
    sayDeleted(DELETED_LIMIT + 1);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);

    expect(h.world.started).toHaveLength(DELETED_LIMIT + 1);
    expect(cloudflared(DELETED_LIMIT + 1).stop).toHaveBeenCalled();
    expect(bridge.status()).toBe("stalled");
    expect(bridge.wssUrl).toBe("");
    const sent = advertised().length;
    expect(await bridge.advertise(POD)).toBe(false);
    expect(advertised()).toHaveLength(sent);

    const errors = said(log.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("has deleted this session's quick tunnel 4 times in the last 30 minutes");
    expect(errors[0]).toContain(host(DELETED_LIMIT + 1));
    expect(errors[0]).toContain("stopped requesting replacements");
    expect(errors[0]).toContain("No tunnel is open now");
    expect(errors[0]).toContain("run the same connect command again");
    expect(errors[0]).toContain("COMFYUI_MCP_TUNNEL_BACKEND=relay");
    expect(errors[0]).not.toContain(TOKEN);
    // The last notice is the error, not a fourth "requesting a new tunnel".
    expect(said(log.warn).filter((l) => l.includes("Cloudflare deleted quick tunnel"))).toHaveLength(DELETED_LIMIT);
    bridge.stop();
  });

  it("does not count deletions that are far apart against each other", async () => {
    const { bridge, said, log } = await setup();
    await vi.advanceTimersByTimeAsync(0);

    // A laptop that sleeps every hour, all day: each one is replaced at once.
    for (let n = 1; n <= 8; n += 1) {
      await vi.advanceTimersByTimeAsync(DELETED_WINDOW_MS + 60_000);
      const deletedAt = Date.now();
      sayDeleted(n);
      await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);
      expect(h.world.started).toHaveLength(n + 1);
      expect(h.world.startedAt[n] - deletedAt).toBeLessThan(1000);
      expect(bridge.status()).toBe("ready");
      expect(bridge.wssUrl).toBe(own(n + 1));
    }
    expect(said(log.warn).every((l) => l.includes("is requesting a new tunnel now"))).toBe(true);
    expect(log.error).not.toHaveBeenCalled();
    bridge.stop();
  });

  it("backs off when Cloudflare refuses the replacement, and stops after three tries", async () => {
    const { bridge, said, log } = await setup();
    await vi.advanceTimersByTimeAsync(0);

    // Cloudflare rate-limits quick-tunnel creation; cloudflared exits at once.
    h.world.mode = "refused";
    sayDeleted(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    // Three attempts: at once, 10 s later, 20 s after that. Never a tight loop.
    expect(h.world.started).toHaveLength(4);
    const gaps = [2, 3].map((i) => h.world.startedAt[i] - h.world.startedAt[i - 1]);
    expect(gaps[0]).toBeGreaterThanOrEqual(START_RETRY_MS);
    expect(gaps[1]).toBeGreaterThanOrEqual(2 * START_RETRY_MS);

    expect(bridge.status()).toBe("stalled");
    expect(bridge.wssUrl).toBe("");
    expect(await bridge.advertise(POD)).toBe(false);
    const errors = said(log.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("no replacement could be started");
    expect(errors[0]).toContain("No tunnel is open now");
    expect(errors[0]).toContain("restart comfyui-mcp to try again");

    // And it stays stopped: no cloudflared is started behind the user's back.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(h.world.started).toHaveLength(4);
    expect(said(log.error)).toHaveLength(1);
    bridge.stop();
  });

  it("recovers when only the first replacement attempt is refused", async () => {
    const { bridge, log, said } = await setup();
    await vi.advanceTimersByTimeAsync(0);

    h.world.mode = "refused";
    sayDeleted(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.world.started).toHaveLength(2);
    h.world.mode = "ok";
    await vi.advanceTimersByTimeAsync(START_RETRY_MS + PROBE_GAP_MS);

    expect(h.world.started).toHaveLength(3);
    expect(bridge.status()).toBe("ready");
    expect(bridge.wssUrl).toBe(own(2));
    expect(advertised().at(-1)).toBe(wss(2));
    expect(said(log.error)).toEqual([]);
    bridge.stop();
  });

  it("starts nothing if the bridge is stopped while a replacement is waiting its turn", async () => {
    const { bridge } = await setup();
    await vi.advanceTimersByTimeAsync(0);
    sayDeleted(1);
    await vi.advanceTimersByTimeAsync(PROBE_GAP_MS);
    expect(h.world.started).toHaveLength(2);

    sayDeleted(2); // second deletion: its replacement waits 30 s
    await vi.advanceTimersByTimeAsync(DELETED_BACKOFF_MS / 2);
    bridge.stop();
    await vi.advanceTimersByTimeAsync(10 * DELETED_BACKOFF_MS);

    expect(h.world.started).toHaveLength(2);
    expect(bridge.status()).toBe("stopped");
    expect(await bridge.advertise(POD)).toBe(false);
  });
});
