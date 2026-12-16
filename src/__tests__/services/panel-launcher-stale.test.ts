// A login service whose broker file is gone must not respawn forever.
//
// Seen on a real Mac: the LaunchAgent stayed registered and loaded (`RunAtLoad`
// + a bare `KeepAlive`) after ~/.comfyui-mcp had been deleted and recreated
// without launcher/broker.mjs. launchd started node every 10 seconds for six
// weeks — about 358,000 "Cannot find module" stacks and a 242 MB
// launcher-error.log — and nothing in `launcher status` or `connect` said so.
//
// What is executed here rather than described:
//   - the guard launchd runs is extracted from the generated plist and run under
//     a real /bin/sh against a missing broker, a missing node, and a fake node;
//   - the broker entrypoint is run as `node broker.mjs run` to observe its exit
//     status;
//   - `launcher status` is run through the real CLI entry.
// What cannot be executed here is launchd, systemd and Task Scheduler
// themselves: those tests assert the generated definitions, and every
// service-manager call goes to a recording fake. Nothing touches the real
// ~/Library/LaunchAgents or ~/.comfyui-mcp.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  PANEL_LAUNCHER_LABEL,
  PANEL_LAUNCHER_LOG_CAP_BYTES,
  PANEL_LAUNCHER_START_LIMIT_BURST,
  PANEL_LAUNCHER_START_LIMIT_INTERVAL_SECONDS,
  PANEL_LAUNCHER_TASK,
  PANEL_LAUNCHER_THROTTLE_SECONDS,
  PanelLauncherRefusedError,
  capPanelLauncherLogs,
  inspectPanelLauncherInstall,
  installPanelLauncher,
  linuxLauncherUnit,
  panelLauncherPaths,
  startPanelLauncherBroker,
  uninstallPanelLauncher,
} from "../../services/panel-launcher.js";
import {
  panelLauncherStaleNotice,
  warnIfPanelLauncherStale,
} from "../../services/panel-launcher-notice.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const posix = process.platform !== "win32";
const homes: string[] = [];
const quiet = (() => undefined) as never;

afterEach(() => {
  for (const home of homes.splice(0)) {
    try {
      uninstallPanelLauncher({ home, platform: "linux", exec: quiet });
    } catch {
      // A test that deliberately broke the home has nothing left to remove.
    }
    rmSync(home, { recursive: true, force: true });
  }
});

function fixture(): { home: string; source: string } {
  const home = mkdtempSync(join(tmpdir(), "cmcp-launcher-stale-"));
  homes.push(home);
  const source = join(home, "source.mjs");
  writeFileSync(source, "// compiled standalone broker\n", "utf8");
  return { home, source };
}

type Call = { file: string; args: string[] };

/** A service manager that records every call and fails the ones `fail` picks. */
function recorder(fail: (call: Call) => boolean = () => false): { calls: Call[]; exec: never } {
  const calls: Call[] = [];
  const exec = ((file: string, args: string[] = []) => {
    const call = { file, args: [...args] };
    calls.push(call);
    if (fail(call)) throw new Error(`${file} ${args.join(" ")} refused`);
    return "";
  }) as never;
  return { calls, exec };
}

async function install(platform: NodeJS.Platform, nodePath = process.execPath) {
  const { home, source } = fixture();
  const { calls, exec } = recorder();
  const paths = await installPanelLauncher({
    home,
    platform,
    nodePath,
    brokerSource: source,
    exec,
    spawnImpl: (() => ({ pid: undefined, unref() {} })) as never,
  });
  return { home, paths, calls };
}

/** The `<string>` members of ProgramArguments, XML-unescaped. */
function programArguments(plist: string): string[] {
  const array = plist.match(/<key>ProgramArguments<\/key><array>([\s\S]*?)<\/array>/)?.[1] ?? "";
  return [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) =>
    m[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"),
  );
}

