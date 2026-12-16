// Reclaim the panel bridge port — but only when the holder is ours (#2030).
//
// `tryReclaimBridgePort` used to treat any pid on 9180 as an orphaned
// comfyui-mcp session and offer to `taskkill /T /F` it. Logitech G HUB's
// `lghub_agent` sits on that port on most gaming/creator desktops; killing it
// takes down the user's mouse software and the updater respawns it, after which
// the straggler sweep killed whatever held the port next.
//
// Evidence first. The holder is ours when it answers the panel handshake, or
// when the orchestrator lock file names the very process that is listening.
// Neither → no prompt, no kill, no sweep. The classification lives in
// listener-ownership.ts so a definite `ours` / `not-ours` can only be minted
// from evidence.
//
// The lock-file route is not a loosening of that rule; it is the half the probe
// cannot see. A `connect` to a remote https ComfyUI token-gates its bridge, and
// a token-gated bridge answers the tokenless probe with 401. Read as "does not
// speak the protocol", that made every such orchestrator foreign to the next
// `connect`, which exited blaming Logitech for a copy of itself.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";
import {
  classifyBridgeHolder,
  type BridgeHolderBasis,
  type BridgeHolderClassification,
  type ListenerOwnership,
} from "./listener-ownership.js";
import { processStartTimeMs, readProcessIdentity } from "./live-interpreter.js";
import { probePanelOrchestratorOutcome, type PanelProbeOutcome } from "./panel-launcher.js";
import { DEFAULT_PANEL_BRIDGE_PORT, LEGACY_PANEL_BRIDGE_PORT } from "./bridge-ports.js";
import { detectInstallMode } from "./self-update.js";
import { logger } from "../utils/logger.js";
import type { UiBridge } from "./ui-bridge.js";
import { comfyuiFetch } from "../comfyui/fetch.js";

const PORT_PROBE_TIMEOUT_MS = 5000;

export interface OrchestratorLock {
  pid?: unknown;
  /** The author's own process creation time (epoch ms). Windows only; null elsewhere. */
  pidStartedAt?: unknown;
  /** ISO time the lock was written — after the bind, by the process it names. */
  startedAt?: unknown;
  port?: unknown;
  version?: unknown;
  comfyuiUrl?: unknown;
}

/** Slack for coarse process-start stamps (macOS `ps lstart` is whole seconds). */
const LOCK_AUTHOR_TOLERANCE_MS = 2000;

/**
 * Did the live process `pid` write this lock file?
 *
 * A pid in a file outlives the process that earned it: the orchestrator can die
 * without removing its lock and the number can be handed to anything — which is
 * exactly the process this module must never kill. So a matching pid is not
 * enough; the process has to be OLD ENOUGH to be the author.
 *
 *   `verified`     — its creation time equals the one the lock recorded, or
 *                    (where the lock recorded none) it started before the lock
 *                    was written. A recycled pid started afterwards.
 *   `contradicted` — it started after the lock was written, its creation time
 *                    differs from the recorded one, or the lock is for another
 *                    port. Provably not the author.
 *   `unknown`      — the lock has no stamps, or the process start time could
 *                    not be read. Proves nothing; never promoted to `verified`.
 */
export function lockAuthorship(
  lock: OrchestratorLock,
  port: number,
  processStartedAtMs: () => number | undefined,
): "verified" | "contradicted" | "unknown" {
  if (typeof lock.port === "number" && lock.port !== port) return "contradicted";
  const recorded =
    typeof lock.pidStartedAt === "number" && lock.pidStartedAt > 0 ? lock.pidStartedAt : null;
  const writtenAt = typeof lock.startedAt === "string" ? Date.parse(lock.startedAt) : NaN;
  if (recorded == null && !Number.isFinite(writtenAt)) return "unknown";
  const actual = processStartedAtMs();
  if (actual == null || !Number.isFinite(actual)) return "unknown";
  if (recorded != null) {
    return Math.abs(actual - recorded) <= LOCK_AUTHOR_TOLERANCE_MS ? "verified" : "contradicted";
  }
  return actual <= writtenAt + LOCK_AUTHOR_TOLERANCE_MS ? "verified" : "contradicted";
}

export function orchLockPath(port: number): string {
  return join(tmpdir(), `comfyui-mcp-panel-orch-${port}.json`);
}

