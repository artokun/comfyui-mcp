// Orchestrator self-updater + self-restarter.
//
// self-update.ts can refresh the package ON DISK, but a long-lived orchestrator
// process keeps running the OLD code until someone restarts it — the exact trap
// that produced "regression" reports from a days-old process serving a freshly
// rebuilt dist. This engine closes the loop for the PANEL ORCHESTRATOR mode
// (`connect` / `--panel-orchestrator`) only:
//
//   - PUBLISHED installs (global / local / npx): periodically re-check the npm
//     registry. global/local self-update on disk (self-update.ts) and then
//     restart into the new code; an UNPINNED npx launch respawns pinned to the
//     new version (npx fetches it on launch). An exact npx version pin is a
//     stability boundary and is never replaced by this process.
//   - DEV installs (npm link / checkout): NEVER touch the disk — instead watch
//     the running entry script's mtime and restart when a rebuild lands, so
//     `npm run build` is all a developer needs.
//
// Restart discipline: a restart may NEVER eat a reply. We wait until every
// agent is idle with nothing queued (plus any extra caller gate — held
// messages, a render in flight), announce to the panel, spawn a DETACHED
// replacement with the same command line, drop any panel-op.lock we still
// hold (#1953 — the successor otherwise waits forever behind a dead pid),
// then run the caller's clean teardown and exit. The replacement rides the
// bridge's existing bind-retry while our port frees; agent sessions resume
// from the durable session store; the panel reconnects on its own.
//
// Loop safety: restarts are strictly CHANGE-driven (a version newer than the
// one running, or an entry mtime newer than the one we booted with), so a
// freshly restarted process observes "no change" and settles. A minimum-uptime
// guard adds defense in depth. NEVER used in MCP stdio mode — the MCP client
// owns that lifecycle.
//
// Opt-outs (default ON):
//   COMFYUI_MCP_AUTO_UPDATE_DISABLE=1  master off (checks + restarts;
//                                      COMFYUI_MCP_AUTOUPDATE=0 still works)
//   COMFYUI_MCP_AUTORESTART=0          keep checking/notifying, never restart
//   COMFYUI_MCP_UPDATE_CHECK_MS        registry re-check period (default 1h)

import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { comfyuiStartEnv } from "./credential-addresses.js";
import { join, resolve } from "node:path";
import {
  PACKAGE_NAME,
  checkAndSelfUpdate,
  detectInstallMode,
  getLatestPublishedVersion,
  isAutoUpdateDisabled,
  isNewer,
  type InstallInfo,
} from "./self-update.js";
import { releaseOwnedPanelLock } from "./panel-pin-guard.js";
import { replacementProblem } from "./replacement-check.js";
import { logger } from "../utils/logger.js";
import { deferredAutoUpdateNote } from "./auto-update-gate.js";
import { pinBoundBridgePort, resolveBridgePort } from "./bridge-ports.js";

/** Registry re-check period. An hour keeps update latency low at ~24 tiny
 *  registry GETs a day; override for tuning/tests. */
const DEFAULT_UPDATE_CHECK_MS = 60 * 60 * 1000;
/** Dev rebuild watch period — a cheap statSync, so it can be tight. */
const DEV_WATCH_MS = 10_000;
/** A rebuild writes many files; require the entry mtime to hold still for one
 *  extra poll so we don't restart into a half-written dist. */
const DEV_SETTLE_POLLS = 2;
/** How often to re-test the idle gate while a restart is pending. */
const IDLE_POLL_MS = 5_000;
/** A panel check that takes longer than this no longer holds up a stop. That is safe: Manager
 *  works in ComfyUI's process, and our own folder moves are journaled for the next start. */
const PANEL_CHECK_LIMIT_MS = 30 * 60_000;
/** Defense-in-depth against restart churn: never restart a process younger
 *  than this (change-driven triggers make a true loop impossible anyway). */
const MIN_UPTIME_MS = 2 * 60 * 1000;

/** Another process can still be writing the files it installed. npm puts package.json in
 *  place before it is done, so a version found on disk waits this long before a restart. */