describe("macOS LaunchAgent limits itself", () => {
  it("restarts only after an unsuccessful exit, throttled, with no launchd-owned log paths", async () => {
    const { paths } = await install("darwin");
    const plist = readFileSync(paths.macPlist, "utf8");

    // The bare `KeepAlive = true` is what respawned a missing broker forever.
    expect(plist).not.toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
    expect(plist).toContain(
      `<key>ThrottleInterval</key><integer>${PANEL_LAUNCHER_THROTTLE_SECONDS}</integer>`,
    );
    expect(PANEL_LAUNCHER_THROTTLE_SECONDS).toBeGreaterThan(10); // launchd's default
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    // launchd creating these is what re-made the deleted launcher directory and
    // gave the loop a file to fill. The guard opens the logs instead.
    expect(plist).not.toContain("StandardOutPath");
    expect(plist).not.toContain("StandardErrorPath");

    const args = programArguments(plist);
    expect(args.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(args.slice(3, 6)).toEqual([process.execPath, paths.broker, "run"]);
    expect(args[6]).toMatch(/^--broker-id=/);
    expect(args[7]).toMatch(/^--install-id=/);
  });

  it("unloads by label before the plist path, so a job with no plist can still be unloaded", async () => {
    const { calls, paths } = await install("darwin");
    const bootouts = calls.filter((c) => c.file === "launchctl" && c.args[0] === "bootout");
    expect(bootouts[0].args[1]).toMatch(new RegExp(`^gui/\\d+/${PANEL_LAUNCHER_LABEL}$`));
    expect(calls.some((c) => c.args[0] === "bootstrap" && c.args[2] === paths.macPlist)).toBe(true);
  });

  describe.skipIf(!posix)("the guard, run under a real shell", () => {
    const shells = ["/bin/sh", "/bin/dash", "/bin/bash"].filter((sh) => existsSync(sh));

    async function guardFixture() {
      const { home, paths } = await install("darwin");
      const guard = programArguments(readFileSync(paths.macPlist, "utf8"))[2];
      // Stands in for node: proves it was exec'd with the broker's argv, on both
      // streams, and that its exit status is the job's exit status.
      const fakeNode = join(home, "fake-node");
      writeFileSync(fakeNode, '#!/bin/sh\necho "argv: $*"\necho "to stderr" >&2\nexit 3\n', "utf8");
      chmodSync(fakeNode, 0o755);
      const out = join(paths.launcherDir, "launcher.log");
      const err = join(paths.launcherDir, "launcher-error.log");
      return { home, paths, guard, fakeNode, out, err };
    }

    it.each(shells)("%s: a missing broker is a silent, successful no-op", async (sh) => {
      const { paths, guard, fakeNode } = await guardFixture();
      // The observed state: the whole launcher directory is gone.
      rmSync(paths.launcherDir, { recursive: true, force: true });

      const run = spawnSync(sh, ["-c", guard, fakeNode, paths.broker, "run", "--broker-id=x"], {
        encoding: "utf8",
      });

      // Exit 0 is what stops launchd: SuccessfulExit=false restarts only a
      // non-zero exit. And nothing recreates the directory or writes a log.
      expect(run.status).toBe(0);
      expect(run.stdout + run.stderr).toBe("");
      expect(existsSync(paths.launcherDir)).toBe(false);
    });

    it.each(shells)("%s: a missing node is the same no-op", async (sh) => {
      const { home, paths, guard, err } = await guardFixture();
      const run = spawnSync(sh, ["-c", guard, join(home, "node-was-uninstalled"), paths.broker, "run"], {
        encoding: "utf8",
      });
      expect(run.status).toBe(0);
      expect(existsSync(err)).toBe(false);
    });

    it.each(shells)("%s: a present broker is exec'd with its argv, logs appended", async (sh) => {
      const { paths, guard, fakeNode, out, err } = await guardFixture();
      writeFileSync(err, "earlier line\n", "utf8");

      const run = spawnSync(
        sh,
        ["-c", guard, fakeNode, paths.broker, "run", "--broker-id=b", "--install-id=i"],
        { encoding: "utf8" },
      );

      expect(run.status).toBe(3);
      expect(readFileSync(out, "utf8")).toBe(`argv: ${paths.broker} run --broker-id=b --install-id=i\n`);
      expect(readFileSync(err, "utf8")).toBe("earlier line\nto stderr\n");
    });

    it.each(shells)("%s: a log past the cap is emptied before the broker starts", async (sh) => {
      const { paths, guard, fakeNode, out, err } = await guardFixture();
      writeFileSync(err, Buffer.alloc(PANEL_LAUNCHER_LOG_CAP_BYTES + 1, "x"));
      writeFileSync(out, Buffer.alloc(PANEL_LAUNCHER_LOG_CAP_BYTES, "y")); // AT the cap: kept

      spawnSync(sh, ["-c", guard, fakeNode, paths.broker, "run"], { encoding: "utf8" });

      expect(readFileSync(err, "utf8")).toBe("to stderr\n");
      expect(statSync(out).size).toBeGreaterThan(PANEL_LAUNCHER_LOG_CAP_BYTES);
    });

    it("works from a home directory with a space and a quote in it", async () => {
      const { home, guard, fakeNode } = await guardFixture();
      const odd = join(home, "it's a dir", "launcher");
      mkdirSync(odd, { recursive: true });
      const broker = join(odd, "broker.mjs");
      writeFileSync(broker, "", "utf8");
      const run = spawnSync("/bin/sh", ["-c", guard, fakeNode, broker, "run"], { encoding: "utf8" });
      expect(run.status).toBe(3);
      expect(readFileSync(join(odd, "launcher.log"), "utf8")).toBe(`argv: ${broker} run\n`);
    });
  });
});

describe("systemd user unit limits itself", () => {
  it("skips a missing broker and caps restarts", async () => {
    const { paths } = await install("linux");
    const unit = readFileSync(paths.linuxService, "utf8");
    const [unitSection, rest] = unit.split("[Service]");
    const serviceSection = rest.split("[Install]")[0];

    // [Unit], where systemd reads them; in [Service] they are ignored with a warning.
    expect(unitSection).toContain(`ConditionPathExists=${paths.broker}\n`);
    expect(unitSection).toContain(
      `StartLimitIntervalSec=${PANEL_LAUNCHER_START_LIMIT_INTERVAL_SECONDS}\n`,
    );
    expect(unitSection).toContain(`StartLimitBurst=${PANEL_LAUNCHER_START_LIMIT_BURST}\n`);
    expect(serviceSection).toContain("Restart=on-failure\n");
    expect(serviceSection).toMatch(/RestartSec=\d+\n/);
    expect(serviceSection).not.toContain("StartLimit");

    // The burst must be reachable inside the window at the configured pace,
    // or the limit never trips and the unit restarts forever after all.
    const restartSec = Number(serviceSection.match(/RestartSec=(\d+)/)?.[1]);
    expect(restartSec * PANEL_LAUNCHER_START_LIMIT_BURST).toBeLessThan(
      PANEL_LAUNCHER_START_LIMIT_INTERVAL_SECONDS,
    );
  });

  it("writes a literal percent in the condition path as %%", () => {
    const unit = linuxLauncherUnit({
      nodePath: "/usr/bin/node",
      broker: "/home/50%off/.comfyui-mcp/launcher/broker.mjs",
      brokerId: "b",
      installId: "i",
    });
    expect(unit).toContain("ConditionPathExists=/home/50%%off/.comfyui-mcp/launcher/broker.mjs\n");
  });
});

describe("Windows start-up entries tolerate a missing broker", () => {
  it("the launcher script exits 0 before running node when the broker is gone", async () => {
    const { paths } = await install("win32", "C:\\node\\node.exe");
    const lines = readFileSync(paths.windowsScript, "utf8").split("\r\n");
    const guard = lines.indexOf(`if not exist "${paths.broker}" exit /b 0`);
    const start = lines.findIndex((l) => l.startsWith('"C:\\node\\node.exe"'));
    expect(guard).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(guard);
  });

  it("the Startup entry does not `start` a script that no longer exists", async () => {
    const { home, source } = fixture();
    const denied = recorder((c) => c.file === "schtasks.exe");
    const paths = await installPanelLauncher({
      home,
      platform: "win32",
      brokerSource: source,
      exec: denied.exec,
      spawnImpl: (() => ({ pid: undefined, unref() {} })) as never,
    });
    expect(readFileSync(paths.windowsStartup, "utf8")).toBe(
      `@echo off\r\nif exist "${paths.windowsScript}" start "" /min "${paths.windowsScript}"\r\n`,
    );
  });
});

describe("the broker tells the service manager not to retry a refusal", () => {
  it("refuses, rather than fails, when there is no install to run", async () => {
    const { home } = fixture();
    await expect(startPanelLauncherBroker(home)).rejects.toBeInstanceOf(PanelLauncherRefusedError);
  });

  it("refuses when the command line belongs to a replaced install", async () => {
    const { home } = await install("linux");
    await expect(
      startPanelLauncherBroker(home, { expectedInstallId: "x".repeat(32) }),
    ).rejects.toBeInstanceOf(PanelLauncherRefusedError);
  });

  it("the installed entrypoint exits 0 on a refusal", () => {
    // The module's own entrypoint branch, reached the way a login service
    // reaches it: `node broker.mjs run …`, in a home with no config. broker.mjs
    // here is a one-line shim importing the source (through tsx), because the
    // branch keys on the invoked file's name.
    const { home } = fixture();
    const dir = join(home, ".comfyui-mcp", "launcher");
    mkdirSync(dir, { recursive: true });
    const module = pathToFileURL(join(ROOT, "src", "services", "panel-launcher.ts")).href;
    writeFileSync(join(dir, "broker.mjs"), `import ${JSON.stringify(module)};\n`, "utf8");

    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(dir, "broker.mjs"),
        "run",
        `--broker-id=${"b".repeat(32)}`,
        `--install-id=${"i".repeat(32)}`,
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home },
        timeout: 60_000,
      },
    );

    expect(run.stderr).toContain("ComfyUI MCP launcher failed: Panel launcher is not installed");
    // 0, not 1: launchd (SuccessfulExit=false) and systemd (Restart=on-failure)
    // restart only an unsuccessful exit.
    expect(run.status).toBe(0);
  }, 90_000);
});