export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function pidListeningOnPort(port: number): number | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("netstat", ["-ano", "-p", "tcp"], {
        encoding: "utf8",
        timeout: PORT_PROBE_TIMEOUT_MS,
      });
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
        if (m && Number(m[1]) === port) return Number(m[2]);
      }
      return null;
    }
    const out = execFileSync("lsof", ["-ti", `tcp:${port}`, "-s", "tcp:LISTEN"], {
      encoding: "utf8",
      timeout: PORT_PROBE_TIMEOUT_MS,
    });
    const pid = Number(out.trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function processNameOf(pid: number): string {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        timeout: PORT_PROBE_TIMEOUT_MS,
      });
      return /^"([^"]+)"/m.exec(out)?.[1] ?? "unknown";
    }
    return (
      execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
        encoding: "utf8",
        timeout: PORT_PROBE_TIMEOUT_MS,
      }).trim() || "unknown"
    );
  } catch {
    return "unknown";
  }
}

export function readOrchestratorLock(lockPath: string): OrchestratorLock | null {
  try {
    const raw = JSON.parse(readFileSync(lockPath, "utf8")) as unknown;
    return raw && typeof raw === "object" ? (raw as OrchestratorLock) : null;
  } catch {
    return null;
  }
}

export function killProcessTreeCrossPlatform(pid: number, mode: "term" | "kill"): void {
  if (process.platform === "win32") {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  const sig = mode === "term" ? "SIGTERM" : "SIGKILL";
  try {
    execFileSync("pkill", [`-${sig.replace("SIG", "")}`, "-P", String(pid)], { stdio: "ignore" });
  } catch {
    // no children / pkill absent — the direct signal below still applies
  }
  process.kill(pid, sig);
}

/** Copy-paste "free this port" commands — LAST RESORT, and ONLY when the holder is ours. */
export function portKillHint(port: number): string {
  const ps = `Get-NetTCPConnection -LocalPort ${port} -State Listen | % { taskkill /PID $_.OwningProcess /T /F }`;
  const sh = `lsof -ti tcp:${port} -s tcp:listen | xargs -r kill -9`;
  return process.platform === "win32"
    ? `To free the port manually:\n  PowerShell:  ${ps}\n  bash/zsh:    ${sh}`
    : `To free the port manually:\n  bash/zsh:    ${sh}\n  PowerShell:  ${ps}`;
}

/** The exact command that stops ONE process — never "whatever is on the port". */
export function stopPidCommand(pid: number): string {
  return process.platform === "win32" ? `taskkill /PID ${pid} /T /F` : `kill ${pid}`;
}

function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.+-]/).map((x) => Number.parseInt(x, 10));
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (Number.isFinite(x[i]) ? x[i] : 0) - (Number.isFinite(y[i]) ? y[i] : 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** "an older comfyui-mcp v0.52.210 (this is v0.52.212)" — from the versions actually known. */
export function describeOurHolder(
  holderVersion: string | null | undefined,
  currentVersion: string | null | undefined,
): string {
  const held = holderVersion && holderVersion !== "unknown" ? holderVersion : null;
  const mine = currentVersion && currentVersion !== "unknown" ? currentVersion : null;
  if (!held) return "another comfyui-mcp session";
  if (!mine || held === mine) return `another comfyui-mcp v${held} session`;
  const order = compareVersions(held, mine);
  const age = order < 0 ? "an older" : order > 0 ? "a newer" : "another";
  return `${age} comfyui-mcp v${held} (this is v${mine})`;
}

/**
 * What to tell the user when the holder is NOT comfyui-mcp. Names the process,
 * says we will not kill it, and points at the override / new default.
 */
export function foreignBridgeHolderAdvice(port: number, processName: string): string {
  const name = processName || "unknown";
  const elsewhere =
    port === DEFAULT_PANEL_BRIDGE_PORT
      ? `Leave that program running and set COMFYUI_MCP_BRIDGE_PORT to an unused port.`
      : `Leave that program running and set COMFYUI_MCP_BRIDGE_PORT to an unused port, or use the ` +
        `new default ${DEFAULT_PANEL_BRIDGE_PORT}.`;
  return (
    `[panel-orchestrator] port ${port} is held by "${name}" (pid listening, but it does not ` +
    `speak the comfyui-mcp panel protocol) — that is not comfyui-mcp, so this process will not ` +
    `stop it. Logitech G HUB (lghub_agent) is a known occupant of ${LEGACY_PANEL_BRIDGE_PORT}. ` +
    elsewhere
  );
}

export function startupDeadlineHolderAdvice(opts: {
  port: number;
  pid: number;
  ownership?: ListenerOwnership;
  processName?: string;
}): string {
  const { port, pid, ownership, processName } = opts;
  if (ownership === "not-ours") {
    const named = processName && processName !== "unknown" ? ` ("${processName}")` : "";
    return (
      ` Port ${port} is held by pid ${pid}${named}, which is not comfyui-mcp. Leave it running ` +
      `and set COMFYUI_MCP_BRIDGE_PORT, or use the default ${DEFAULT_PANEL_BRIDGE_PORT}.`
    );
  }
  if (ownership === "ours") {
    return ` Port ${port} is held by pid ${pid}; if that is an older comfyui-mcp, stop it and start this one again.`;
  }
  // Unconfirmed: name the situation, never instruct a kill. Logitech G HUB is
  // the known occupant of 9180; offering taskkill here is the bug this exists
  // to close.
  return (
    ` Port ${port} is held by pid ${pid}. It could not be confirmed as comfyui-mcp ` +
    `(Logitech G HUB's lghub_agent is a known occupant of ${LEGACY_PANEL_BRIDGE_PORT}). ` +
    `Leave it running and set COMFYUI_MCP_BRIDGE_PORT — the default bridge is now ` +
    `${DEFAULT_PANEL_BRIDGE_PORT}.`
  );
}

/** What `bindFailureAdvice` needs to know about the holder. Only the first two are required. */
export interface BindFailureHolder {
  ownership: ListenerOwnership;
  processName: string;
  /** The pid to name. For `ours` this is a process proven to be comfyui-mcp. */
  pid?: number | null;
  /** The holder's version, from a lock file that names it. */
  holderVersion?: string | null;
  holderStartedAt?: string | null;
  currentVersion?: string | null;
  basis?: BridgeHolderBasis;
  /** Pids a takeover already stopped. Non-empty means the holder named here is gone. */
  killed?: number[];
}

/**
 * Bind-failure text — the last thing a `connect` that could not take the port
 * says before it exits.
 *
 * A kill command only when the holder is a definite `ours`, and then for that
 * ONE pid (never a "whatever is on the port" one-liner when the pid is known).
 * Foreign and unconfirmed name the situation and point at the override; they
 * never offer to kill the process. The Logitech hint belongs to `not-ours`
 * alone: it is a guess about a stranger, and it is wrong the moment anything
 * points at comfyui-mcp.
 */
export function bindFailureAdvice(port: number, holder: BindFailureHolder): string {
  const named =
    holder.processName && holder.processName !== "unknown" ? ` ("${holder.processName}")` : "";
  if (holder.ownership === "ours") {
    if (holder.killed?.length) {
      // The takeover ran and the bind still lost. Whoever holds the port NOW is
      // not the process that was identified, so no kill command is offered.
      return (
        `[panel-orchestrator] stopped pid${holder.killed.length > 1 ? "s" : ""} ` +
        `${holder.killed.join(", ")}, but port ${port} still could not be bound — it has not been ` +
        `released yet, or another process took it. Run this command again, or start on another ` +
        `port with COMFYUI_MCP_BRIDGE_PORT.`
      );
    }
    if (holder.pid) {
      const started = holder.holderStartedAt ? `, started ${holder.holderStartedAt}` : "";
      const gated =
        holder.basis === "lock-file"
          ? ` Its bridge is token-gated, so it was identified by its lock file.`
          : "";
      return (
        `[panel-orchestrator] port ${port} is held by ` +
        `${describeOurHolder(holder.holderVersion, holder.currentVersion)} — pid ${holder.pid}` +
        `${started}. That orchestrator is still running (an earlier \`connect\`, or one the ` +
        `ComfyUI panel started), and this run did not stop it.${gated} Stop it, then run this ` +
        `command again:\n` +
        `  ${stopPidCommand(holder.pid)}\n` +
        `To keep it running instead, start this one on another port with COMFYUI_MCP_BRIDGE_PORT.`
      );
    }
    return (
      `[panel-orchestrator] could not bind the panel bridge port — another comfyui-mcp owns it. ` +
      `Free that port and restart the orchestrator. Override the port with COMFYUI_MCP_BRIDGE_PORT.\n` +
      portKillHint(port)
    );
  }
  if (holder.ownership === "not-ours") {
    return foreignBridgeHolderAdvice(port, holder.processName);
  }
  const ifYours =
    `If it is an earlier \`comfyui-mcp connect\` of yours, stop it in its own terminal (Ctrl+C) ` +
    `and run this again; otherwise leave it running and set COMFYUI_MCP_BRIDGE_PORT to an unused port.`;
  if (holder.basis === "lock-author-listener-unknown") {
    const who = holder.holderVersion ? `comfyui-mcp v${holder.holderVersion}` : "comfyui-mcp";
    return (
      `[panel-orchestrator] could not bind port ${port}. A ${who} orchestrator` +
      `${holder.pid ? ` (pid ${holder.pid})` : ""} recorded itself as the owner of this port and is ` +
      `still running, but the process actually listening could not be identified on this machine, ` +
      `so this run will not stop anything. ${ifYours}`
    );
  }
  if (holder.basis === "unauthorized-probe") {
    return (
      `[panel-orchestrator] could not bind port ${port}` +
      `${holder.pid ? ` — it is held by pid ${holder.pid}${named}` : ""}. The holder refused the ` +
      `panel handshake with 401, which is how a token-gated comfyui-mcp bridge answers (a ` +
      `\`connect\` to a remote https ComfyUI, or a LAN bridge), but no lock file confirms that ` +
      `process is comfyui-mcp, so this run will not stop it. ${ifYours}`
    );
  }
  return (
    `[panel-orchestrator] could not bind the panel bridge port — another process appears to own ` +
    `it, but it could not be confirmed as comfyui-mcp. Leave whatever is listening alone and set ` +
    `COMFYUI_MCP_BRIDGE_PORT (default ${DEFAULT_PANEL_BRIDGE_PORT}).`
  );
}

export async function probeComfyUi(url: string, timeoutMs = 3000): Promise<boolean> {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const target = new URL("system_stats", url.endsWith("/") ? url : `${url}/`);
    const res = await comfyuiFetch(target, {
      signal: ctl.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

function promptYesNo(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

export interface BridgeHolderAssessment extends BridgeHolderClassification {
  /** The pid to act on / name: the lock author when there is one, else the listener. */
  pid: number | null;
  portPid: number | null;
  /**
   * The lock file's pid, when that process is alive and NOT provably somebody
   * else (a pid that started after the lock was written is dropped here — it
   * is a recycled number, and nothing may be done to it on the lock's say-so).
   */
  lockPid: number | null;
  processName: string;
  lock: OrchestratorLock | null;
  speaksPanelProtocol: boolean;
  probeOutcome: PanelProbeOutcome;
  /** The version the lock records, when the lock describes `pid`. */
  holderVersion: string | null;
  holderStartedAt: string | null;
}

export interface AssessBridgeHolderDeps {
  /** `true`/`false` is accepted for a probe that only knows whether the handshake worked. */
  probe: (port: number) => Promise<boolean | PanelProbeOutcome>;
  pidListeningOnPort: (port: number) => number | null;
  processNameOf: (pid: number) => string;
  readLock: (path: string) => OrchestratorLock | null;
  pidExists: (pid: number) => boolean;
  /** Process creation time as epoch ms, or undefined when it cannot be read. */
  processStartedAtMs: (pid: number) => number | undefined;
}

const defaultAssessDeps: AssessBridgeHolderDeps = {
  probe: (port) => probePanelOrchestratorOutcome(port),
  pidListeningOnPort,
  processNameOf,
  readLock: readOrchestratorLock,
  pidExists,
  processStartedAtMs: (pid) =>
    processStartTimeMs(readProcessIdentity(pid, { venvHints: false })?.startedAt),
};

async function probeOutcomeOf(
  probe: AssessBridgeHolderDeps["probe"],
  port: number,
): Promise<PanelProbeOutcome> {
  const raw = await probe(port);
  if (raw === true) return "panel-protocol";
  if (raw === false) return "no-protocol";
  return raw;
}

/**
 * Classify whoever is listening on `port`. Always probes the panel protocol.
 * The lock file counts only as far as it can be tied to a live process that
 * wrote it — and makes the LISTENER ours only when that process is the one
 * observed listening. A lock that merely exists is never a license to kill.
 */
export async function assessBridgeHolder(
  port: number,
  lockPath: string,
  deps: Partial<AssessBridgeHolderDeps> = {},
): Promise<BridgeHolderAssessment> {
  const d = { ...defaultAssessDeps, ...deps };
  const lock = d.readLock(lockPath);
  const lockPidRaw =
    typeof lock?.pid === "number" && Number.isInteger(lock.pid) && lock.pid > 0 ? lock.pid : null;
  const liveLockPid = lockPidRaw && d.pidExists(lockPidRaw) ? lockPidRaw : null;
  const authorship =
    lock && liveLockPid
      ? lockAuthorship(lock, port, () => d.processStartedAtMs(liveLockPid))
      : "unknown";
  const lockPid = authorship === "contradicted" ? null : liveLockPid;
  const portPid = d.pidListeningOnPort(port);
  const pid = lockPid ?? portPid;
  const processName = portPid ? d.processNameOf(portPid) : pid ? d.processNameOf(pid) : "unknown";
  const probeOutcome = await probeOutcomeOf(d.probe, port);
  const speaksPanelProtocol = probeOutcome === "panel-protocol";
  const lockAuthorRunning = lockPid != null && authorship === "verified";
  // Evidence is the kill gate. A failed pid lookup (netstat/lsof timeout, no
  // lsof) must not throw away a failed probe: bind already lost, so something
  // holds the port, and a silent/foreign TCP is not-ours even when we cannot
  // name the pid. Restoring an `if (!pid) unclassified` early return reopens
  // the G HUB taskkill one-liner (#2030).
  const classified = classifyBridgeHolder({
    speaksPanelProtocol,
    lockAuthorRunning,
    listenerIsLockAuthor: portPid == null ? undefined : lockPid != null && lockPid === portPid,
    probeRefusedUnauthorized: probeOutcome === "unauthorized",
  });
  // The lock's version/start describe `pid` only when the lock names it.
  const lockDescribesPid = lockPid != null && lockPid === pid;
  return {
    ...classified,
    pid,
    portPid,
    lockPid,
    processName,
    lock,
    speaksPanelProtocol,
    probeOutcome,
    holderVersion: lockDescribesPid && typeof lock?.version === "string" ? lock.version : null,
    holderStartedAt:
      lockDescribesPid && typeof lock?.startedAt === "string" ? lock.startedAt : null,
  };
}

export interface ReclaimDeps extends AssessBridgeHolderDeps {
  isTty: () => boolean;
  promptYesNo: (question: string) => Promise<boolean>;
  killProcessTree: (pid: number, mode: "term" | "kill") => void;
  probeComfyUi: (url: string) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: { warn: (m: string) => void; info: (m: string) => void };
  currentVersion: () => string;
}

export interface ReclaimResult extends BindFailureHolder {
  bound: boolean;
  ownership: ListenerOwnership;
  processName: string;
  prompted: boolean;
  killed: number[];
}

const defaultReclaimDeps: Omit<ReclaimDeps, keyof AssessBridgeHolderDeps> & AssessBridgeHolderDeps = {
  ...defaultAssessDeps,
  isTty: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  promptYesNo,
  killProcessTree: killProcessTreeCrossPlatform,
  probeComfyUi,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  log: logger,
  currentVersion: () => detectInstallMode().currentVersion ?? "unknown",
};

/**
 * If the bridge port is held by a previous comfyui-mcp, offer (on a TTY) to
 * stop it and retry the bind. Off a TTY nothing is stopped: the result carries
 * the holder's pid and version so the caller's exit message can name them and
 * the exact command. If the holder is not ours: log that and return without
 * prompting or killing. If it cannot be confirmed either way: return without
 * prompting or killing, and without claiming it is foreign.
 */
export async function tryReclaimBridgePort(
  bridge: Pick<UiBridge, "start" | "whenReady">,
  port: number,
  lockPath: string,
  deps: Partial<ReclaimDeps> = {},
): Promise<ReclaimResult> {
  const d = { ...defaultReclaimDeps, ...deps };
  const assessment = await assessBridgeHolder(port, lockPath, d);
  const myVersion = d.currentVersion();
  const empty: ReclaimResult = {
    bound: false,
    ownership: assessment.ownership,
    processName: assessment.processName,
    prompted: false,
    killed: [],
    pid: assessment.pid,
    holderVersion: assessment.holderVersion,
    holderStartedAt: assessment.holderStartedAt,
    currentVersion: myVersion,
    basis: assessment.basis,
  };
  if (assessment.ownership === "not-ours") {
    d.log.warn(foreignBridgeHolderAdvice(port, assessment.processName));
    return empty;
  }
  // Unconfirmed: nothing to offer. The caller's bind-failure message says what
  // was and was not established.
  if (!assessment.reclaimable) return empty;

  if (!assessment.pid) return empty;

  if (!d.isTty()) return empty;

  const pid = assessment.pid;
  const lock = assessment.lock;
  const myUrl = process.env.COMFYUI_URL || "http://127.0.0.1:8188";
  let holderNote: string;
  let detailNote = "";
  if (assessment.lockPid) {
    const startedAt = typeof lock?.startedAt === "string" ? lock.startedAt : null;
    holderNote = describeOurHolder(
      typeof lock?.version === "string" ? lock.version : "unknown",
      myVersion,
    );
    const heldUrl = typeof lock?.comfyuiUrl === "string" ? lock.comfyuiUrl : null;
    if (startedAt) detailNote += `, started ${startedAt}`;
    if (heldUrl) {
      const alive = await d.probeComfyUi(heldUrl);
      detailNote += `, driving ${heldUrl}${alive ? "" : " (NOT RESPONDING — likely a terminated pod / stale session)"}`;
    }
  } else {
    holderNote = `another comfyui-mcp session ("${assessment.processName}")`;
  }
  d.log.warn(
    `[panel-orchestrator] port ${port} is already held by ${holderNote} — pid ${pid}${detailNote}.`,
  );
  const ok = await d.promptYesNo(
    `Stop it (and its whole process tree) and take over port ${port} for ${myUrl}? [y/N] `,
  );
  if (!ok) {
    d.log.info(`[panel-orchestrator] leaving pid ${pid} alone.`);
    return { ...empty, prompted: true };
  }

  const targets = [
    ...new Set([assessment.lockPid, assessment.portPid].filter((p): p is number => p != null)),
  ];
  d.log.info(
    `[panel-orchestrator] stopping pid${targets.length > 1 ? "s" : ""} ${targets.join(", ")} (and their process trees) to reclaim port ${port}…`,
  );
  const killed: number[] = [];
  for (const t of targets) {
    try {
      d.killProcessTree(t, "term");
      killed.push(t);
    } catch (err) {
      d.log.warn(
        `[panel-orchestrator] couldn't stop pid ${t}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const deadline = d.now() + 5000;
  while (d.now() < deadline && targets.some((t) => d.pidExists(t))) {
    await d.sleep(200);
  }
  for (const t of targets) {
    if (!d.pidExists(t)) continue;
    try {
      d.killProcessTree(t, "kill");
    } catch {
      // already gone
    }
  }
  // Straggler sweep: only a process we can still prove is ours. A foreign
  // respawn (G HUB's updater) must not be killed just because it grabbed the
  // port we freed.
  const straggler = d.pidListeningOnPort(port);
  if (straggler && !targets.includes(straggler)) {
    const stragglerOutcome = await probeOutcomeOf(d.probe, port);
    if (stragglerOutcome === "panel-protocol") {
      d.log.warn(`[panel-orchestrator] a new pid ${straggler} grabbed port ${port} — stopping it too.`);
      try {
        d.killProcessTree(straggler, "kill");
        killed.push(straggler);
      } catch {
        // best-effort
      }
    } else if (stragglerOutcome === "unauthorized") {
      // Could be the old session's own respawn behind its token gate; could be
      // anything. Not proven ours, so not stopped — and not called foreign.
      d.log.warn(
        `[panel-orchestrator] a new pid ${straggler} took port ${port} and refused the panel ` +
          `handshake with 401. It could not be confirmed as comfyui-mcp, so it was left running.`,
      );
    } else {
      d.log.warn(
        foreignBridgeHolderAdvice(port, d.processNameOf(straggler)),
      );
    }
  }
  await d.sleep(300);
  bridge.start();
  const bound = await bridge.whenReady();
  return {
    ...empty,
    bound,
    prompted: true,
    killed,
  };
}