const FOREIGN_INSTALL_SETTLE_MS = 2 * 60 * 1000;
/** That wait is a guess. When the new files cannot start yet, look again this often, for
 *  about 20 minutes. After that the next update check begins anew. */
const NOT_READY_RETRY_MS = 30_000;
const NOT_READY_TRIES = 40;

/** npm's exec runner passes the package spec that selected this process. */
const NPX_PACKAGE_SPEC_ENV = "npm_config_package";
const NPX_HANDOFF_ENV = "COMFYUI_MCP_NPX_HANDOFF_VERSION";
/** An exact version is a pin; tags and ranges retain the normal update policy. */
const EXACT_VERSION_SPEC =
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? undefined : env[key];
}

function exactVersionFromSpec(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const prefix = `${PACKAGE_NAME}@`;
  if (!raw.toLowerCase().startsWith(prefix)) return undefined;
  const requested = raw.slice(prefix.length).trim();
  return EXACT_VERSION_SPEC.test(requested) ? requested : undefined;
}

/** Read the launch spec npm records beside an npx execution cache. */
function npxCachePackageSpec(packageDir: string | undefined): string | undefined {
  if (!packageDir) return undefined;
  try {
    // npx's package root is `_npx/<hash>`, two levels above the resolved
    // package (`_npx/<hash>/node_modules/comfyui-mcp`). Its `_npx.packages`
    // entry preserves an exact positional spec even though the child process
    // itself receives only the resolved package's argv.
    const cacheRoot = resolve(packageDir, "..", "..");
    const metadata = JSON.parse(
      readFileSync(join(cacheRoot, "package.json"), "utf8"),
    ) as { _npx?: { packages?: unknown } };
    const packages = metadata._npx?.packages;
    if (!Array.isArray(packages)) return undefined;
    return packages.find(
      (candidate): candidate is string =>
        typeof candidate === "string" && candidate.toLowerCase().startsWith(`${PACKAGE_NAME}@`),
    );
  } catch {
    return undefined;
  }
}

/** Parse a raw npx command line when one is available to the caller. */
function npxArgvPackageSpec(argv: readonly string[]): string | undefined {
  const npxIndex = argv.findIndex((arg) => /(?:^|[\\/])npx(?:\.cmd)?$/i.test(arg));
  if (npxIndex < 0) return undefined;
  for (const arg of argv.slice(npxIndex + 1)) {
    if (arg === "--" || arg === "-y" || arg === "--yes") continue;
    if (arg.startsWith("-")) continue;
    if (arg.toLowerCase().startsWith(`${PACKAGE_NAME}@`)) return arg;
    if (arg.toLowerCase() === PACKAGE_NAME) return undefined;
    break;
  }
  return undefined;
}

/**
 * Return the exact version requested by the npx invocation, if one is known.
 *
 * Positional npx launches do not pass their package spec in the child
 * environment or argv. npm does preserve it in the npx cache-root manifest;
 * that is the production source of truth. Environment/raw-command fallbacks
 * keep this helper useful for alternate npm runners and direct tests. Treat
 * only an exact semver as a pin: a bare package, `@latest`, and ranges/tags
 * retain the existing auto-update behavior.
 */
export function npxVersionPin(
  env: NodeJS.ProcessEnv = process.env,
  packageDir?: string,
  argv: readonly string[] = process.argv,
): string | undefined {
  const requested =
    exactVersionFromSpec(envValue(env, NPX_PACKAGE_SPEC_ENV)?.trim()) ??
    exactVersionFromSpec(npxArgvPackageSpec(argv));
  if (requested) return requested;
  const cached = exactVersionFromSpec(npxCachePackageSpec(packageDir));
  // npm records our own exact replacement in _npx.packages too (#1471).
  // Only that child may disregard the matching cache entry. A fresh manual
  // launch of the same cached build must still respect the user's pin.
  if (cached && Number(env.COMFYUI_MCP_RESTART_GEN) > 0 && env[NPX_HANDOFF_ENV] === cached) {
    return undefined;
  }
  return cached;
}

