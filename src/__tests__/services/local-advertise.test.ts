import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createLocalAdvertiser } from "../../services/local-advertise.js";
import { QueueMonitor } from "../../services/queue-monitor.js";
import { advertiseBridge } from "../../services/secure-bridge.js";
import { logger } from "../../utils/logger.js";

// A ComfyUI as far as this feature can tell: the pack's two routes over an in-memory
// address, the queue routes and /ws. Stopping it loses the address, like a restart.
interface FakeComfy {
  url: string;
  stored: () => string | null;
  store: (url: string | null) => void;
  reads: () => number;
  writes: () => number;
  refuse: () => void;
  stop: () => Promise<void>;
}

const open: FakeComfy[] = [];

async function startComfy(port = 0, pack = true): Promise<FakeComfy> {
  let stored: string | null = null;
  let reads = 0;
  let writes = 0;
  let refusing = false;
  const server: Server = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify(body));
    };
    if (req.url?.startsWith("/queue")) return json(200, { queue_running: [], queue_pending: [] });
    if (req.url?.startsWith("/history")) return json(200, {});
    if (pack && req.url === "/comfyui_mcp_panel/bridge_url") {
      reads += 1;
      return json(200, { url: null, sig: null, refused: null, local_url: stored });
    }
    if (pack && req.url === "/comfyui_mcp_panel/advertise_bridge") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        writes += 1;
        if (refusing) return json(403, { ok: false, message: "no" });
        stored = (JSON.parse(body) as { local_url: string }).local_url;
        json(200, { ok: true });
      });
      return;
    }
    json(404, {});
  });
  const wss = new WebSocketServer({ server });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const comfy: FakeComfy = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stored: () => stored,
    store: (u) => (stored = u),
    reads: () => reads,
    writes: () => writes,
    refuse: () => (refusing = true),
    stop: async () => {
      const at = open.indexOf(comfy);
      if (at < 0) return;
      open.splice(at, 1);
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  open.push(comfy);
  return comfy;
}

const OURS = "ws://127.0.0.1:38199";
const OTHER = "ws://127.0.0.1:39199";

function advertiser(target: () => string, over: Partial<Parameters<typeof createLocalAdvertiser>[0]> = {}) {
  return createLocalAdvertiser({
    localUrl: OURS,
    currentTarget: target,
    wanted: () => true,
    isLiveBridge: async () => false,
    sleep: async () => {},
    ...over,
  });
}

beforeEach(() => {
  vi.spyOn(logger, "info").mockImplementation(() => {});
  vi.spyOn(logger, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  QueueMonitor.onServerUp(null);
  QueueMonitor.stop();
  for (const c of [...open]) await c.stop();
  vi.restoreAllMocks();
});

describe("createLocalAdvertiser", () => {
  it("writes a missing address once, then only reads", async () => {
    const comfy = await startComfy();
    const a = advertiser(() => comfy.url);
    await a.ensure(comfy.url);
    expect(comfy.stored()).toBe(OURS);
    await a.ensure(comfy.url);
    await a.ensure(comfy.url);
    expect(comfy.writes()).toBe(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("leaves another live bridge's address alone in a ComfyUI it is only visiting", async () => {
    const comfy = await startComfy();
    comfy.store(OTHER);
    const isLiveBridge = vi.fn(async () => true);
    await advertiser(() => comfy.url, { homeUrl: "http://127.0.0.1:1", isLiveBridge }).ensure(comfy.url);
    expect(isLiveBridge).toHaveBeenCalledWith(39199);
    expect(comfy.stored()).toBe(OTHER);
  });

  it("replaces the address of a bridge that is gone", async () => {
    const comfy = await startComfy();
    comfy.store(OTHER);
    await advertiser(() => comfy.url).ensure(comfy.url);
    expect(comfy.stored()).toBe(OURS);
  });

  it("wins in the ComfyUI it was started for, whichever bridge got there first", async () => {
    const comfy = await startComfy();
    const live = { isLiveBridge: async () => true };
    const home = advertiser(() => comfy.url, { ...live, homeUrl: `${comfy.url}/` });
    const visitor = advertiser(() => comfy.url, { ...live, localUrl: OTHER });
    await visitor.ensure(comfy.url);
    expect(comfy.stored()).toBe(OTHER);
    await home.ensure(comfy.url);
    await visitor.ensure(comfy.url);
    expect(comfy.stored()).toBe(OURS);
  });

  it("does not tell a ComfyUI the bridge left while it was asking", async () => {
    const comfy = await startComfy();
    comfy.store(OTHER);
    let target = comfy.url;
    const a = advertiser(() => target, {
      isLiveBridge: async () => {
        target = "http://127.0.0.1:1";
        return false;
      },
    });
    await a.ensure(comfy.url);
    expect(comfy.writes()).toBe(0);
  });

  it("says nothing to an unwanted target, a ComfyUI without the pack, or one that is down", async () => {
    const comfy = await startComfy();
    await advertiser(() => comfy.url, { wanted: () => false }).ensure(comfy.url);
    expect(comfy.reads()).toBe(0);
    const bare = await startComfy(0, false);
    await advertiser(() => bare.url).ensure(bare.url);
    await comfy.stop();
    await advertiser(() => comfy.url).ensure(comfy.url);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("takes a refusal as the answer: one request, one line in the log", async () => {
    const comfy = await startComfy();
    comfy.refuse();
    const a = advertiser(() => comfy.url);
    await a.ensure(comfy.url);
    expect(comfy.writes()).toBe(1);
    await a.ensure(comfy.url); // the next time ComfyUI comes up
    expect(comfy.writes()).toBe(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("looks again when the ComfyUI restarts during a run", async () => {
    const comfy = await startComfy();
    comfy.store(OTHER);
    let calls = 0;
    const a = advertiser(() => comfy.url, {
      isLiveBridge: async () => {
        calls += 1;
        if (calls === 1) {
          comfy.store(null); // restarted after it was read
          void a.ensure(comfy.url);
        }
        return true;
      },
    });
    await a.ensure(comfy.url);
    expect(comfy.stored()).toBe(OURS);
  });
});

describe("a ComfyUI restart", () => {
  it("is noticed by the queue poll and the address comes back, quietly while nothing changes", async () => {
    const first = await startComfy();
    const port = Number(new URL(first.url).port);
    const a = advertiser(() => first.url, { homeUrl: first.url });
    const ups: Array<Promise<void>> = [];
    QueueMonitor.onServerUp((url) => ups.push(a.ensure(url)));
    QueueMonitor.start(first.url);
    await vi.waitFor(() => expect(first.stored()).toBe(OURS));
    const reads = first.reads();
    for (let i = 0; i < 5; i += 1) await QueueMonitor.poll();
    expect(first.reads()).toBe(reads);

    await first.stop();
    await QueueMonitor.poll();
    const second = await startComfy(port);
    expect(second.stored()).toBeNull();
    await QueueMonitor.poll();
    await Promise.all(ups);
    expect(second.stored()).toBe(OURS);
    expect(second.writes()).toBe(1);
  });
});

describe("advertiseBridge during an outage", () => {
  it("logs a repeated failure once, and again after a success", async () => {
    let status = 502;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
    vi.useFakeTimers();
    try {
      const send = async (): Promise<boolean> => {
        const p = advertiseBridge("http://127.0.0.1:1", OURS, undefined, OURS);
        await vi.runAllTimersAsync();
        return p;
      };
      expect(await send()).toBe(false);
      expect(await send()).toBe(false);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      status = 200;
      expect(await send()).toBe(true);
      status = 502;
      await send();
      expect(logger.warn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
