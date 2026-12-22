// #2030 — never kill a process we cannot prove is ours.
//
// Logitech G HUB's lghub_agent accepts a TCP connect on 9180 but does not
// speak the panel protocol. tryReclaimBridgePort must probe, classify not-ours,
// and return without prompting or taskkill. This suite drives the shipped
// function against a real TCP listener that refuses the WebSocket upgrade.

import { createServer, type Server } from "node:net";
import { once } from "node:events";
import WebSocket from "ws";
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assessBridgeHolder,
  bindFailureAdvice,
  foreignBridgeHolderAdvice,
  lockAuthorship,
  stopPidCommand,
  tryReclaimBridgePort,
} from "../../services/bridge-port-reclaim.js";
import { classifyBridgeHolder, unclassifiedOwnership } from "../../services/listener-ownership.js";
import {
  probePanelOrchestrator,
  probePanelOrchestratorOutcome,
} from "../../services/panel-launcher.js";
import { UiBridge } from "../../services/ui-bridge.js";
import { DEFAULT_PANEL_BRIDGE_PORT, LEGACY_PANEL_BRIDGE_PORT } from "../../services/bridge-ports.js";

function listenHttp200(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv: Server = createServer((sock) => {
      sock.once("data", () => {
        sock.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("no port"));
        return;
      }
      resolve({
        port: addr.port,
        close: () =>
          new Promise((r) => {
            srv.close(() => r());
          }),
      });
    });
  });
}

const NO_LOCK = { lockAuthorRunning: false, listenerIsLockAuthor: false } as const;

describe("classifyBridgeHolder (#2030)", () => {
  it("a TCP holder that does not speak the panel protocol is not-ours and not reclaimable", () => {
    const v = classifyBridgeHolder({
      speaksPanelProtocol: false,
      probeRefusedUnauthorized: false,
      ...NO_LOCK,
    });
    expect(v.ownership).toBe("not-ours");
    expect(v.reclaimable).toBe(false);
    expect(v.basis).toBe("none");
  });

  it("a leftover lockfile does not make a foreign holder ours", () => {
    // A lock-file orchestrator IS still running — but a different process is the
    // one listening. The lock says nothing about that process.
    const v = classifyBridgeHolder({
      speaksPanelProtocol: false,
      probeRefusedUnauthorized: false,
      lockAuthorRunning: true,
      listenerIsLockAuthor: false,
    });
    expect(v.ownership).toBe("not-ours");
    expect(v.reclaimable).toBe(false);
  });

  it("a panel-protocol speaker is ours to reclaim", () => {
    const v = classifyBridgeHolder({
      speaksPanelProtocol: true,
      probeRefusedUnauthorized: false,
      ...NO_LOCK,
    });
    expect(v.ownership).toBe("ours");
    expect(v.reclaimable).toBe(true);
    expect(v.supervision).toBe("abandoned");
    expect(v.basis).toBe("panel-protocol");
  });

  it("a token-gated bridge whose lock file names the listener is ours to reclaim", () => {
    // The older-orchestrator case: `connect <remote https url>` token-gates the
    // bridge, the tokenless probe gets 401, and only the lock file can vouch.
    const v = classifyBridgeHolder({
      speaksPanelProtocol: false,
      probeRefusedUnauthorized: true,
      lockAuthorRunning: true,
      listenerIsLockAuthor: true,
    });
    expect(v.ownership).toBe("ours");
    expect(v.reclaimable).toBe(true);
    expect(v.basis).toBe("lock-file");
  });

  it("a 401 with no lock file behind it is unconfirmed: no kill, and not called foreign", () => {
    const v = classifyBridgeHolder({
      speaksPanelProtocol: false,
      probeRefusedUnauthorized: true,
      ...NO_LOCK,
    });
    expect(v.ownership).toBe("unconfirmed");
    expect(v.reclaimable).toBe(false);
    expect(v.basis).toBe("unauthorized-probe");
  });

  it("a running lock-file orchestrator with an unreadable listener pid is unconfirmed", () => {
    const v = classifyBridgeHolder({
      speaksPanelProtocol: false,
      probeRefusedUnauthorized: false,
      lockAuthorRunning: true,
      listenerIsLockAuthor: undefined,
    });
    expect(v.ownership).toBe("unconfirmed");
    expect(v.reclaimable).toBe(false);
    expect(v.basis).toBe("lock-author-listener-unknown");
  });
});