export interface SelfRestartDeps {
  env: () => NodeJS.ProcessEnv;
  /** Raw process argv, injectable for launch-shape tests. */
  argv?: () => readonly string[];
  detectInstall: () => InstallInfo;
  /** self-update.ts policy engine (updates global/local installs on disk). */
  checkAndSelfUpdate: typeof checkAndSelfUpdate;
  latestVersion: () => Promise<string | undefined>;
  /** mtime (ms) of the running entry script, or undefined. Never throws. */
  entryMtime: () => number | undefined;
  /** Every agent idle + nothing queued (caller may fold in extra gates). */
  allIdle: () => boolean;
  /** No agent is working, so npm may replace the files. Defaults to allIdle. */
  agentsIdle?: () => boolean;
  /**
   * #1963 — may we APPLY (disk mutate + restart)? Checking still runs when this
   * is false. Default true so MCP-stdio / tests without a pairing context apply
   * as they always have. The orchestrator wires the transport gate here; it is
   * NOT folded into allIdle, because idle is about in-flight work and this is
   * about a phone whose tunnel URL would die on a restart.
   */
  applyAllowed: () => boolean;
  /**
   * Same periodic tick as the orchestrator check, for the sidebar panel. The
   * restarter passes the same `apply` bit so a tunnel pairing cannot update
   * one and not the other. Optional: stdio / tests without a panel skip it.
   * The restarter owns deferred/updated announcements so they fire once.
   */
  panelTick?: (opts: { apply: boolean }) => Promise<{
    action: string;
    from?: string;
    to?: string;
    note?: string;
    gitCopy?: boolean;
  } | void>;
  /** The panel that was just updated is a git copy: tell every tab where its edits are. */
  announceGitCopy?: () => void;
  /** Broadcast a chat line to every panel tab. */
  announce: (text: string) => void;
  /** Clean teardown (close bridge/listeners, stop agents) — NO process.exit. */
  teardown: () => Promise<void>;
  /** Why the files on disk cannot start, or undefined when they can. Must not start a bridge. */
  replacementProblem: (newerThan?: string) => Promise<string | undefined>;
  /** Spawn the detached replacement process. Returns false on failure. */
  spawnReplacement: (opts: { npxVersion?: string }) => boolean;
  /**
   * Drop a panel-op.lock this process owns. Called after a successful spawn
   * and before teardown so the successor is not blocked by a lock whose
   * owner is about to exit (#1953).
   */
  releasePanelLock: () => void;
  exit: (code: number) => void;
  uptimeMs: () => number;
}