describe("a stale install is visible", () => {
  it.each(["darwin", "linux"] as const)(
    "%s: a registered service with no broker file is reported, with both ways out",
    async (platform) => {
      const { home, paths } = await install(platform);
      expect(inspectPanelLauncherInstall({ home, platform }).problem).toBeUndefined();

      rmSync(paths.launcherDir, { recursive: true, force: true });

      const state = inspectPanelLauncherInstall({ home, platform });
      expect(state).toMatchObject({
        registered: true,
        registration: platform === "darwin" ? paths.macPlist : paths.linuxService,
        brokerPresent: false,
        problem: "broker_missing",
        missing: paths.broker,
      });
      const notice = panelLauncherStaleNotice(state)!;
      expect(notice).not.toContain("\n"); // one line
      expect(notice).toContain(paths.broker);
      expect(notice).toContain("`comfyui-mcp launcher install`");
      expect(notice).toContain("`comfyui-mcp launcher uninstall`");
    },
  );

  it("win32: a Startup entry with no broker file is reported without asking the scheduler", async () => {
    const { home, source } = fixture();
    const denied = recorder((c) => c.file === "schtasks.exe");
    const paths = await installPanelLauncher({
      home,
      platform: "win32",
      brokerSource: source,
      exec: denied.exec,
      spawnImpl: (() => ({ pid: undefined, unref() {} })) as never,
    });
    rmSync(paths.launcherDir, { recursive: true, force: true });

    const probe = recorder();
    const state = inspectPanelLauncherInstall({ home, platform: "win32", exec: probe.exec });
    expect(state).toMatchObject({ registration: paths.windowsStartup, problem: "broker_missing" });
    expect(probe.calls).toEqual([]);
  });

  it("win32: a scheduled task is found when something on disk says a launcher was installed", async () => {
    const { home, paths } = await install("win32");
    rmSync(paths.broker, { force: true });

    const probe = recorder();
    const state = inspectPanelLauncherInstall({ home, platform: "win32", exec: probe.exec });
    expect(probe.calls).toEqual([
      { file: "schtasks.exe", args: ["/Query", "/TN", PANEL_LAUNCHER_TASK] },
    ]);
    expect(state.problem).toBe("broker_missing");

    // No task → not registered → nothing to report.
    const absent = recorder(() => true);
    expect(inspectPanelLauncherInstall({ home, platform: "win32", exec: absent.exec }).registered).toBe(false);
  });

  it("win32: a machine that never had a launcher is not charged a schtasks call", () => {
    const { home } = fixture();
    const probe = recorder();
    expect(inspectPanelLauncherInstall({ home, platform: "win32", exec: probe.exec }).registered).toBe(false);
    expect(probe.calls).toEqual([]);
  });

  it("a registered service with a broker but no config is reported too", async () => {
    const { home, paths } = await install("darwin");
    rmSync(paths.config, { force: true });
    expect(inspectPanelLauncherInstall({ home, platform: "darwin" })).toMatchObject({
      problem: "config_missing",
      missing: paths.config,
    });
  });

  it("no registration means nothing to say, whatever else is missing", () => {
    const { home } = fixture();
    const state = inspectPanelLauncherInstall({ home, platform: "darwin" });
    expect(state).toMatchObject({ registered: false, brokerPresent: false });
    expect(panelLauncherStaleNotice(state)).toBeNull();
  });

  it("connect start-up says so, bounds the log, and removes nothing", async () => {
    const { home, paths } = await install("darwin");
    rmSync(paths.launcherDir, { recursive: true, force: true });
    // What an old registration leaves behind: a recreated directory holding a
    // runaway error log and nothing else.
    mkdirSync(paths.launcherDir, { recursive: true });
    const errorLog = join(paths.launcherDir, "launcher-error.log");
    writeFileSync(errorLog, Buffer.alloc(PANEL_LAUNCHER_LOG_CAP_BYTES + 1, "x"));

    const written: string[] = [];
    const notice = warnIfPanelLauncherStale({ home, platform: "darwin", write: (l) => written.push(l) });

    expect(notice).toContain("`comfyui-mcp launcher install`");
    expect(written.join("")).toContain(notice!);
    expect(statSync(errorLog).size).toBe(0);
    // Reported, not repaired and not removed.
    expect(existsSync(paths.macPlist)).toBe(true);
    expect(existsSync(paths.launcherDir)).toBe(true);
    expect(existsSync(paths.broker)).toBe(false);
  });

  it("connect start-up is silent, and leaves the log alone, for a healthy install", async () => {
    const { home, paths } = await install("darwin");
    const errorLog = join(paths.launcherDir, "launcher-error.log");
    writeFileSync(errorLog, Buffer.alloc(PANEL_LAUNCHER_LOG_CAP_BYTES + 1, "x"));
    const written: string[] = [];
    expect(warnIfPanelLauncherStale({ home, platform: "darwin", write: (l) => written.push(l) })).toBeNull();
    expect(written).toEqual([]);
    expect(statSync(errorLog).size).toBe(PANEL_LAUNCHER_LOG_CAP_BYTES + 1);
  });

  it("boot.ts runs the check on the connect path, before the orchestrator starts", () => {
    // A text fact about wiring: boot.ts is a program that seizes stdio, so it
    // cannot be imported here.
    const boot = readFileSync(join(ROOT, "src", "boot.ts"), "utf8");
    const check = boot.indexOf("warnIfPanelLauncherStale()");
    expect(check).toBeGreaterThan(boot.indexOf("if (cli.panelOrchestrator)"));
    // Anchored on the import of the orchestrator module: the line after it is
    // the call that never returns.
    const orchestrator = boot.indexOf('await import("./orchestrator/index.js")', check);
    expect(orchestrator).toBeGreaterThan(check);
    expect(boot.slice(check, orchestrator)).not.toContain("return;");
  });

  it("`launcher status` reports it: JSON on stdout, the sentence on stderr", () => {
    // The real CLI entry, in a throwaway home, for whatever platform this is.
    const { home } = fixture();
    const paths = panelLauncherPaths(home);
    const registration =
      process.platform === "darwin"
        ? paths.macPlist
        : process.platform === "win32"
          ? paths.windowsStartup
          : paths.linuxService;
    mkdirSync(dirname(registration), { recursive: true });
    writeFileSync(registration, "stale registration\n", "utf8");

    const run = spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "src", "index.ts"), "launcher", "status"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming") },
        timeout: 60_000,
      },
    );

    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      installed: false,
      running: false,
      registered: true,
      broker_present: false,
      stale: true,
      problem: "broker_missing",
      missing: paths.broker,
    });
    expect(run.stderr).toContain("`comfyui-mcp launcher install`");
    expect(run.stderr).toContain("`comfyui-mcp launcher uninstall`");
    expect(run.stderr).toContain(paths.broker);
    // Looking is all it did.
    expect(existsSync(registration)).toBe(true);
  }, 90_000);
});

