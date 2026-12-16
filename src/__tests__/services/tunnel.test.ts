import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mock the `cloudflared` package so no real binary is installed or spawned and
// no network/tunnel is created. We capture the args passed to Tunnel.quick and
// drive the fake tunnel's events by hand.
// ---------------------------------------------------------------------------

// vi.mock is hoisted above imports, so the mock state and the fake Tunnel must
// be created with vi.hoisted() to be available inside the factory. The require
// of node:events also happens here so it is ready before the factory runs.
const h = vi.hoisted(() => {
  const { EventEmitter } = require("node:events") as typeof import("node:events");
  class FakeTunnel extends EventEmitter {
    stop = vi.fn();
  }
  const quickCalls: Array<{ url?: string; options?: Record<string, unknown> }> = [];
  const installMock = vi.fn(async (to: string) => to);
  const useMock = vi.fn();
  const state: { lastTunnel: FakeTunnel | null } = { lastTunnel: null };
  return { FakeTunnel, quickCalls, installMock, useMock, state };
});

const { quickCalls, installMock, useMock, state } = h;

vi.mock("cloudflared", () => ({
  // Pretend the bundled binary exists so ensureBinary() is a no-op.
  bin: "/fake/cloudflared",
  install: h.installMock,
  use: h.useMock,
  Tunnel: {
    quick: (url?: string, options?: Record<string, unknown>) => {
      h.quickCalls.push({ url, options });
      const t = new h.FakeTunnel();
      h.state.lastTunnel = t;
      return t;
    },
  },
}));

// Make ensureBinary believe the bundled binary is present.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (p: string) => (p === "/fake/cloudflared" ? true : actual.existsSync(p)),
  };
});

import {
  createTunnelGoneDetector,
  startQuickTunnel,
  TUNNEL_GONE_AFTER_REJECTIONS,
  type QuickTunnel,
} from "../../services/tunnel.js";
import { waitFor } from "../helpers/wait-for.js";
import {
  NETWORK_UNREACHABLE,
  NO_NETWORK_ACTIVITY,
  REGISTERED,
  RETRYING,
  SERVE_TUNNEL_ERROR,
  TUNNEL_NOT_FOUND,
} from "../helpers/cloudflared-lines.js";