describe("lockAuthorship — is the live pid the process that wrote the lock?", () => {
  const WRITTEN = "2026-12-15T22:00:10.000Z";
  const writtenMs = Date.parse(WRITTEN);

  it("verified: the process started before the lock was written", () => {
    expect(lockAuthorship({ pid: 7, startedAt: WRITTEN }, 9199, () => writtenMs - 1500)).toBe(
      "verified",
    );
  });

  it("contradicted: the process started after the lock was written — a recycled pid", () => {
    expect(lockAuthorship({ pid: 7, startedAt: WRITTEN }, 9199, () => writtenMs + 60_000)).toBe(
      "contradicted",
    );
  });

  it("a recorded creation time must match; an earlier start is NOT good enough then", () => {
    const lock = { pid: 7, startedAt: WRITTEN, pidStartedAt: writtenMs - 900 };
    expect(lockAuthorship(lock, 9199, () => writtenMs - 900)).toBe("verified");
    expect(lockAuthorship(lock, 9199, () => writtenMs - 3_600_000)).toBe("contradicted");
  });

  it("unknown, never verified: no stamps in the lock, or an unreadable start time", () => {
    expect(lockAuthorship({ pid: 7 }, 9199, () => 1)).toBe("unknown");
    expect(lockAuthorship({ pid: 7, startedAt: WRITTEN }, 9199, () => undefined)).toBe("unknown");
    expect(lockAuthorship({ pid: 7, startedAt: "not a date" }, 9199, () => 1)).toBe("unknown");
  });

  it("contradicted: the lock is for a different port", () => {
    expect(
      lockAuthorship({ pid: 7, port: 9180, startedAt: WRITTEN }, 9199, () => writtenMs - 1500),
    ).toBe("contradicted");
  });
});

