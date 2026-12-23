// Updates the panel on a remote ComfyUI when a page there is too old to prove it is
// paired (see UiBridge.useTicket), then reloads that page. The user sees the panel
// reload and connect. Nothing here loosens what the bridge accepts: a page that
// cannot be updated stays in the waiting room, and one message says what to do.
//
// ComfyUI-Manager applies a registry update when ComfyUI restarts, so this restarts
// it too. A stranger with the pod's URL can also set this off, so it acts only on the
// ComfyUI the page came from, only while that one is in use here and idle, and it
// restarts it for a given panel version once, ever.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { getComfyUIBaseUrl, isLoopbackHost } from "../config.js";
import { logger } from "../utils/logger.js";
import { pairingFilePath, podOrigin } from "./bridge-pairing.js";
import { fetchManagerQueueCounts, fetchManagerTaskHistoryEntry, updateCustomNode } from "./node-management.js";
import { isPanelAutoInstallDisabled, PANEL_REGISTRY_ID } from "./panel-installer.js";
import { captureComfyUITargetFence, restartComfyUI, targetFenceMatchesCurrent, type ComfyUITargetFence } from "./process-control.js";
import { isNewer } from "./self-update.js";
import type { WaitingPage } from "./ui-bridge.js";

/** The first panel that sends a proof. */
export const PROOF_PANEL_VERSION = "1.2.2";

const RETRY_AFTER_MS = 30 * 60_000;
const POLL_MS = 5_000;
const ANSWER_LIMIT_MS = 2 * 60_000;
const IDLE_LIMIT_MS = 60 * 60_000;
/** Looks at the queue in a row that must all find it empty. */
const IDLE_LOOKS = 3;
const RESTART_LIMIT_MS = 5 * 60_000;
const MAX_RELOADS_PER_TAB = 2;
const MAX_PAGES = 32;

/** The ComfyUI in use when a job started. */
export interface HealTarget {
  base: string;
  /** Still the one in use, with no switch away and back in between. */
  holds: () => boolean;
  fence?: ComfyUITargetFence;
}