function defaultEntryMtime(): number | undefined {
  try {
    const entry = process.argv[1];
    if (!entry) return undefined;
    return statSync(entry).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Env handed to a self-restart child. Pins `COMFYUI_MCP_BRIDGE_PORT` to the
 * port the parent is actually bound to so a compiled-default change cannot
 * silently move a live session (#2030).
 */
export function selfRestartChildEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
  boundPort: number = resolveBridgePort(parentEnv),
): NodeJS.ProcessEnv {
  const gen = Number(parentEnv.COMFYUI_MCP_RESTART_GEN ?? "0") + 1;
  return pinBoundBridgePort(boundPort, {
    ...parentEnv,
    ...comfyuiStartEnv(parentEnv.COMFYUI_URL),
    COMFYUI_MCP_RESTART_GEN: String(gen),
  });
}

export type SpawnReplacementFn = (
  command: string,
  args: readonly string[],
  options: {
    detached?: boolean;
    stdio?: "inherit";
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
    windowsHide?: boolean;
  },
) => { pid?: number; unref: () => void };

export type SpawnReplacementOpts = {
  npxVersion?: string;
  env?: NodeJS.ProcessEnv;
  /** Port the parent is actually bound to. Passed through to selfRestartChildEnv
   *  so a compiled-default change cannot silently move a live 9180 session. */
  boundPort?: number;
  spawn?: SpawnReplacementFn;
};

/**
 * Spawn the replacement orchestrator, detached, sharing our stdio so it keeps
 * logging into the same terminal. Same argv for dev/global/local (the on-disk
 * code is already new); npx respawns via `npx -y comfyui-mcp@<version>` because
 * re-execing the cached entry would just re-run the OLD cached code. Args after
 * the version are our own argv tail — typed by the user at launch, not remote
 * input.
 *
 * The bound port is a distinct argument to `selfRestartChildEnv` — not re-derived
 * from the parent env inside that helper — so a test that passes 9180 against an
 * unpinned parent goes red if this call drops `boundPort`.
 */
export function defaultSpawnReplacement(opts: SpawnReplacementOpts = {}): boolean {
  try {
    const parentEnv = opts.env ?? process.env;
    const boundPort = opts.boundPort ?? resolveBridgePort(parentEnv);
    const env = selfRestartChildEnv(parentEnv, boundPort);
    if (opts.npxVersion) env[NPX_HANDOFF_ENV] = opts.npxVersion;
    else delete env[NPX_HANDOFF_ENV];
    const spawnFn: SpawnReplacementFn = opts.spawn ?? (spawn as unknown as SpawnReplacementFn);
    const isWin = process.platform === "win32";
    const child = opts.npxVersion
      ? spawnFn(
          isWin ? "npx.cmd" : "npx",
          ["-y", `${PACKAGE_NAME}@${opts.npxVersion}`, ...process.argv.slice(2)],
          { detached: true, stdio: "inherit", env, shell: isWin },
        )
      : spawnFn(process.execPath, process.argv.slice(1), {
          detached: true,
          stdio: "inherit",
          env,
          windowsHide: true,
        });
    if (!child.pid) return false;
    child.unref();
    return true;
  } catch (err) {
    logger.error(`[self-restart] spawn failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export const defaultSelfRestartDeps: SelfRestartDeps = {
  env: () => process.env,
  detectInstall: () => detectInstallMode(),
  checkAndSelfUpdate,
  latestVersion: () => getLatestPublishedVersion(),
  entryMtime: defaultEntryMtime,
  allIdle: () => true,
  applyAllowed: () => true,
  announce: () => {},
  teardown: async () => {},
  replacementProblem: (newerThan) => replacementProblem(process.argv[1], newerThan),
  spawnReplacement: defaultSpawnReplacement,
  releasePanelLock: () => {
    releaseOwnedPanelLock();
  },
  exit: (code) => process.exit(code),
  uptimeMs: () => process.uptime() * 1000,
};

function isRestartDisabled(env: NodeJS.ProcessEnv): boolean {
  const v = (env.COMFYUI_MCP_AUTORESTART ?? "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "no" || v === "off";
}

/**
 * Can this process restart itself to apply an update? Both switches, in one
 * place (#875): the master off (COMFYUI_MCP_AUTO_UPDATE_DISABLE) and the
 * restart-only opt-out (COMFYUI_MCP_AUTORESTART=0).
 *
 * Exported so the phone-pairing disclosure can say whether a rotating pair URL
 * is likely to be invalidated on its own, without re-deriving the rule from the
 * env vars and drifting from what the restarter actually does.
 */
export function canSelfRestart(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isAutoUpdateDisabled(env) && !isRestartDisabled(env);
}

interface PendingRestart {
  reason: string;
  npxVersion?: string;
  /** Set when another process installed the new version: the uptime to wait for. */
  settledAt?: number;
  /** How often the new files could not start yet, and the uptime to look again. */
  notReady?: { times: number; retryAt: number };
}

export class SelfRestarter {
  private deps: SelfRestartDeps;
  private info: InstallInfo;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  /** Baseline entry mtime captured at start — a REBUILD is mtime > this. */
  private bootMtime: number | undefined;
  /** Last mtime seen by the dev watcher + how many polls it has held still. */
  private lastSeenMtime: number | undefined;
  private stablePolls = 0;
  /** npm is replacing the package on disk. */
  private installing = false;
  /** An update check is due, and waits until no agent is working. */
  private installWaits = false;
  /** Armed restart (reason + optional npx target); only one at a time. */
  private pending: PendingRestart | null = null;
  private restarting = false;
  /** The new files are being checked. */
  private checkingReplacement = false;
  /** Versions already announced when restart is disabled — once each. */
  private announced = new Set<string>();
  /** Exact npx launch pins are intentional and must not trigger a replacement. */
  private readonly npxPin: string | undefined;
  /** apply_updates_now: one tick (and its armed restart) may ignore the gate. */
  private forceApply = false;
  stopped = false;
  /** Uptime when the running panel-only check began. Cleared only when it ends, so there is never a second one. */
  private panelCheckSince: number | undefined;

  /** A panel-only check is running and may be changing the panel's files. */
  get panelChecking(): boolean {
    return this.panelCheckSince !== undefined && this.deps.uptimeMs() - this.panelCheckSince < PANEL_CHECK_LIMIT_MS;
  }

  constructor(deps: Partial<SelfRestartDeps> = {}) {
    this.deps = { ...defaultSelfRestartDeps, ...deps };
    this.info = this.deps.detectInstall();
    this.npxPin =
      this.info.mode === "npx"
        ? npxVersionPin(this.deps.env(), this.info.packageDir, this.deps.argv?.() ?? process.argv)
        : undefined;
  }

  /** Wire the periodic checks. No-op when the master switch is off. */
  start(): void {
    const env = this.deps.env();
    if (isAutoUpdateDisabled(env)) {
      logger.info("[self-restart] disabled via COMFYUI_MCP_AUTO_UPDATE_DISABLE/COMFYUI_MCP_AUTOUPDATE");
      this.startPanelCheck();
      return;
    }
    const gen = Number(env.COMFYUI_MCP_RESTART_GEN ?? "0");
    if (gen > 0) {
      logger.info(
        `[self-restart] running v${this.info.currentVersion ?? "?"} after self-restart (gen ${gen}, ${this.info.mode})`,
      );
    }
    if (this.npxPin) {
      logger.info(
        `[self-restart] npx launch is pinned to ${this.npxPin} — automatic version replacement is disabled`,
      );
    }

    if (this.info.isDevLink || this.info.mode === "linked") {
      // DEV: restart-on-rebuild. Never mutates the checkout.
      this.bootMtime = this.deps.entryMtime();
      const t = setInterval(() => this.devTick(), DEV_WATCH_MS);
      t.unref?.();
      this.timers.push(t);
      logger.info("[self-restart] dev install — watching the built entry for rebuilds (restart-on-build)");
    } else if (this.info.mode !== "unknown") {
      const period = Number(env.COMFYUI_MCP_UPDATE_CHECK_MS) || DEFAULT_UPDATE_CHECK_MS;
      // Check once at the first eligible restart, without moving the panel updater
      // earlier or overriding a configured polling interval. An unversioned npx launch
      // can reuse a stale execution cache, and an installed bridge that never runs for a
      // whole period would otherwise never be updated.
      if (!this.npxPin && !env.COMFYUI_MCP_UPDATE_CHECK_MS) {
        const first = setTimeout(() => void this.updateTick({ startup: true }), MIN_UPTIME_MS);
        first.unref?.();
        this.timers.push(first);
      }
      const t = setInterval(() => void this.updateTick(), period);
      t.unref?.();
      this.timers.push(t);
      logger.info(
        `[self-restart] ${this.info.mode} install — checking npm for updates every ${Math.round(period / 60000)}m`,
      );
    } else {
      logger.info("[self-restart] install mode unknown — periodic update checks disabled (manual updates only)");
      return;
    }

    const idleTimer = setInterval(() => this.idleTick(), IDLE_POLL_MS);
    idleTimer.unref?.();
    this.timers.push(idleTimer);
  }

  /**
   * With COMFYUI_MCP_PANEL_AUTO_UPDATE=1, check only the panel. For the desktop app, which
   * updates and restarts this package itself, so it works after stop() too. A later stop() ends it.
   */
  startPanelCheck(): void {
    const env = this.deps.env();
    if (env.COMFYUI_MCP_PANEL_AUTO_UPDATE !== "1") return;
    if (this.info.isDevLink || this.info.mode === "linked" || this.info.mode === "unknown") return;
    const t = setInterval(() => void this.panelOnlyTick(), Number(env.COMFYUI_MCP_UPDATE_CHECK_MS) || DEFAULT_UPDATE_CHECK_MS);
    t.unref?.();
    this.timers.push(t);
    logger.info("[self-restart] the panel is still checked for updates (COMFYUI_MCP_PANEL_AUTO_UPDATE)");
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** DEV: arm a restart once a rebuild lands and the dist has settled. */
  devTick(): void {
    if (this.stopped || this.pending || this.restarting) return;
    const m = this.deps.entryMtime();
    if (m === undefined || this.bootMtime === undefined || m <= this.bootMtime) return;
    if (m !== this.lastSeenMtime) {
      // Fresh write — start (or restart) the settle counter.
      this.lastSeenMtime = m;
      this.stablePolls = 1;
      return;
    }
    this.stablePolls += 1;
    if (this.stablePolls < DEV_SETTLE_POLLS) return;
    this.arm({ reason: "a new dev build landed" });
  }

  /**
   * Re-evaluate after the pair-time toggle flips. An armed restart that was
   * waiting on the tunnel gate can fire; otherwise a fresh check runs so an
   * update found while deferred is not stuck until the next hourly tick.
   */
  requestApplyPolicyRefresh(): void {
    this.tryRestart();
    if (!this.pending && !this.restarting && !this.stopped) {
      void this.updateTick();
    }
  }

  private agentsIdle(): boolean {
    return (this.deps.agentsIdle ?? this.deps.allIdle)();
  }

  /** Fire an armed restart, or run the install that waited for the agents. */
  idleTick(): void {
    this.tryRestart();
    // `startup` leaves the panel out: its check already ran.
    if (this.installWaits && this.agentsIdle()) void this.updateTick({ startup: true });
  }

  /** PUBLISHED: CHECK the registry; APPLY only when the transport gate allows. */
  async updateTick(opts: { forceApply?: boolean; startup?: boolean } = {}): Promise<void> {
    if (this.stopped || this.pending || this.restarting || this.installing) return;
    if (opts.forceApply) this.forceApply = true;
    this.installWaits = false;
    const apply = this.forceApply || this.deps.applyAllowed();
    try {
      if (!opts.startup) await this.checkPanel(apply);
      if (!apply) {
        // CHECK-ONLY. Must not call checkAndSelfUpdate — that mutates on disk.
        const latest = await this.deps.latestVersion();
        const current = this.info.currentVersion;
        if (latest && current && isNewer(latest, current)) {
          this.noteDeferred("orchestrator", current, latest);
        }
        this.forceApply = false;
        return;
      }
      if (this.info.mode === "npx") {
        // npx can't be updated on disk — an unpinned launch respawns pinned to
        // the new version. An exact package spec is an explicit stability
        // boundary; never turn `@0.52.66` into `@0.52.67` from inside the
        // healthy process.
        if (this.npxPin) {
          this.forceApply = false;
          return;
        }
        const latest = await this.deps.latestVersion();
        const current = this.info.currentVersion;
        if (!latest || !current || !isNewer(latest, current)) {
          if (!this.pending) this.forceApply = false;
          return;
        }
        this.arm({ reason: `updating ${current} → ${latest}`, npxVersion: latest });
        return;
      }
      // global/local: self-update.ts replaces the package on disk; "updated"
      // means the NEXT process will run the new code.
      // npm removes the whole package first, so an agent that starts in the meantime
      // finds no files. Wait until none is working. "Update now" waits too, and says so.
      if (!this.agentsIdle()) {
        const installed = this.deps.detectInstall().currentVersion;
        this.installWaits = !this.armIfNewerOnDisk(installed);
        if (this.installWaits && opts.forceApply) {
          const latest = await this.deps.latestVersion();
          if (latest && installed && isNewer(latest, installed)) {
            this.deps.announce(
              `⬆️ An agent is still working. ${PACKAGE_NAME} ${latest} is installed as soon as it has finished.`,
            );
          }
        }
        return;
      }
      // Another look may have got here while this one was checking the panel.
      if (this.stopped || this.pending || this.restarting || this.installing) return;
      this.installing = true;
      const res = await this.deps.checkAndSelfUpdate().finally(() => {
        this.installing = false;
      });
      if (res.reason === "incomplete") logger.warn(`[self-restart] ${res.note}`);
      if (res.action === "updated") {
        this.arm({ reason: `updated ${res.from ?? "?"} → ${res.to ?? "?"}` });
      } else if (!this.armIfNewerOnDisk(res.from) && !this.pending) {
        this.forceApply = false;
      }
    } catch (err) {
      if (!this.pending) this.forceApply = false;
      logger.debug(`[self-restart] update check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Is this installed version newer than the one this process started with? */
  private newerOnDisk(installed: string | undefined): boolean {
    const running = this.info.currentVersion;
    return !!installed && !!running && isNewer(installed, running);
  }

  /**
   * Someone else updated the shared files, such as an MCP server that another program started.
   * The check then calls the files current, but we still run the old ones.
   */
  private armIfNewerOnDisk(installed: string | undefined): boolean {
    if (!this.newerOnDisk(installed)) return false;
    this.arm({
      reason: `updated ${this.info.currentVersion} → ${installed}`,
      settledAt: this.deps.uptimeMs() + FOREIGN_INSTALL_SETTLE_MS,
    });
    return true;
  }

  /** Updates the panel's files and says to restart ComfyUI. It restarts nothing. */
  private async checkPanel(apply: boolean): Promise<void> {
    const panelRes = await this.deps.panelTick?.({ apply });
    if (panelRes?.action === "deferred" && panelRes.from && panelRes.to) {
      this.noteDeferred("panel", panelRes.from, panelRes.to);
    } else if (panelRes?.action === "updated" && panelRes.note) {
      this.deps.announce(`⬆️ ${panelRes.note}`);
      if (panelRes.gitCopy) this.deps.announceGitCopy?.();
    }
  }

  /** The panel half of updateTick, for when this package is updated by someone else. */
  async panelOnlyTick(): Promise<void> {
    if (this.panelCheckSince !== undefined) return;
    this.panelCheckSince = this.deps.uptimeMs();
    try {
      await this.checkPanel(this.deps.applyAllowed());
    } catch (err) {
      logger.debug(`[self-restart] panel check failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.panelCheckSince = undefined;
    }
  }

  private noteDeferred(component: "orchestrator" | "panel", from: string, to: string): void {
    const key = `deferred:${component}:${from}:${to}`;
    if (this.announced.has(key)) return;
    this.announced.add(key);
    const note = deferredAutoUpdateNote({ component, from, to });
    logger.info(`[self-restart] ${note}`);
    this.deps.announce(note);
  }

  /** Record the restart intent. With AUTORESTART off, notify once instead. */
  private arm(next: PendingRestart): void {
    if (isRestartDisabled(this.deps.env())) {
      const key = next.npxVersion ?? next.reason;
      if (!this.announced.has(key)) {
        this.announced.add(key);
        const note = `⬆️ ${PACKAGE_NAME}: ${next.reason} — auto-restart is off (COMFYUI_MCP_AUTORESTART=0); restart the orchestrator to load it.`;
        logger.info(`[self-restart] ${note}`);
        this.deps.announce(note);
      }
      // "Update now" was for this one update. Later checks must respect the gate again.
      this.forceApply = false;
      return;
    }
    logger.info(`[self-restart] ${next.reason} — restarting when every agent is idle`);
    this.pending = next;
    this.tryRestart();
  }

  /** Fire the armed restart once the process is old enough, ALL idle, and the new files can start. */
  tryRestart(): void {
    if (this.checkingReplacement || !this.mayRestart()) return;
    // npx fetches the new version itself; there is nothing on disk to look at.
    if (this.pending!.npxVersion) this.fire();
    else void this.checkThenRestart(this.pending!);
  }

  private mayRestart(): boolean {
    if (!this.pending || this.restarting || this.stopped) return false;
    const { settledAt = 0, notReady } = this.pending;
    if (this.deps.uptimeMs() < Math.max(MIN_UPTIME_MS, settledAt, notReady?.retryAt ?? 0)) return false;
    // #1963 — a restart armed at the desk must still refuse to fire after a
    // phone pairs over a quick-tunnel. Pending stays set; the next policy
    // refresh or disconnect (pairTunnel cleared) lets it through.
    if (!this.forceApply && !this.deps.applyAllowed()) return false;
    if (!this.deps.allIdle()) return false;
    // npm puts the old files back when its install fails. Then there is nothing to load.
    if (this.pending.settledAt !== undefined && !this.newerOnDisk(this.deps.detectInstall().currentVersion)) {
      this.dropPending();
      return false;
    }
    return true;
  }

  private dropPending(): void {
    this.pending = null;
    this.forceApply = false;
  }

  private fire(): void {
    const { reason, npxVersion } = this.pending!;
    this.restarting = true;
    this.pending = null;
    void this.doRestart(reason, npxVersion);
  }

  private async checkThenRestart(armed: PendingRestart): Promise<void> {
    this.checkingReplacement = true;
    let problem: string | undefined;
    try {
      // A rebuilt checkout keeps its version number.
      const isDev = this.info.isDevLink || this.info.mode === "linked";
      problem = await this.deps.replacementProblem(isDev ? undefined : this.info.currentVersion);
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    } finally {
      this.checkingReplacement = false;
    }
    // The check takes a moment, and work may have started in it.
    if (this.pending !== armed) return;
    if (problem === undefined) {
      if (this.mayRestart()) this.fire();
      return;
    }
    const times = (armed.notReady?.times ?? 0) + 1;
    armed.notReady = { times, retryAt: this.deps.uptimeMs() + NOT_READY_RETRY_MS };
    if (times === 1) {
      logger.warn(`[self-restart] ${armed.reason}, but the new files cannot start yet (${problem}). Still running; looking again every ${NOT_READY_RETRY_MS / 1000} s`);
    }
    if (times < NOT_READY_TRIES) return;
    logger.warn(`[self-restart] ${armed.reason}, but the new files still cannot start (${problem}). Trying again at the next update check`);
    const key = `broken:${armed.reason}`;
    if (!this.announced.has(key)) {
      this.announced.add(key);
      this.deps.announce(
        `⚠️ ${PACKAGE_NAME}: ${armed.reason}, but the new version can't start yet. Still running the current one. If this stays, install ${PACKAGE_NAME} again.`,
      );
    }
    this.dropPending();
  }

  private async doRestart(reason: string, npxVersion?: string): Promise<void> {
    logger.info(`[self-restart] restarting now (${reason})`);
    this.deps.announce(
      `⬆️ ${reason} — restarting the agent orchestrator. Back in a few seconds; your session resumes automatically.`,
    );
    // Spawn FIRST so a spawn failure aborts the restart with the old process
    // fully intact. The child's bridge bind-retry outlasts our teardown.
    if (!this.deps.spawnReplacement({ npxVersion })) {
      logger.error("[self-restart] could not spawn the replacement — staying on the current process");
      this.deps.announce("⚠️ Restart failed to launch a replacement — still running the current version.");
      this.restarting = false;
      this.forceApply = false;
      return;
    }
    // The successor is already running. Drop any panel-op.lock we still hold
    // so it is not stuck behind a pid that is about to exit (#1953). Spawn
    // failure must NOT release: we are staying alive and may still own a
    // legitimate in-flight op.
    try {
      this.deps.releasePanelLock();
    } catch (err) {
      logger.debug(
        `[self-restart] release panel lock: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.stop();
    try {
      await this.deps.teardown();
    } catch (err) {
      logger.debug(`[self-restart] teardown: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.deps.exit(0);
  }
}