describe("tryReclaimBridgePort against a foreign holder (#2030)", () => {
  it("TCP open + protocol probe fail → no kill, no prompt, message names the process as not ours", async () => {
    const { port, close } = await listenHttp200();
    try {
      expect(await probePanelOrchestrator(port, 400)).toBe(false);

      const kills: number[] = [];
      const prompts: string[] = [];
      const logs: string[] = [];
      const lockPath = join(mkdtempSync(join(tmpdir(), "cmcp-reclaim-")), "lock.json");
      writeFileSync(lockPath, JSON.stringify({ pid: 1, version: "0.1.0" }));

      const result = await tryReclaimBridgePort(
        { start: () => undefined, whenReady: async () => false },
        port,
        lockPath,
        {
          isTty: () => true,
          promptYesNo: async (q) => {
            prompts.push(q);
            return true;
          },
          killProcessTree: (pid) => {
            kills.push(pid);
          },
          log: {
            warn: (m) => logs.push(m),
            info: (m) => logs.push(m),
          },
        },
      );

      expect(result.bound).toBe(false);
      expect(result.ownership).toBe("not-ours");
      expect(result.prompted).toBe(false);
      expect(result.killed).toEqual([]);
      expect(kills).toEqual([]);
      expect(prompts).toEqual([]);
      const msg = logs.join("\n");
      expect(msg).toMatch(/does not speak the comfyui-mcp panel protocol/);
      expect(msg).toMatch(/not comfyui-mcp/);
      expect(msg).not.toMatch(/Stop it \(and its whole process tree\)/);
      expect(msg).toMatch(new RegExp(String(DEFAULT_PANEL_BRIDGE_PORT)));
      expect(msg).toMatch(/Logitech G HUB/);
    } finally {
      await close();
    }
  });

  it("probe fail + no pid: still not-ours; bind-fail advice has no taskkill (#2030)", async () => {
    // netstat/lsof miss (timeout, no lsof): bind already lost, protocol failed.
    // Restoring `if (!pid) unclassifiedOwnership()` must go red — unclassified
    // used to fall through to the taskkill one-liner.
    const lockPath = join(mkdtempSync(join(tmpdir(), "cmcp-nopid-")), "missing.json");
    const assessment = await assessBridgeHolder(9199, lockPath, {
      probe: async () => false,
      pidListeningOnPort: () => null,
      processNameOf: () => "unknown",
      readLock: () => null,
      pidExists: () => false,
    });
    expect(assessment.pid).toBeNull();
    expect(assessment.speaksPanelProtocol).toBe(false);
    expect(assessment.ownership).toBe("not-ours");
    expect(assessment.reclaimable).toBe(false);

    const advice = bindFailureAdvice(9199, assessment);
    expect(advice).not.toMatch(/taskkill/i);
    expect(advice).not.toMatch(/kill -9/);
    expect(advice).toMatch(/not comfyui-mcp/);
    expect(advice).toContain("COMFYUI_MCP_BRIDGE_PORT");
    expect(advice).toContain(String(DEFAULT_PANEL_BRIDGE_PORT));

    const kills: number[] = [];
    const prompts: string[] = [];
    const logs: string[] = [];
    const result = await tryReclaimBridgePort(
      { start: () => undefined, whenReady: async () => false },
      9199,
      lockPath,
      {
        probe: async () => false,
        pidListeningOnPort: () => null,
        processNameOf: () => "unknown",
        readLock: () => null,
        pidExists: () => false,
        isTty: () => true,
        promptYesNo: async (q) => {
          prompts.push(q);
          return true;
        },
        killProcessTree: (pid) => {
          kills.push(pid);
        },
        log: {
          warn: (m) => logs.push(m),
          info: (m) => logs.push(m),
        },
      },
    );
    expect(result.ownership).toBe("not-ours");
    expect(result.prompted).toBe(false);
    expect(result.killed).toEqual([]);
    expect(kills).toEqual([]);
    expect(prompts).toEqual([]);
    expect(logs.join("\n")).not.toMatch(/taskkill/i);
    expect(logs.join("\n")).not.toMatch(/kill -9/);
  });

  it("assessBridgeHolder agrees: open TCP that is not the panel protocol is not-ours", async () => {
    const { port, close } = await listenHttp200();
    try {
      const assessment = await assessBridgeHolder(
        port,
        join(mkdtempSync(join(tmpdir(), "cmcp-assess-")), "missing.json"),
      );
      expect(assessment.speaksPanelProtocol).toBe(false);
      expect(assessment.ownership).toBe("not-ours");
      expect(assessment.reclaimable).toBe(false);
      expect(assessment.pid).not.toBeNull();
    } finally {
      await close();
    }
  });
});

describe("tryReclaimBridgePort against a protocol speaker", () => {
  it("still prompts and does not kill when the user declines", async () => {
    const kills: number[] = [];
    const prompts: string[] = [];
    const result = await tryReclaimBridgePort(
      { start: () => undefined, whenReady: async () => false },
      9199,
      join(mkdtempSync(join(tmpdir(), "cmcp-ours-")), "lock.json"),
      {
        probe: async () => true,
        pidListeningOnPort: () => 4242,
        processNameOf: () => "node.exe",
        readLock: () => ({ pid: 4242, version: "0.52.0" }),
        pidExists: () => true,
        isTty: () => true,
        promptYesNo: async (q) => {
          prompts.push(q);
          return false;
        },
        killProcessTree: (pid) => {
          kills.push(pid);
        },
        log: { warn: () => undefined, info: () => undefined },
      },
    );
    expect(result.ownership).toBe("ours");
    expect(result.prompted).toBe(true);
    expect(prompts.length).toBe(1);
    expect(kills).toEqual([]);
    expect(result.bound).toBe(false);
  });
});

