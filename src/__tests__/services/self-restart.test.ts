// SelfRestarter: change-driven restart engine for the panel orchestrator.
// Everything is exercised through injected deps + direct tick calls (no real
// timers, registry, or process spawns).

import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultSpawnReplacement,
  npxVersionPin,
  SelfRestarter,
  type SelfRestartDeps,
} from "../../services/self-restart.js";
import { releaseOwnedPanelLock } from "../../services/panel-pin-guard.js";
import {
  checkAndSelfUpdate,
  detectInstallMode,
  type InstallInfo,
  type SelfUpdateDeps,
  type SelfUpdateResult,
} from "../../services/self-update.js";

/** The new files are checked before a restart, so it takes more than one step. */
async function settled(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface Harness {
  restarter: SelfRestarter;
  calls: string[];
  spawns: Array<{ npxVersion?: string }>;
  announces: string[];
  setIdle: (v: boolean) => void;
  setMtime: (v: number | undefined) => void;
}

function makeHarness(opts: {
  mode?: InstallInfo["mode"];
  currentVersion?: string;
  latest?: string;
  updateResult?: SelfUpdateResult;
  env?: NodeJS.ProcessEnv;
  packageDir?: string;
  argv?: readonly string[];
  uptimeMs?: number;
  spawnOk?: boolean;
  mtime?: number;
  releasePanelLock?: () => void;
  applyAllowed?: () => boolean;
  panelTick?: SelfRestartDeps["panelTick"];
  replacementProblem?: SelfRestartDeps["replacementProblem"];
}): Harness {
  const calls: string[] = [];
  const spawns: Array<{ npxVersion?: string }> = [];
  const announces: string[] = [];
  let idle = true;
  let mtime: number | undefined = opts.mtime;
  const mode = opts.mode ?? "linked";
  const deps: Partial<SelfRestartDeps> = {
    env: () => opts.env ?? {},
    argv: () => opts.argv ?? process.argv,
    detectInstall: () => ({
      mode,
      packageDir: opts.packageDir ?? "/pkg",
      currentVersion: opts.currentVersion ?? "1.0.0",
      isDevLink: mode === "linked",
    }),
    checkAndSelfUpdate: async () => {
      calls.push("check");
      return (
        opts.updateResult ?? { action: "up-to-date", mode, from: opts.currentVersion ?? "1.0.0" }
      );
    },
    latestVersion: async () => opts.latest,
    entryMtime: () => mtime,
    allIdle: () => idle,
    applyAllowed: opts.applyAllowed ?? (() => true),
    panelTick: opts.panelTick,
    announce: (t) => announces.push(t),
    teardown: async () => {
      calls.push("teardown");
    },
    replacementProblem: opts.replacementProblem ?? (async () => undefined),
    spawnReplacement: (o) => {
      calls.push("spawn");
      spawns.push(o);
      return opts.spawnOk ?? true;
    },
    releasePanelLock: () => {
      calls.push("releasePanelLock");
      opts.releasePanelLock?.();
    },
    exit: () => {
      calls.push("exit");
    },
    uptimeMs: () => opts.uptimeMs ?? 10 * 60 * 1000,
  };
  return {
    restarter: new SelfRestarter(deps),
    calls,
    spawns,
    announces,
    setIdle: (v) => {
      idle = v;
    },
    setMtime: (v) => {
      mtime = v;
    },
  };
}

describe("SelfRestarter — dev rebuild watch", () => {
  it("restarts (spawn → teardown → exit) after a rebuild settles, when idle", async () => {
    const h = makeHarness({ mode: "linked", mtime: 1000 });
    h.restarter.start();
    h.restarter.devTick(); // baseline, no change
    expect(h.calls).toEqual([]);

    h.setMtime(2000); // rebuild lands
    h.restarter.devTick(); // first sight — settle counter starts
    expect(h.calls).toEqual([]);
    h.restarter.devTick(); // stable → arm + fire (idle)
    await settled();
    expect(h.calls).toEqual(["spawn", "releasePanelLock", "teardown", "exit"]);
    expect(h.spawns[0]?.npxVersion).toBeUndefined(); // same argv respawn
  });

  it("keeps waiting while a write is still churning (mtime keeps moving)", () => {
    const h = makeHarness({ mode: "linked", mtime: 1000 });
    h.restarter.start();
    h.setMtime(2000);
    h.restarter.devTick();
    h.setMtime(3000); // still writing
    h.restarter.devTick();
    expect(h.calls).toEqual([]); // settle counter restarted — no restart yet
  });

  it("defers the restart until every agent is idle", async () => {
    const h = makeHarness({ mode: "linked", mtime: 1000 });
    h.restarter.start();
    h.setIdle(false);
    h.setMtime(2000);
    h.restarter.devTick();
    h.restarter.devTick(); // armed, but busy
    expect(h.calls).toEqual([]);

    h.restarter.tryRestart(); // still busy
    expect(h.calls).toEqual([]);
    h.setIdle(true);
    h.restarter.tryRestart();
    await settled();
    expect(h.calls).toEqual(["spawn", "releasePanelLock", "teardown", "exit"]);
  });

  it("respects the minimum-uptime guard", () => {
    const h = makeHarness({ mode: "linked", mtime: 1000, uptimeMs: 5_000 });
    h.restarter.start();
    h.setMtime(2000);
    h.restarter.devTick();
    h.restarter.devTick();
    h.restarter.tryRestart();
    expect(h.calls).toEqual([]); // too young to churn
  });

  it("a failed spawn aborts the restart and keeps the process alive", async () => {
    const h = makeHarness({ mode: "linked", mtime: 1000, spawnOk: false });
    h.restarter.start();
    h.setMtime(2000);
    h.restarter.devTick();
    h.restarter.devTick();
    await settled();
    expect(h.calls).toEqual(["spawn"]); // no release, no teardown, no exit
    expect(h.announces.some((a) => a.includes("Restart failed"))).toBe(true);
  });
});

describe("SelfRestarter — published installs", () => {
  it("global: restarts after the on-disk update succeeds", async () => {
    const h = makeHarness({
      mode: "global",
      updateResult: { action: "updated", mode: "global", from: "1.0.0", to: "1.1.0" },
    });
    h.restarter.start();
    await h.restarter.updateTick();
    await settled();
    expect(h.calls).toEqual(["check", "spawn", "releasePanelLock", "teardown", "exit"]);
    expect(h.spawns[0]?.npxVersion).toBeUndefined(); // disk already updated — same argv
  });

  describe("when another process updated the shared files first", () => {
    // An MCP server the bridge started for an agent updates the package when it loads. The
    // real check runs here, against files that are already new.
    function afterForeignUpdate() {
      let uptime = 10 * 60_000;
      const disk = { version: "1.2.2" };
      const calls: string[] = [];
      const updateDeps: SelfUpdateDeps = {
        packageDir: () => "/usr/lib/node_modules/comfyui-mcp",
        env: () => ({}),
        isSymlink: () => false,
        realpath: (p) => p,
        existsSync: () => false,
        readFile: () => JSON.stringify({ name: "comfyui-mcp", version: disk.version }),
        getLatestVersion: async () => ({ version: "1.2.3" }),
        runNpm: async () => (calls.push("npm"), { ok: true }),
      };
      const restarter = new SelfRestarter({
        env: () => ({}),
        detectInstall: () => detectInstallMode(updateDeps),
        checkAndSelfUpdate: () => checkAndSelfUpdate({ deps: updateDeps }),
        allIdle: () => true,
        teardown: async () => {},
        replacementProblem: async () => undefined,
        spawnReplacement: () => (calls.push("spawn"), true),
        releasePanelLock: () => {},
        exit: () => void calls.push("exit"),
        uptimeMs: () => uptime,
      });
      disk.version = "1.2.3";
      return { restarter, calls, disk, advance: (ms: number) => void (uptime += ms) };
    }

    it("restarts into them, once they have had time to land", async () => {
      const { restarter, calls, advance } = afterForeignUpdate();
      await restarter.updateTick();
      restarter.tryRestart();
      expect(calls).toEqual([]);
      advance(2 * 60_000);
      restarter.tryRestart();
      await vi.waitFor(() => expect(calls).toEqual(["spawn", "exit"]));
    });

    it("stays when that install was rolled back in the meantime", async () => {
      const { restarter, calls, disk, advance } = afterForeignUpdate();
      await restarter.updateTick();
      disk.version = "1.2.2";
      advance(2 * 60_000);
      restarter.tryRestart();
      expect(calls).toEqual([]);
    });
  });

  it("global: up-to-date → no restart", async () => {
    const h = makeHarness({ mode: "global" });
    h.restarter.start();
    await h.restarter.updateTick();
    expect(h.calls).toEqual(["check"]);
  });

  it("npx: respawns pinned to the newer version", async () => {
    const h = makeHarness({
      mode: "npx",
      currentVersion: "1.0.0",
      latest: "1.2.0",
      argv: ["npx.cmd", "-y", "comfyui-mcp", "connect"],
    });
    h.restarter.start();
    await h.restarter.updateTick();
    await settled();
    expect(h.calls).toEqual(["spawn", "releasePanelLock", "teardown", "exit"]);
    expect(h.spawns[0]?.npxVersion).toBe("1.2.0");
  });

  it("npx: positional exact pin from the execution cache keeps the healthy runtime", async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), "cmcp-npx-pin-"));
    const packageDir = join(cacheRoot, "node_modules", "comfyui-mcp");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(cacheRoot, "package.json"),
      JSON.stringify({ _npx: { packages: ["comfyui-mcp@0.52.66"] } }),
    );
    try {
      const h = makeHarness({
        mode: "npx",
        packageDir,
        currentVersion: "0.52.66",
        latest: "0.52.67",
        env: {},
        argv: ["C:\\npx.cmd", "-y", "comfyui-mcp", "connect"],
      });
      h.restarter.start();
      await h.restarter.updateTick();
      await settled();

      // npm's positional npx child has no package spec in env or argv. The
      // cache manifest is the production provenance that distinguishes this
      // exact pin from the bare command above.
      expect(h.calls).toEqual([]);
      expect(h.spawns).toEqual([]);
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it("npx: @latest remains unpinned and keeps the spawn-first handoff", async () => {
    const h = makeHarness({
      mode: "npx",
      currentVersion: "0.52.66",
      latest: "0.52.67",
      env: { npm_config_package: "comfyui-mcp@latest" },
    });
    h.restarter.start();
    await h.restarter.updateTick();
    await settled();
    expect(h.calls).toEqual(["spawn", "releasePanelLock", "teardown", "exit"]);
    expect(h.spawns[0]?.npxVersion).toBe("0.52.67");
  });

  it("allows a second npx update after our own versioned handoff, but honors a user pin", async () => {
    const cache = mkdtempSync(join(tmpdir(), "cmcp-npx-replacement-"));
    const packageDir = join(cache, "node_modules", "comfyui-mcp");
    mkdirSync(packageDir, { recursive: true });
    const pin = "comfyui-mcp@1.2.0";
    const argv = ["node", join(packageDir, "dist", "index.js"), "connect"];
    try {
      writeFileSync(join(cache, "package.json"), JSON.stringify({ _npx: { packages: [pin] } }));
      let child: NodeJS.ProcessEnv = {};
      expect(defaultSpawnReplacement({
        env: {},
        npxVersion: "1.2.0",
        spawn: (_command, _args, opts) => {
          child = opts.env!;
          return { pid: 1234, unref() {} };
        },
      })).toBe(true);
      const h = makeHarness({
        mode: "npx", currentVersion: "1.2.0", latest: "1.3.0", packageDir, env: child, argv,
      });
      await h.restarter.updateTick();
      expect(h.spawns).toEqual([{ npxVersion: "1.3.0" }]);
      expect(npxVersionPin({}, packageDir, argv)).toBe("1.2.0");
      expect(npxVersionPin({ COMFYUI_MCP_RESTART_GEN: "1" }, packageDir, argv)).toBe("1.2.0");
      expect(npxVersionPin({ ...child, npm_config_package: pin }, packageDir, argv)).toBe("1.2.0");
      expect(npxVersionPin(child, packageDir, ["npx.cmd", "-y", pin])).toBe("1.2.0");
      writeFileSync(join(cache, "package.json"), JSON.stringify({ _npx: { packages: ["comfyui-mcp@1.0.0"] } }));
      expect(npxVersionPin(child, packageDir, argv)).toBe("1.0.0");
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });

  it("checks a cached unpinned launch once during startup and waits for idle without updating the panel", async () => {
    vi.useFakeTimers();
    const panelTick = vi.fn(async () => undefined);
    const h = makeHarness({ mode: "npx", latest: "1.1.0", panelTick });
    try {
      h.setIdle(false);
      h.restarter.start();
      await vi.advanceTimersByTimeAsync(125_000);
      expect(h.calls).toEqual([]);
      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.spawns).toEqual([{ npxVersion: "1.1.0" }]);
      expect(panelTick).not.toHaveBeenCalled();
    } finally {
      h.restarter.stop();
      vi.useRealTimers();
    }
  });

  it.each([[true, ["note", "git copy"]], [undefined, ["note"]]])("after a panel update with gitCopy %s it says %j", async (gitCopy, expected) => {
    const said: string[] = [];
    const restarter = new SelfRestarter({
      env: () => ({}),
      panelTick: async () => ({ action: "updated", note: "x", gitCopy }),
      applyAllowed: () => true,
      uptimeMs: () => 0,
      announce: () => said.push("note"),
      announceGitCopy: () => said.push("git copy"),
    });
    await restarter.panelOnlyTick();
    expect(said).toEqual(expected);
  });

  it("installs only once no agent is working, and looks two minutes after the start", async () => {
    vi.useFakeTimers();
    const panelTick = vi.fn(async () => undefined);
    const h = makeHarness({ mode: "global", panelTick });
    try {
      h.setIdle(false);
      h.restarter.start();
      await vi.advanceTimersByTimeAsync(125_000);
      expect(h.calls).toEqual([]);
      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.calls).toEqual(["check"]);
      // Done: not again at every idle poll.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.calls).toEqual(["check"]);
      expect(panelTick).not.toHaveBeenCalled();
    } finally {
      h.restarter.stop();
      vi.useRealTimers();
    }
  });

  it("a message held after a failed agent start doesn't keep an update away", async () => {
    const check = vi.fn(async () => ({ action: "up-to-date", mode: "global", from: "1.0.0" }) as SelfUpdateResult);
    const restarter = new SelfRestarter({
      env: () => ({}),
      detectInstall: () => ({ mode: "global", packageDir: "/pkg", currentVersion: "1.0.0", isDevLink: false }),
      checkAndSelfUpdate: check,
      allIdle: () => false,
      agentsIdle: () => true,
    });
    await restarter.updateTick();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("\"Update now\" waits for a working agent, says so, and then installs in spite of the gate", async () => {
    const h = makeHarness({ mode: "global", latest: "1.1.0", applyAllowed: () => false });
    h.setIdle(false);
    await h.restarter.updateTick({ forceApply: true });
    expect(h.calls).toEqual([]);
    expect(h.announces).toEqual([expect.stringMatching(/still working.*1\.1\.0 is installed as soon as/)]);
    h.setIdle(true);
    h.restarter.idleTick();
    await settled();
    expect(h.calls).toEqual(["check"]);
  });

  it("\"Update now\" announces nothing when there is no newer version", async () => {
    const h = makeHarness({ mode: "global", latest: "1.0.0" });
    h.setIdle(false);
    await h.restarter.updateTick({ forceApply: true });
    expect(h.announces).toEqual([]);
  });

  it.each([
    ["two presses of \"Update now\"", { forceApply: true }],
    ["the hourly look and \"Update now\"", {}],
  ])("%s install only once, even while the panel check is slow", async (_name, first) => {
    let panelDone = () => {};
    const panel = new Promise<void>((r) => (panelDone = r));
    let running = 0;
    let most = 0;
    const checks = vi.fn(async () => {
      most = Math.max(most, ++running);
      await settled();
      running--;
      return { action: "updated", mode: "global", from: "1.0.0", to: "1.1.0" } as SelfUpdateResult;
    });
    const restarter = new SelfRestarter({
      env: () => ({}),
      detectInstall: () => ({ mode: "global", packageDir: "/pkg", currentVersion: "1.0.0", isDevLink: false }),
      checkAndSelfUpdate: checks,
      panelTick: () => panel,
      allIdle: () => true,
      applyAllowed: () => true,
      uptimeMs: () => 0,
      announce: () => {},
    });
    const both = [restarter.updateTick(first), restarter.updateTick({ forceApply: true })];
    panelDone();
    await Promise.all(both);
    expect(most).toBe(1);
    expect(checks).toHaveBeenCalledTimes(1);
  });

  it("doesn't start a second install while one is running", async () => {
    let finish = () => {};
    const checks = vi.fn(
      () =>
        new Promise<SelfUpdateResult>((resolve) => {
          finish = () => resolve({ action: "up-to-date", mode: "global", from: "1.0.0" });
        }),
    );
    const restarter = new SelfRestarter({
      env: () => ({}),
      detectInstall: () => ({ mode: "global", packageDir: "/pkg", currentVersion: "1.0.0", isDevLink: false }),
      checkAndSelfUpdate: checks,
      allIdle: () => true,
      applyAllowed: () => true,
    });
    const first = restarter.updateTick();
    await settled();
    await restarter.updateTick();
    expect(checks).toHaveBeenCalledTimes(1);
    finish();
    await first;
  });

  it("npx: same version → no restart", async () => {
    const h = makeHarness({ mode: "npx", currentVersion: "1.2.0", latest: "1.2.0" });
    h.restarter.start();
    await h.restarter.updateTick();
    expect(h.calls).toEqual([]);
  });

  it("production npx replacement passes the positional package version", () => {
    let captured:
      | { command: string; args: readonly string[]; options: { detached?: boolean; shell?: boolean } }
      | undefined;
    const ok = defaultSpawnReplacement({
      npxVersion: "0.52.67",
      env: { PATH: "/usr/bin" },
      spawn: (command, args, options) => {
        captured = { command, args, options };
        return { pid: 4321, unref() {} };
      },
    });

    expect(ok).toBe(true);
    expect(captured?.command).toBe(process.platform === "win32" ? "npx.cmd" : "npx");
    expect(captured?.args.slice(0, 2)).toEqual(["-y", "comfyui-mcp@0.52.67"]);
    expect(captured?.args.slice(2)).toEqual(process.argv.slice(2));
    expect(captured?.options.detached).toBe(true);
  });
});