describe("the service log stays bounded", () => {
  it("empties a log past the cap and leaves a smaller one alone", () => {
    const { home } = fixture();
    const dir = panelLauncherPaths(home).launcherDir;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "launcher-error.log"), Buffer.alloc(2048, "x"));
    writeFileSync(join(dir, "launcher.log"), Buffer.alloc(1024, "y"));

    expect(capPanelLauncherLogs(home, 1024)).toEqual([join(dir, "launcher-error.log")]);
    expect(statSync(join(dir, "launcher-error.log")).size).toBe(0);
    expect(statSync(join(dir, "launcher.log")).size).toBe(1024);
  });

  it.skipIf(!posix)("never truncates through a symlink", () => {
    const { home } = fixture();
    const dir = panelLauncherPaths(home).launcherDir;
    mkdirSync(dir, { recursive: true });
    const elsewhere = join(home, "someone-elses-file");
    writeFileSync(elsewhere, Buffer.alloc(2048, "x"));
    symlinkSync(elsewhere, join(dir, "launcher-error.log"));

    expect(capPanelLauncherLogs(home, 1024)).toEqual([]);
    expect(statSync(elsewhere).size).toBe(2048);
  });

  it("is a no-op when there is no launcher directory", () => {
    const { home } = fixture();
    expect(capPanelLauncherLogs(home)).toEqual([]);
    expect(existsSync(panelLauncherPaths(home).launcherDir)).toBe(false);
  });
});