describe("foreignBridgeHolderAdvice", () => {
  it("names the process, refuses to kill it, and points at the override / new default", () => {
    const msg = foreignBridgeHolderAdvice(LEGACY_PANEL_BRIDGE_PORT, "lghub_agent.exe");
    expect(msg).toContain("lghub_agent.exe");
    expect(msg).toMatch(/not comfyui-mcp/);
    expect(msg).toMatch(/will not stop it/);
    expect(msg).toContain("COMFYUI_MCP_BRIDGE_PORT");
    expect(msg).toContain(String(DEFAULT_PANEL_BRIDGE_PORT));
    expect(msg).toMatch(/Logitech G HUB/);
  });
});

describe("bindFailureAdvice (#2030)", () => {
  it("prints taskkill only for a definite ours", () => {
    const ours = bindFailureAdvice(9199, {
      ownership: classifyBridgeHolder({
        speaksPanelProtocol: true,
        probeRefusedUnauthorized: false,
        ...NO_LOCK,
      }).ownership,
      processName: "node.exe",
    });
    expect(ours).toMatch(/taskkill/i);

    const foreign = bindFailureAdvice(9180, {
      ownership: classifyBridgeHolder({
        speaksPanelProtocol: false,
        probeRefusedUnauthorized: false,
        ...NO_LOCK,
      }).ownership,
      processName: "lghub_agent.exe",
    });
    expect(foreign).not.toMatch(/taskkill/i);
    expect(foreign).not.toMatch(/kill -9/);

    const unconfirmed = bindFailureAdvice(9180, {
      ownership: unclassifiedOwnership(),
      processName: "unknown",
    });
    expect(unconfirmed).not.toMatch(/taskkill/i);
    expect(unconfirmed).not.toMatch(/kill -9/);
    expect(unconfirmed).toContain("COMFYUI_MCP_BRIDGE_PORT");
  });

  it("does not offer 9199 as the way out when 9199 is the port that is taken", () => {
    const msg = foreignBridgeHolderAdvice(DEFAULT_PANEL_BRIDGE_PORT, "someapp");
    expect(msg).not.toMatch(/new default/);
    expect(msg).toContain("COMFYUI_MCP_BRIDGE_PORT");
  });

  it("after a takeover that stopped the holder, offers no kill command for whoever holds it now", () => {
    const msg = bindFailureAdvice(9199, {
      ownership: classifyBridgeHolder({
        speaksPanelProtocol: true,
        probeRefusedUnauthorized: false,
        ...NO_LOCK,
      }).ownership,
      processName: "node",
      pid: 4242,
      killed: [4242],
    });
    expect(msg).toMatch(/stopped pid 4242/);
    expect(msg).not.toMatch(/taskkill|kill -9|\n {2}kill /i);
  });
});

// ---------------------------------------------------------------------------
// An OLDER comfyui-mcp orchestrator behind a token gate.
//
// `connect <remote https ComfyUI>` token-gates its bridge. The next `connect`
// probes without a token, is refused with 401, and used to conclude "that is
// not comfyui-mcp" — exiting with the Logitech hint about a copy of itself.
// These run the shipped probe against a REAL token-gated UiBridge.
// ---------------------------------------------------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