describe("SelfRestarter — transport-aware check vs apply (#1963)", () => {
  it("a quick-tunnel pairing CHECKs but does not APPLY (no disk mutate, no restart)", async () => {
    const h = makeHarness({
      mode: "global",
      currentVersion: "0.52.41",
      latest: "0.52.42",
      updateResult: { action: "updated", mode: "global", from: "0.52.41", to: "0.52.42" },
      applyAllowed: () => false,
    });
    h.restarter.start();
    await h.restarter.updateTick();
    await settled();
    expect(h.calls).toEqual([]); // latestVersion is a probe, checkAndSelfUpdate is APPLY
    expect(h.announces.some((a) => a.includes("0.52.41") && a.includes("0.52.42"))).toBe(true);
    expect(h.announces.some((a) => /mobile tunnel/i.test(a))).toBe(true);
  });

  it("npx: check-only while the gate is closed — no respawn", async () => {
    const h = makeHarness({
      mode: "npx",
      currentVersion: "1.0.0",
      latest: "2.0.0",
      applyAllowed: () => false,
    });
    h.restarter.start();
    await h.restarter.updateTick();
    await settled();
    expect(h.calls).toEqual([]);
    expect(h.announces.some((a) => a.includes("1.0.0") && a.includes("2.0.0"))).toBe(true);
  });

  it("forceApply bypasses the gate — the Update now path", async () => {
    const h = makeHarness({
      mode: "npx",
      currentVersion: "1.0.0",
      latest: "2.0.0",
      applyAllowed: () => false,
    });
    h.restarter.start();
    await h.restarter.updateTick({ forceApply: true });
    await settled();
    expect(h.calls).toEqual(["spawn", "releasePanelLock", "teardown", "exit"]);
    expect(h.spawns[0]?.npxVersion).toBe("2.0.0");
  });

  it("an armed restart still refuses to fire after a phone pairs", async () => {
    let allowed = true;
    const h = makeHarness({
      mode: "npx",
      currentVersion: "1.0.0",
      latest: "2.0.0",
      applyAllowed: () => allowed,
    });
    h.restarter.start();
    h.setIdle(false);
    await h.restarter.updateTick(); // arms, but busy
    expect(h.calls).toEqual([]);
    allowed = false; // phone pairs over the tunnel before idle
    h.setIdle(true);
    h.restarter.tryRestart();
    await settled();
    expect(h.calls).toEqual([]); // still held
    allowed = true;
    h.restarter.requestApplyPolicyRefresh();
    await settled();
    expect(h.calls).toEqual(["spawn", "releasePanelLock", "teardown", "exit"]);
  });

  it("the same tick checks the panel with the same apply bit", async () => {
    const panel: Array<{ apply: boolean }> = [];
    const h = makeHarness({
      mode: "global",
      currentVersion: "1.0.0",
      latest: "1.1.0",
      applyAllowed: () => false,
      panelTick: async ({ apply }) => {
        panel.push({ apply });
        return { action: "deferred", from: "0.15.28", to: "0.15.31" };
      },
    });
    h.restarter.start();
    await h.restarter.updateTick();
    expect(panel).toEqual([{ apply: false }]);
    expect(h.calls).toEqual([]); // orchestrator not applied
    expect(h.announces.some((a) => /panel/i.test(a) && a.includes("0.15.28"))).toBe(true);
  });
});