describe("uninstall cleans up a stale install", () => {
  /** The observed state: plist registered, launcher dir holding only logs, no config. */
  function staleMac() {
    const { home } = fixture();
    const paths = panelLauncherPaths(home);
    mkdirSync(dirname(paths.macPlist), { recursive: true });
    writeFileSync(paths.macPlist, "<plist/>\n", "utf8");
    mkdirSync(paths.launcherDir, { recursive: true });
    writeFileSync(join(paths.launcherDir, "launcher.log"), "", "utf8");
    writeFileSync(join(paths.launcherDir, "launcher-error.log"), "Cannot find module\n", "utf8");
    return { home, paths };
  }

  it("darwin: removes the plist and the leftover directory", () => {
    const { home, paths } = staleMac();
    const { calls, exec } = recorder();

    const result = uninstallPanelLauncher({ home, platform: "darwin", exec });

    expect(result).toEqual({ serviceStillLoaded: false });
    expect(calls[0].args.slice(0, 2)).toEqual([
      "bootout",
      expect.stringMatching(new RegExp(`^gui/\\d+/${PANEL_LAUNCHER_LABEL}$`)),
    ]);
    expect(existsSync(paths.macPlist)).toBe(false);
    expect(existsSync(paths.launcherDir)).toBe(false);
    expect(inspectPanelLauncherInstall({ home, platform: "darwin" }).registered).toBe(false);
  });

  it("darwin: still removes everything when `launchctl bootout` fails, and says the job is loaded", () => {
    const { home, paths } = staleMac();
    // bootout refuses in both forms; `print` answers, i.e. launchd still has it.
    const { calls, exec } = recorder((c) => c.args[0] === "bootout");

    const result = uninstallPanelLauncher({ home, platform: "darwin", exec, loadedCheckDelayMs: 0 });

    const bootouts = calls.filter((c) => c.args[0] === "bootout");
    expect(bootouts).toHaveLength(2); // by label, then by plist path
    expect(bootouts[1].args[2]).toBe(paths.macPlist);
    expect(result.serviceStillLoaded).toBe(true);
    expect(result.unloadCommand).toMatch(
      new RegExp(`^launchctl bootout gui/\\d+/${PANEL_LAUNCHER_LABEL}$`),
    );
    // The files go regardless: with no plist it cannot load at the next login.
    expect(existsSync(paths.macPlist)).toBe(false);
    expect(existsSync(paths.launcherDir)).toBe(false);
    expect(existsSync(paths.config)).toBe(false);
  });

  it("darwin: a refused bootout for a job that is simply not loaded is not a warning", () => {
    const { home, paths } = staleMac();
    const { exec } = recorder(() => true); // bootout and print both fail

    const result = uninstallPanelLauncher({ home, platform: "darwin", exec, loadedCheckDelayMs: 0 });

    expect(result).toEqual({ serviceStillLoaded: false });
    expect(existsSync(paths.macPlist)).toBe(false);
  });

  it("linux: removes a unit left behind with no broker, even when systemctl fails", () => {
    const { home } = fixture();
    const paths = panelLauncherPaths(home);
    for (const file of [paths.linuxService, paths.linuxAutostart]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "stale\n", "utf8");
    }
    const { exec } = recorder(() => true);

    uninstallPanelLauncher({ home, platform: "linux", exec });

    expect(existsSync(paths.linuxService)).toBe(false);
    expect(existsSync(paths.linuxAutostart)).toBe(false);
    expect(inspectPanelLauncherInstall({ home, platform: "linux" }).registered).toBe(false);
  });

  it("win32: removes a Startup entry left behind with no broker, even when schtasks fails", () => {
    const { home } = fixture();
    const paths = panelLauncherPaths(home);
    mkdirSync(dirname(paths.windowsStartup), { recursive: true });
    writeFileSync(paths.windowsStartup, "stale\r\n", "utf8");
    const { exec } = recorder(() => true);

    uninstallPanelLauncher({ home, platform: "win32", exec });

    expect(existsSync(paths.windowsStartup)).toBe(false);
    expect(inspectPanelLauncherInstall({ home, platform: "win32", exec }).registered).toBe(false);
  });

  it("a repair over the stale state leaves a working, self-limiting install", async () => {
    const { home, paths } = staleMac();
    const source = join(home, "source.mjs");
    const { exec } = recorder();

    await installPanelLauncher({ home, platform: "darwin", brokerSource: source, exec });

    expect(inspectPanelLauncherInstall({ home, platform: "darwin" }).problem).toBeUndefined();
    expect(readFileSync(paths.macPlist, "utf8")).toContain("<key>SuccessfulExit</key><false/>");
  });
});