describe("orchestrator identity probes stay outside workflow routing", () => {
  it("keeps the canvas as the only target while probes overlap", async () => {
    const port = await freePort();
    const bridge = new UiBridge(port);
    const sockets: WebSocket[] = [];
    const seen: string[] = [];
    const epoch = { type: "session_epoch", epoch: "test" };
    bridge.identityProbeReply = () => epoch;
    bridge.onPanelMessage = event => {
      if (event.type !== "hello" || !event.tab_id) return;
      seen.push(event.tab_id);
      bridge.push(epoch, event.tab_id);
    };
    bridge.start();
    const hello = async (tab_id: string, extra: Record<string, unknown> = {}) => {
      const socket = new WebSocket("ws://127.0.0.1:" + port);
      sockets.push(socket);
      await once(socket, "open");
      const reply = once(socket, "message");
      socket.send(JSON.stringify({ type: "hello", tab_id, backend: "claude", ...extra }));
      expect(JSON.parse(String((await reply)[0]))).toEqual(epoch);
    };
    try {
      expect(await bridge.whenReady()).toBe(true);
      await hello("wf:workflows/a.json", { title: "a" });
      await hello("pack-probe");
      // Both sockets stay open, as they can when a new /status poll starts.
      await hello("pack-probe");
      expect(await probePanelOrchestrator(port, 2000)).toBe(true);
      expect(bridge.resolveActiveTabId()).toBe("wf:workflows/a.json");
      expect(bridge.tabs().map(t => t.tab_id)).toEqual(["wf:workflows/a.json"]);
      expect(seen).toEqual(["wf:workflows/a.json"]);
      await hello("launcher-probe-123", { title: "a real panel" });
      await hello("pack-probe", { title: "a real panel" });
      expect(seen.slice(1)).toEqual(["launcher-probe-123", "pack-probe"]);
    } finally {
      for (const socket of sockets) socket.terminate();
      await bridge.stop();
    }
  });

  it("answers the launcher during startup without queuing fictitious panel work", async () => {
    const port = await freePort();
    const bridge = new UiBridge(port);
    bridge.identityProbeReply = () => ({ type: "session_epoch", epoch: "test" });
    bridge.start();
    try {
      expect(await bridge.whenReady()).toBe(true);
      expect(await probePanelOrchestrator(port, 1500)).toBe(true);
      expect(bridge.preHandlerBacklog().held).toBe(0);
      expect(bridge.tabs()).toEqual([]);
    } finally {
      await bridge.stop();
    }
  });
});

async function tokenGatedBridge(): Promise<{ port: number; stop: () => Promise<void> }> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const port = await freePort();
    const bridge = new UiBridge(port, "test-token-not-a-secret");
    bridge.start();
    if (await bridge.whenReady()) return { port, stop: () => bridge.stop() };
    await bridge.stop();
  }
  throw new Error("could not bind a token-gated test bridge");
}

const OLD_PID = 4242;
const LOCK_WRITTEN = "2026-12-15T22:00:10.000Z";
/** What a 0.52.210 `connect` on macOS wrote: no pidStartedAt, an ISO startedAt. */
const olderLock = (port: number, pid = OLD_PID) => ({
  pid,
  pidStartedAt: null,
  port,
  startedAt: LOCK_WRITTEN,
  version: "0.52.210",
  comfyuiUrl: null,
});

function recorder() {
  const kills: Array<[number, string]> = [];
  const prompts: string[] = [];
  const logs: string[] = [];
  let starts = 0;
  return {
    kills,
    prompts,
    logs,
    starts: () => starts,
    bridge: {
      start: () => {
        starts += 1;
      },
      whenReady: async () => starts > 0,
    },
    deps: (answer: boolean, tty: boolean) => ({
      isTty: () => tty,
      promptYesNo: async (q: string) => {
        prompts.push(q);
        return answer;
      },
      killProcessTree: (pid: number, mode: "term" | "kill") => {
        kills.push([pid, mode]);
      },
      sleep: async () => undefined,
      probeComfyUi: async () => true,
      currentVersion: () => "0.52.212",
      log: { warn: (m: string) => logs.push(m), info: (m: string) => logs.push(m) },
    }),
  };
}