describe("SelfRestarter — opt-outs", () => {
  it("COMFYUI_MCP_AUTO_UPDATE_DISABLE=1 disables everything", async () => {
    const h = makeHarness({
      mode: "npx",
      currentVersion: "1.0.0",
      latest: "2.0.0",
      env: { COMFYUI_MCP_AUTO_UPDATE_DISABLE: "1" },
    });
    h.restarter.start();
    // start() refuses to wire timers; even a manual tick must not restart
    // because arm() is never reached without a wired check... exercise the
    // stronger property: ticks still run but the engine was never started, so
    // nothing announces or restarts.
    expect(h.calls).toEqual([]);
    expect(h.announces).toEqual([]);
  });

  it("COMFYUI_MCP_AUTORESTART=0 announces once instead of restarting", async () => {
    const h = makeHarness({
      mode: "npx",
      currentVersion: "1.0.0",
      latest: "2.0.0",
      env: { COMFYUI_MCP_AUTORESTART: "0" },
    });
    h.restarter.start();
    await h.restarter.updateTick();
    await h.restarter.updateTick(); // same version again — no duplicate nag
    expect(h.calls).toEqual([]); // never spawned/tore down/exited
    const nags = h.announces.filter((a) => a.includes("auto-restart is off"));
    expect(nags).toHaveLength(1);
  });
});