describe("startQuickTunnel", () => {
  beforeEach(() => {
    quickCalls.length = 0;
    installMock.mockClear();
    useMock.mockClear();
    state.lastTunnel = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("wires Tunnel.quick with the local URL and the expected args, and resolves on `url`", async () => {
    const promise = startQuickTunnel(8765);

    // Tunnel.quick should be invoked synchronously after ensureBinary().
    await waitFor(() => expect(quickCalls).toHaveLength(1));

    const call = quickCalls[0];
    expect(call.url).toBe("http://localhost:8765");
    expect(call.options).toEqual({
      "--config": process.platform === "win32" ? "NUL" : "/dev/null",
      "--edge-ip-version": "4",
    });

    // Did NOT need to install since the bundled binary "exists".
    expect(installMock).not.toHaveBeenCalled();

    // Emit the url event -> promise resolves with the public URL.
    state.lastTunnel!.emit("url", "https://random-poc.trycloudflare.com");

    const handle = await promise;
    expect(handle.url).toBe("https://random-poc.trycloudflare.com");
    expect(handle.getState()).toMatchObject({
      status: "running",
      url: "https://random-poc.trycloudflare.com",
    });
  });

  it.each(["0.0.0.0", "::"])(
    "uses IPv4 loopback when the server binds the wildcard address (%s)",
    async (host) => {
      const promise = startQuickTunnel(9100, host);

      await waitFor(() => expect(quickCalls).toHaveLength(1));
      expect(quickCalls[0].url).toBe("http://127.0.0.1:9100");

      state.lastTunnel!.emit("url", "https://wildcard.trycloudflare.com");
      await expect(promise).resolves.toMatchObject({
        url: "https://wildcard.trycloudflare.com",
      });
    },
  );

  it.each(["::1", "2001:db8::7"])(
    "brackets an IPv6 origin host for the tunnel URL (%s)",
    async (host) => {
      const promise = startQuickTunnel(9101, host);

      await waitFor(() => expect(quickCalls).toHaveLength(1));
      expect(quickCalls[0].url).toBe(`http://[${host}]:9101`);

      state.lastTunnel!.emit("url", "https://ipv6.trycloudflare.com");
      await expect(promise).resolves.toMatchObject({
        url: "https://ipv6.trycloudflare.com",
      });
    },
  );

  it("stop() tears down the tunnel and marks state stopped", async () => {
    const promise = startQuickTunnel(9000);
    await waitFor(() => expect(quickCalls).toHaveLength(1));
    state.lastTunnel!.emit("url", "https://abc.trycloudflare.com");
    const handle = await promise;

    handle.stop();
    expect(state.lastTunnel!.stop).toHaveBeenCalledTimes(1);
    expect(handle.getState().status).toBe("stopped");
  });

  it("rejects when the tunnel errors before becoming ready", async () => {
    const promise = startQuickTunnel(9100);
    await waitFor(() => expect(quickCalls).toHaveLength(1));
    state.lastTunnel!.emit("error", new Error("boom"));
    await expect(promise).rejects.toThrow(/boom/);
  });

  it("rejects when cloudflared exits before the url event", async () => {
    const promise = startQuickTunnel(9200);
    await waitFor(() => expect(quickCalls).toHaveLength(1));
    state.lastTunnel!.emit("exit", 1, null);
    await expect(promise).rejects.toThrow(/exited before tunnel was ready/);
  });
});

// Cloudflare deletes a quick tunnel that has had no connection for a while.
// cloudflared does not exit: once the network is back it retries the
// registration for ever and is refused each time with "Tunnel not found". In the
// field that went on for 25 minutes with the dead hostname advertised to the pod
// throughout. A dropped network on its own looks different (dial errors, then
// "Registered tunnel connection") and must never be mistaken for it.

describe("createTunnelGoneDetector", () => {
  it("answers true on the refusal that completes the run, and only once", () => {
    const gone = createTunnelGoneDetector();
    const answers: boolean[] = [];
    for (let i = 0; i < TUNNEL_GONE_AFTER_REJECTIONS + 3; i += 1) {
      answers.push(gone(TUNNEL_NOT_FOUND));
      gone(RETRYING);
    }
    expect(answers.indexOf(true)).toBe(TUNNEL_GONE_AFTER_REJECTIONS - 1);
    expect(answers.filter(Boolean)).toHaveLength(1);
  });

  it("never fires on a network drop, however long cloudflared keeps retrying", () => {
    const gone = createTunnelGoneDetector();
    const answers = [gone(SERVE_TUNNEL_ERROR), gone(RETRYING)];
    for (let i = 0; i < 60; i += 1) {
      answers.push(gone(i % 5 === 0 ? NO_NETWORK_ACTIVITY : NETWORK_UNREACHABLE), gone(RETRYING));
    }
    answers.push(gone(REGISTERED));
    expect(answers).not.toContain(true);
  });

  it("starts the count over when a registration succeeds in between", () => {
    const gone = createTunnelGoneDetector(2);
    expect(gone(TUNNEL_NOT_FOUND)).toBe(false);
    expect(gone(REGISTERED)).toBe(false);
    expect(gone(TUNNEL_NOT_FOUND)).toBe(false);
    expect(gone(TUNNEL_NOT_FOUND)).toBe(true);
  });

  it("is not moved by dial errors between two refusals", () => {
    // The network flaps again after the first refusal: still two refusals, no
    // registration, so the tunnel is gone.
    const gone = createTunnelGoneDetector(2);
    expect(gone(TUNNEL_NOT_FOUND)).toBe(false);
    expect(gone(NETWORK_UNREACHABLE)).toBe(false);
    expect(gone(RETRYING)).toBe(false);
    expect(gone(TUNNEL_NOT_FOUND)).toBe(true);
  });
});

describe("startQuickTunnel: a tunnel Cloudflare deletes", () => {
  beforeEach(() => {
    quickCalls.length = 0;
    state.lastTunnel = null;
  });

  async function runningTunnel(): Promise<{ handle: QuickTunnel; say: (...lines: string[]) => void }> {
    const promise = startQuickTunnel(9199, "127.0.0.1");
    await waitFor(() => expect(quickCalls).toHaveLength(1));
    const fake = state.lastTunnel!;
    fake.emit("url", "https://gone-test.trycloudflare.com");
    fake.emit("stderr", REGISTERED);
    const handle = await promise;
    return { handle, say: (...lines) => lines.forEach((line) => fake.emit("stderr", line)) };
  }

  it("stays running through a network drop that cloudflared recovers from", async () => {
    const { handle, say } = await runningTunnel();
    const onGone = vi.fn();
    handle.onGone!(onGone);

    say(SERVE_TUNNEL_ERROR, RETRYING);
    for (let i = 0; i < 55; i += 1) say(NETWORK_UNREACHABLE, RETRYING);
    say(NO_NETWORK_ACTIVITY, RETRYING, REGISTERED);

    expect(handle.getState().status).toBe("running");
    expect(onGone).not.toHaveBeenCalled();
    handle.stop();
  });

  it("reports the tunnel gone, once, when the edge keeps answering Tunnel not found", async () => {
    const { handle, say } = await runningTunnel();
    const onGone = vi.fn();
    handle.onGone!(onGone);

    for (let i = 0; i < 20; i += 1) say(NETWORK_UNREACHABLE, RETRYING);
    say(TUNNEL_NOT_FOUND, RETRYING);
    expect(handle.getState().status).toBe("running"); // one refusal is not yet a verdict
    expect(onGone).not.toHaveBeenCalled();

    say(TUNNEL_NOT_FOUND, RETRYING);
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone.mock.calls[0][0]).toContain("Tunnel not found");
    expect(handle.getState()).toMatchObject({ status: "gone", url: null });
    expect(handle.getState().error).toContain("Tunnel not found");
    // The owner decides what happens to cloudflared; the helper does not kill it.
    expect(state.lastTunnel!.stop).not.toHaveBeenCalled();

    for (let i = 0; i < 10; i += 1) say(TUNNEL_NOT_FOUND, RETRYING);
    expect(onGone).toHaveBeenCalledTimes(1);

    handle.stop();
    expect(handle.getState().status).toBe("stopped");
  });

  it("sees the refusals when cloudflared's output arrives as one chunk", async () => {
    const { handle, say } = await runningTunnel();
    const onGone = vi.fn();
    handle.onGone!(onGone);
    say([TUNNEL_NOT_FOUND, RETRYING, TUNNEL_NOT_FOUND, RETRYING, ""].join("\n"));
    expect(onGone).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it("tells a listener that subscribes after the fact", async () => {
    const { handle, say } = await runningTunnel();
    say(TUNNEL_NOT_FOUND, TUNNEL_NOT_FOUND);
    expect(handle.getState().status).toBe("gone");

    const late = vi.fn();
    handle.onGone!(late);
    expect(late).not.toHaveBeenCalled(); // never re-entrant
    await Promise.resolve();
    expect(late).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it("does not call a listener for a tunnel that was stopped first", async () => {
    const { handle, say } = await runningTunnel();
    const onGone = vi.fn();
    handle.onGone!(onGone);
    handle.stop();
    // A stopped fake no longer has our stderr listener; nothing can arrive.
    say(TUNNEL_NOT_FOUND, TUNNEL_NOT_FOUND);
    expect(onGone).not.toHaveBeenCalled();
    expect(handle.getState().status).toBe("stopped");
  });
});