describe("an older orchestrator behind a token gate is recognised as ours", () => {
  it("the tokenless probe is refused with 401 — reported as such, not as 'no protocol'", async () => {
    const { port, stop } = await tokenGatedBridge();
    try {
      expect(await probePanelOrchestratorOutcome(port, 800)).toBe("unauthorized");
      expect(await probePanelOrchestrator(port, 800)).toBe(false);
    } finally {
      await stop();
    }
    const plain = await listenHttp200();
    try {
      expect(await probePanelOrchestratorOutcome(plain.port, 400)).toBe("no-protocol");
    } finally {
      await plain.close();
    }
  });

  it("non-interactive: no kill, and the exit message names the pid, the version and the command", async () => {
    const { port, stop } = await tokenGatedBridge();
    const r = recorder();
    try {
      const result = await tryReclaimBridgePort(r.bridge, port, "unused", {
        ...r.deps(true, false),
        pidListeningOnPort: () => OLD_PID,
        processNameOf: () => "node",
        readLock: () => olderLock(port),
        pidExists: () => true,
        processStartedAtMs: () => Date.parse(LOCK_WRITTEN) - 1000,
      });
      expect(result.ownership).toBe("ours");
      expect(result.basis).toBe("lock-file");
      expect(result.bound).toBe(false);
      expect(result.prompted).toBe(false);
      expect(r.kills).toEqual([]);
      expect(r.prompts).toEqual([]);

      const advice = bindFailureAdvice(port, result);
      expect(advice).toContain(`pid ${OLD_PID}`);
      expect(advice).toContain("an older comfyui-mcp v0.52.210 (this is v0.52.212)");
      expect(advice).toContain(stopPidCommand(OLD_PID));
      expect(advice).not.toMatch(/Logitech|lghub/i);
      expect(advice).not.toMatch(/not comfyui-mcp/);
      // The command stops ONE pid — not "whatever is on the port".
      expect(advice).not.toMatch(/lsof|Get-NetTCPConnection/);
      expect(r.logs.join("\n")).not.toMatch(/Logitech|not comfyui-mcp/i);
    } finally {
      await stop();
    }
  });

  it("interactive: offers to replace it, and on yes stops that pid and rebinds", async () => {
    const { port, stop } = await tokenGatedBridge();
    const r = recorder();
    let alive = true;
    try {
      const result = await tryReclaimBridgePort(r.bridge, port, "unused", {
        ...r.deps(true, true),
        killProcessTree: (pid, mode) => {
          r.kills.push([pid, mode]);
          alive = false;
        },
        pidListeningOnPort: () => (alive ? OLD_PID : null),
        processNameOf: () => "node",
        readLock: () => olderLock(port),
        pidExists: () => alive,
        processStartedAtMs: () => Date.parse(LOCK_WRITTEN) - 1000,
      });
      expect(r.prompts).toHaveLength(1);
      expect(r.prompts[0]).toMatch(new RegExp(`take over port ${port}`));
      expect(r.logs.join("\n")).toContain(
        `held by an older comfyui-mcp v0.52.210 (this is v0.52.212) — pid ${OLD_PID}`,
      );
      expect(r.kills).toEqual([[OLD_PID, "term"]]);
      expect(result.killed).toEqual([OLD_PID]);
      expect(r.starts()).toBe(1);
      expect(result.bound).toBe(true);
    } finally {
      await stop();
    }
  });

  it("interactive: a 'no' leaves it running", async () => {
    const { port, stop } = await tokenGatedBridge();
    const r = recorder();
    try {
      const result = await tryReclaimBridgePort(r.bridge, port, "unused", {
        ...r.deps(false, true),
        pidListeningOnPort: () => OLD_PID,
        processNameOf: () => "node",
        readLock: () => olderLock(port),
        pidExists: () => true,
        processStartedAtMs: () => Date.parse(LOCK_WRITTEN) - 1000,
      });
      expect(result.prompted).toBe(true);
      expect(r.kills).toEqual([]);
      expect(result.bound).toBe(false);
      expect(bindFailureAdvice(port, result)).toContain(stopPidCommand(OLD_PID));
    } finally {
      await stop();
    }
  });
});