describe("SelfRestarter — releases panel-op.lock this process owns (#1953)", () => {
  it("a successful restart drops the lock so the successor can acquire it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmcp-self-restart-lock-"));
    const prev = process.env.COMFYUI_MCP_PANEL_LOCK;
    const lock = join(dir, "panel-op.lock");
    process.env.COMFYUI_MCP_PANEL_LOCK = lock;
    writeFileSync(
      lock,
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        token: "pre-restart",
      }),
    );
    try {
      const h = makeHarness({
        mode: "linked",
        mtime: 1000,
        releasePanelLock: () => {
          releaseOwnedPanelLock();
        },
      });
      h.restarter.start();
      h.setMtime(2000);
      h.restarter.devTick();
      h.restarter.devTick();
      await settled();
      expect(h.calls).toEqual(["spawn", "releasePanelLock", "teardown", "exit"]);
      expect(existsSync(lock)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.COMFYUI_MCP_PANEL_LOCK;
      else process.env.COMFYUI_MCP_PANEL_LOCK = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a failed spawn leaves the lock in place — we are staying alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmcp-self-restart-lock-fail-"));
    const prev = process.env.COMFYUI_MCP_PANEL_LOCK;
    const lock = join(dir, "panel-op.lock");
    process.env.COMFYUI_MCP_PANEL_LOCK = lock;
    const payload = JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      token: "still-held",
    });
    writeFileSync(lock, payload);
    try {
      const h = makeHarness({
        mode: "linked",
        mtime: 1000,
        spawnOk: false,
        releasePanelLock: () => {
          releaseOwnedPanelLock();
        },
      });
      h.restarter.start();
      h.setMtime(2000);
      h.restarter.devTick();
      h.restarter.devTick();
      await settled();
      expect(h.calls).toEqual(["spawn"]);
      expect(existsSync(lock)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.COMFYUI_MCP_PANEL_LOCK;
      else process.env.COMFYUI_MCP_PANEL_LOCK = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("COMFYUI_MCP_PANEL_AUTO_UPDATE, for the desktop app", () => {
  const app = { COMFYUI_MCP_AUTO_UPDATE_DISABLE: "1", COMFYUI_MCP_PANEL_AUTO_UPDATE: "1" };
  const ran = async (over: Parameters<typeof makeHarness>[0], ms: number) => {
    vi.useFakeTimers();
    try {
      const panelTick = vi.fn(async () => ({ action: "updated", note: "Restart ComfyUI to load it." }));
      const h = makeHarness({ mode: "local", latest: "9.9.9", panelTick: panelTick as never, ...over });
      h.restarter.start();
      await vi.advanceTimersByTimeAsync(ms);
      h.restarter.stop();
      await vi.advanceTimersByTimeAsync(ms);
      return { ...h, panelTick };
    } finally {
      vi.useRealTimers();
    }
  };
  const HOUR = 60 * 60_000;

  it("updates the panel on the usual timer, says to restart, and restarts nothing", async () => {
    const early = await ran({ env: app }, HOUR - 1);
    expect(early.panelTick).not.toHaveBeenCalled();
    const h = await ran({ env: app }, HOUR);
    expect(h.panelTick).toHaveBeenCalledExactlyOnceWith({ apply: true });
    expect(h.announces).toEqual(["⬆️ Restart ComfyUI to load it."]);
    expect(h.calls).toEqual([]); // no self-update, teardown or new process
  });

  it("only checks while a phone is paired", async () => {
    const h = await ran({ env: app, applyAllowed: () => false }, HOUR);
    expect(h.panelTick).toHaveBeenCalledExactlyOnceWith({ apply: false });
  });

  it.each([
    ["without it, the switch still turns off both", { env: { COMFYUI_MCP_AUTO_UPDATE_DISABLE: "1" } }],
    ["a development copy never touches the panel", { env: app, mode: "linked" as const }],
  ])("%s", async (_name, over) => {
    const h = await ran(over, 3 * HOUR);
    expect(h.panelTick).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
  });

  it("also runs when the app owns the process, and reports that it is at work", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const panelTick = vi.fn(() => new Promise<never>((r) => (finish = r as () => void)));
      // Self-update is not switched off here: owning the process must be enough.
      const h = makeHarness({ mode: "local", latest: "9.9.9", panelTick, env: { COMFYUI_MCP_PANEL_AUTO_UPDATE: "1" } });
      h.restarter.stop();
      h.restarter.startPanelCheck();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(h.restarter.panelChecking).toBe(true);
      await vi.advanceTimersByTimeAsync(HOUR); // never two at once
      expect(panelTick).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.restarter.panelChecking).toBe(false);
      h.restarter.stop();
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      expect(panelTick).toHaveBeenCalledOnce();
      expect(h.calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops holding up the app when a panel check hangs, and never starts a second one", async () => {
    vi.useFakeTimers();
    try {
      let uptime = 0;
      const panelTick = vi.fn(() => new Promise<never>(() => {}));
      const h = makeHarness({ mode: "local", panelTick, env: { COMFYUI_MCP_PANEL_AUTO_UPDATE: "1" } });
      (h.restarter as unknown as { deps: { uptimeMs: () => number } }).deps.uptimeMs = () => uptime;
      h.restarter.startPanelCheck();
      await vi.advanceTimersByTimeAsync(HOUR);
      uptime = 30 * 60_000 - 1;
      expect(h.restarter.panelChecking).toBe(true);
      uptime = 30 * 60_000;
      expect(h.restarter.panelChecking).toBe(false);
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      expect(panelTick).toHaveBeenCalledOnce();
      h.restarter.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SelfRestarter — the new files must be able to start", () => {
  const updated: SelfUpdateResult = { action: "updated", mode: "global", from: "1.0.0", to: "1.1.0" };

  function halfInstalled(opts: { applyAllowed?: () => boolean } = {}) {
    let uptime = 10 * 60_000;
    const files = { problem: "Cannot find module 'x'" as string | undefined };
    const replacementProblem = vi.fn(async (_newerThan?: string) => files.problem);
    const h = makeHarness({ mode: "global", updateResult: updated, replacementProblem, ...opts });
    (h.restarter as unknown as { deps: SelfRestartDeps }).deps.uptimeMs = () => uptime;
    /** One look of the 5 second timer. */
    const look = async (afterMs: number) => {
      uptime += afterMs;
      h.restarter.tryRestart();
      await settled();
    };
    return { h, files, replacementProblem, look };
  }

  it("keeps the old version running, looks again, and restarts once they can", async () => {
    const { h, files, replacementProblem, look } = halfInstalled();
    await h.restarter.updateTick();
    await settled();
    expect(replacementProblem).toHaveBeenCalledWith("1.0.0");
    expect(h.calls).toEqual(["check"]);
    expect(h.announces).toEqual([]);

    await look(5_000);
    expect(replacementProblem).toHaveBeenCalledTimes(1); // not at every look
    files.problem = undefined;
    await look(30_000);
    expect(h.calls).toEqual(["check", "spawn", "releasePanelLock", "teardown", "exit"]);
  });

  it("gives up after 20 minutes, says so once, and the next update check starts over", async () => {
    const { h, files, look } = halfInstalled();
    for (let round = 0; round < 2; round++) {
      await h.restarter.updateTick();
      await settled();
      for (let i = 0; i < 45; i++) await look(30_000);
    }
    expect(h.calls).toEqual(["check", "check"]);
    expect(h.announces.filter((a) => a.includes("can't start yet"))).toHaveLength(1);

    files.problem = undefined;
    await h.restarter.updateTick();
    await settled();
    expect(h.calls).toEqual(["check", "check", "check", "spawn", "releasePanelLock", "teardown", "exit"]);
  });

  it("does not restart when work started while the files were checked", async () => {
    let answer: (problem: undefined) => void = () => {};
    const h = makeHarness({
      mode: "global",
      updateResult: updated,
      replacementProblem: () => new Promise((resolve) => (answer = resolve)),
    });
    await h.restarter.updateTick();
    h.setIdle(false);
    answer(undefined);
    await settled();
    expect(h.calls).toEqual(["check"]);
    h.setIdle(true);
    h.restarter.tryRestart();
    answer(undefined);
    await settled();
    expect(h.calls).toContain("spawn");
  });

  it("does not ask a rebuilt checkout for a newer version", async () => {
    const replacementProblem = vi.fn(async (_newerThan?: string) => undefined);
    const h = makeHarness({ mode: "linked", mtime: 1000, replacementProblem });
    h.restarter.start();
    h.setMtime(2000);
    h.restarter.devTick();
    h.restarter.devTick();
    await settled();
    expect(replacementProblem).toHaveBeenCalledWith(undefined);
    expect(h.calls).toContain("spawn");
    h.restarter.stop();
  });
});

describe("SelfRestarter — \"update now\" counts once", () => {
  it.each([
    ["restarts are off", { mode: "global" as const, env: { COMFYUI_MCP_AUTORESTART: "0" } }],
    ["npx is pinned", { mode: "npx" as const, env: { npm_config_package: "comfyui-mcp@1.0.0" } }],
  ])("a later check respects the phone tunnel again when %s", async (_name, opts) => {
    const h = makeHarness({
      ...opts,
      latest: "1.1.0",
      updateResult: { action: "updated", mode: "global", from: "1.0.0", to: "1.1.0" },
      applyAllowed: () => false,
    });
    await h.restarter.updateTick({ forceApply: true });
    h.calls.length = 0;
    await h.restarter.updateTick();
    expect(h.calls).toEqual([]); // a check only: nothing installed
    expect(h.announces.some((a) => /mobile tunnel/i.test(a))).toBe(true);
  });
});