export interface PanelHealDeps {
  target: () => HealTarget;
  disabled: () => boolean;
  /** The panel version the pod's files are at, null when that panel is too old to say,
   *  or undefined when the pod did not answer, which says nothing about its version. */
  installedVersion: (base: string) => Promise<string | null | undefined>;
  /** The newest version the registry would install. */
  availableVersion: () => Promise<string | undefined>;
  /** Queue the update. False when Manager says it did not take. */
  update: (target: HealTarget) => Promise<boolean>;
  /** True when nothing is running, queued, downloading or installing on the pod. */
  idle: (base: string) => Promise<boolean>;
  /** Why the restart was refused, or undefined when it went ahead. */
  restart: (target: HealTarget) => Promise<string | undefined>;
  /** The panel version this ComfyUI was last restarted for, kept across restarts of this process. */
  restartedFor: (base: string) => string | undefined;
  noteRestart: (base: string, version: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  tell: (message: string) => void;
}

async function getJson(url: string): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await comfyuiFetch(url, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const restartsFile = (): string => join(dirname(pairingFilePath()), "panel-heal.json");

function readRestarts(): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(restartsFile(), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

const defaultDeps: PanelHealDeps = {
  target: () => {
    const fence = captureComfyUITargetFence();
    return { base: getComfyUIBaseUrl(), fence, holds: () => targetFenceMatchesCurrent(fence) };
  },
  disabled: () => isPanelAutoInstallDisabled(),
  installedVersion: async (base) => {
    try {
      const res = await comfyuiFetch(`${base}/comfyui_mcp_panel/version`, { signal: AbortSignal.timeout(10_000) });
      if (res.status === 404) return null;
      const v = res.ok ? ((await res.json()) as { version?: unknown }).version : undefined;
      return typeof v === "string" ? v : undefined;
    } catch {
      return undefined;
    }
  },
  availableVersion: async () => {
    try {
      const res = await fetch(`https://api.comfy.org/nodes/${PANEL_REGISTRY_ID}/install`, {
        signal: AbortSignal.timeout(10_000),
      });
      const v = res.ok ? ((await res.json()) as { version?: unknown }).version : undefined;
      return typeof v === "string" ? v : undefined;
    } catch {
      return undefined;
    }
  },
  update: async ({ base }) => {
    const done = await updateCustomNode({ id: PANEL_REGISTRY_ID, onlyOn: base });
    const entry = done.taskUiId
      ? await fetchManagerTaskHistoryEntry(done.taskUiId, done.managerBase)
      : undefined;
    const result = (entry as { result?: unknown } | null | undefined)?.result;
    // Older Managers keep no result. The restart then decides, and there is only one.
    return typeof result !== "string" || result === "success";
  },
  idle: async (base) => {
    const q = await getJson(`${base}/queue`);
    if (!Array.isArray(q?.queue_running) || q.queue_running.length > 0) return false;
    if (!Array.isArray(q.queue_pending) || q.queue_pending.length > 0) return false;
    const manager = await fetchManagerQueueCounts(base);
    return !!manager && (!manager.processing && manager.pending === 0 && manager.inProgress === 0);
  },
  restart: async ({ fence }) => {
    const r = await restartComfyUI({ targetFence: fence });
    return r.stopped || r.started ? undefined : r.message;
  },
  restartedFor: (base) => readRestarts()[base],
  noteRestart: (base, version) => {
    const all = { ...readRestarts(), [base]: version };
    mkdirSync(dirname(restartsFile()), { recursive: true, mode: 0o700 });
    writeFileSync(restartsFile(), JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  tell: (message) => logger.warn(message),
};

const NO_ANSWER = "no answer";

interface Job {
  done: Promise<boolean>;
  /** Set once an update is under way, which takes longer than an old panel waits. */
  working: boolean;
  /** The newest page of each tab. A tab that reconnects replaces its old one. */
  pages: Map<string, WaitingPage>;
}

/** Returns the UiBridge.useTicket `onWaiting` handler. */
export function createPanelHealer(overrides: Partial<PanelHealDeps> = {}): (page: WaitingPage) => Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  const current = (v: string | null | undefined): boolean => !!v && !isNewer(PROOF_PANEL_VERSION, v);
  const running = new Map<string, Job>();
  const failedAt = new Map<string, number>();
  const reloads = new Map<string, number>();

  async function waitFor(check: () => Promise<boolean>, limitMs: number, inARow = 1): Promise<boolean> {
    const deadline = deps.now() + limitMs;
    for (let seen = 0; ; ) {
      seen = (await check()) ? seen + 1 : 0;
      if (seen >= inARow) return true;
      if (deps.now() >= deadline) return false;
      await deps.sleep(POLL_MS);
    }
  }

  /** Resolves to what went wrong, or undefined when the panel's files are current. */
  async function bringUpToDate(target: HealTarget, started: () => void): Promise<string | undefined> {
    const { base } = target;
    // No answer says nothing about the version, so it is not a failure to wait out either.
    let installed: string | null | undefined;
    const answered = await waitFor(async () => (installed = await deps.installedVersion(base)) !== undefined, ANSWER_LIMIT_MS);
    if (!answered) return NO_ANSWER;
    if (current(installed)) return undefined;
    if (deps.disabled()) return "automatic panel updates are turned off (COMFYUI_MCP_PANEL_AUTOINSTALL)";
    const version = await deps.availableVersion();
    if (!version || !current(version)) return `the Comfy Registry does not offer panel ${PROOF_PANEL_VERSION} yet`;
    if (deps.restartedFor(base) === version) return "an earlier update and restart did not change the panel's version";
    const moved = "another ComfyUI was chosen before the update finished";
    if (!target.holds()) return moved;
    started();
    logger.info(`[panel-heal] updating the panel on ${base}`);
    if (!(await deps.update(target))) return "ComfyUI-Manager did not accept the update";
    if (!(await waitFor(() => deps.idle(base), IDLE_LIMIT_MS, IDLE_LOOKS))) return "ComfyUI stayed busy, so it was not restarted";
    if (!target.holds()) return moved;
    // Written first: if this cannot be remembered, there is no restart.
    deps.noteRestart(base, version);
    const refused = await deps.restart(target);
    // A refusal can be an unreadable answer from a pod that did restart, so it counts too.
    if (refused) return `ComfyUI was not restarted: ${refused}`;
    if (!(await waitFor(async () => current(await deps.installedVersion(base)), RESTART_LIMIT_MS))) {
      return "the panel was still the old version after ComfyUI restarted";
    }
    logger.info(`[panel-heal] the panel on ${base} is up to date`);
    return undefined;
  }

  async function run(target: HealTarget, started: () => void): Promise<boolean> {
    let why: string | undefined;
    try {
      why = await bringUpToDate(target, started);
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    if (why === undefined) return true;
    if (why === NO_ANSWER) {
      logger.info(`[panel-heal] ${target.base} did not answer; its panel is checked again when a page next connects`);
      return false;
    }
    if (target.holds()) {
      failedAt.set(target.base, deps.now());
      deps.tell(
        `[panel-heal] The panel on ${target.base} is too old to connect securely and could not be updated ` +
          `automatically: ${why}. Update "${PANEL_REGISTRY_ID}" to ${PROOF_PANEL_VERSION} or newer in ` +
          `ComfyUI-Manager there, then restart ComfyUI.`,
      );
    }
    return false;
  }

  return async (page) => {
    // A panel that can prove itself and did not is not paired; it shows its pairing card.
    if (page.canProve) return;
    const target = deps.target();
    const { base } = target;
    // Only the ComfyUI this page is on, and never the one on this computer.
    if (!page.origin || podOrigin(page.origin) !== podOrigin(base) || isLoopbackHost(new URL(base).hostname)) return;
    const failed = failedAt.get(base);
    if (failed !== undefined && deps.now() - failed < RETRY_AFTER_MS) return;
    let job = running.get(base);
    if (!job) {
      const fresh: Job = { working: false, pages: new Map(), done: Promise.resolve(false) };
      running.set(base, fresh);
      fresh.done = run(target, () => {
        fresh.working = true;
        for (const p of fresh.pages.values()) p.hold();
      }).finally(() => running.delete(base));
      job = fresh;
    }
    for (const [id, p] of job.pages) if (!p.here()) job.pages.delete(id);
    if (job.pages.size >= MAX_PAGES && !job.pages.has(page.tabId)) return;
    job.pages.set(page.tabId, page);
    if (job.working) page.hold();
    if (!(await job.done) || job.pages.get(page.tabId) !== page) return;
    const count = reloads.get(page.tabId) ?? 0;
    if (count >= MAX_RELOADS_PER_TAB) return;
    if (await page.reload()) {
      if (reloads.size > 500) reloads.clear();
      reloads.set(page.tabId, count + 1);
    }
  };
}