describe("a holder the lock file does not vouch for is never ours", () => {
  // Every case: an interactive terminal that would answer YES. Nothing may be
  // asked and nothing may be killed.
  async function expectUntouched(
    holderPort: number,
    assess: Parameters<typeof tryReclaimBridgePort>[3],
  ) {
    const r = recorder();
    const result = await tryReclaimBridgePort(r.bridge, holderPort, "unused", {
      ...r.deps(true, true),
      ...assess,
    });
    expect(result.bound).toBe(false);
    expect(result.prompted).toBe(false);
    expect(result.killed).toEqual([]);
    expect(r.kills).toEqual([]);
    expect(r.prompts).toEqual([]);
    expect(r.starts()).toBe(0);
    const advice = bindFailureAdvice(holderPort, result);
    expect(advice).not.toMatch(/taskkill|kill -9|\n {2}kill /i);
    return { result, advice, logs: r.logs.join("\n") };
  }

  it("a recycled pid: the lock names the listener, but that process started after the lock was written", async () => {
    const foreign = await listenHttp200();
    try {
      const { result, advice } = await expectUntouched(foreign.port, {
        pidListeningOnPort: () => OLD_PID,
        processNameOf: () => "lghub_agent",
        readLock: () => olderLock(foreign.port),
        pidExists: () => true,
        processStartedAtMs: () => Date.parse(LOCK_WRITTEN) + 3_600_000,
      });
      expect(result.ownership).toBe("not-ours");
      expect(result.holderVersion).toBeNull();
      expect(advice).toMatch(/not comfyui-mcp/);
      expect(advice).toMatch(/Logitech G HUB/);
      expect(advice).not.toContain("0.52.210");
    } finally {
      await foreign.close();
    }
  });

  it("a lock that names the listener but cannot be dated is not proof", async () => {
    const foreign = await listenHttp200();
    try {
      const { result } = await expectUntouched(foreign.port, {
        pidListeningOnPort: () => OLD_PID,
        processNameOf: () => "someapp",
        readLock: () => olderLock(foreign.port),
        pidExists: () => true,
        processStartedAtMs: () => undefined,
      });
      expect(result.ownership).toBe("not-ours");
    } finally {
      await foreign.close();
    }
  });

  it("a live lock-file orchestrator elsewhere does not make a different listener ours", async () => {
    const foreign = await listenHttp200();
    try {
      const { result, advice } = await expectUntouched(foreign.port, {
        pidListeningOnPort: () => 9001,
        processNameOf: () => "lghub_agent",
        readLock: () => olderLock(foreign.port),
        pidExists: () => true,
        processStartedAtMs: () => Date.parse(LOCK_WRITTEN) - 1000,
      });
      expect(result.ownership).toBe("not-ours");
      expect(advice).toMatch(/Logitech G HUB/);
    } finally {
      await foreign.close();
    }
  });

  it("a 401 with no lock file: unconfirmed — not stopped, and not blamed on Logitech", async () => {
    const { port, stop } = await tokenGatedBridge();
    try {
      const { result, advice, logs } = await expectUntouched(port, {
        pidListeningOnPort: () => 9001,
        processNameOf: () => "node",
        readLock: () => null,
        pidExists: () => true,
        processStartedAtMs: () => undefined,
      });
      expect(result.ownership).toBe("unconfirmed");
      expect(result.basis).toBe("unauthorized-probe");
      expect(advice).toContain("pid 9001");
      expect(advice).toMatch(/401/);
      expect(advice).toContain("COMFYUI_MCP_BRIDGE_PORT");
      expect(`${advice}\n${logs}`).not.toMatch(/Logitech|lghub|that is not comfyui-mcp/i);
    } finally {
      await stop();
    }
  });

  it("a 401 whose lock names a recycled pid: still unconfirmed, still untouched", async () => {
    const { port, stop } = await tokenGatedBridge();
    try {
      const { result, advice } = await expectUntouched(port, {
        pidListeningOnPort: () => OLD_PID,
        processNameOf: () => "node",
        readLock: () => olderLock(port),
        pidExists: () => true,
        processStartedAtMs: () => Date.parse(LOCK_WRITTEN) + 3_600_000,
      });
      expect(result.ownership).toBe("unconfirmed");
      expect(advice).not.toContain("0.52.210");
    } finally {
      await stop();
    }
  });

  it("no lsof/netstat: a running lock-file orchestrator is named, but nothing is stopped", async () => {
    const { port, stop } = await tokenGatedBridge();
    try {
      const { result, advice } = await expectUntouched(port, {
        pidListeningOnPort: () => null,
        processNameOf: () => "node",
        readLock: () => olderLock(port),
        pidExists: () => true,
        processStartedAtMs: () => Date.parse(LOCK_WRITTEN) - 1000,
      });
      expect(result.ownership).toBe("unconfirmed");
      expect(result.basis).toBe("lock-author-listener-unknown");
      expect(advice).toContain("comfyui-mcp v0.52.210");
      expect(advice).not.toMatch(/Logitech/);
    } finally {
      await stop();
    }
  });
});
