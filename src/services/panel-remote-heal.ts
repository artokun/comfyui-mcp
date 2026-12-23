// Updates the panel on a remote ComfyUI when a page there is too old to prove it is
// paired (see UiBridge.useTicket), then reloads that page. The user sees the panel
// reload and connect. Nothing here loosens what the bridge accepts: a page that
// cannot be updated stays in the waiting room, and one message there says what to do.
//
// ComfyUI-Manager applies a registry update when ComfyUI restarts, so this restarts
// it too. A stranger with the pod's URL can also set this off, so it acts only on the
// ComfyUI the page came from, only while that one is in use here and idle, and it
// restarts it for a given panel version once, ever.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { getComfyUIBaseUrl, isLoopbackHost } from "../config.js";
import { trFor } from "../i18n/index.js";
import { logger } from "../utils/logger.js";
import { pairingFilePath, podOrigin } from "./bridge-pairing.js";
import { fetchManagerQueueCounts, fetchManagerTaskHistoryEntry, isPanelFork, PackNotResolvedError, updateCustomNode } from "./node-management.js";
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
/** Manager turns updates down until its catalogue is in, minutes after ComfyUI starts. */
const UPDATE_LIMIT_MS = 15 * 60_000;
const UPDATE_RETRY_MS = 20_000;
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
  /** Queue the update, to exactly `version` when given. False when Manager says it did not take. */
  update: (target: HealTarget, version?: string) => Promise<boolean>;
  /** True when the panel there is someone's modified copy. */
  forked: (base: string) => Promise<boolean>;
  /** True when nothing is running, queued, downloading or installing on the pod. */
  idle: (base: string) => Promise<boolean>;
  /** Why the restart was refused, or undefined when it went ahead. It asks `ready` right
   *  before it sends the reboot, and sends nothing when that says no. */
  restart: (target: HealTarget, ready: () => Promise<boolean>) => Promise<string | undefined>;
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
  update: async ({ base }, version) => {
    const done = await updateCustomNode({ id: PANEL_REGISTRY_ID, onlyOn: base, version });
    const entry = done.taskUiId
      ? await fetchManagerTaskHistoryEntry(done.taskUiId, done.managerBase)
      : undefined;
    const result = (entry as { result?: unknown } | null | undefined)?.result;
    // Older Managers keep no result. The restart then decides, and there is only one.
    return typeof result !== "string" || result === "success";
  },
  forked: isPanelFork,
  idle: async (base) => {
    const manager = await fetchManagerQueueCounts(base);
    if (!manager || manager.processing || manager.pending > 0 || manager.inProgress > 0) return false;
    // Last, so that the answer is as fresh as it can be when the reboot is sent on it.
    const q = await getJson(`${base}/queue`);
    return (
      Array.isArray(q?.queue_running) && q.queue_running.length === 0 &&
      Array.isArray(q.queue_pending) && q.queue_pending.length === 0
    );
  },
  restart: async ({ fence }, ready) => {
    const r = await restartComfyUI({ targetFence: fence, stillWanted: ready });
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

/** "unknown" when nothing was learned: no answer, or another ComfyUI is in use now. */
type Outcome = "current" | "failed" | "unknown";

interface Job {
  done: Promise<Outcome>;
  /** Set once an update is under way, which takes longer than an old panel waits. */
  working: boolean;
  /** Set once Manager turned the update down for now, which it does until it is ready. */
  slow: boolean;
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
  const told = new Set<string>();
  const toldSlow = new Set<string>();
  // unknown-ok: without Manager's list there is nothing to call a modified copy, so the page
  // gets the general texts.
  const isFork = (base: string): Promise<boolean> => deps.forked(base).catch(() => false);
  /** Where the last failure was on a modified copy of the panel. */
  const forks = new Set<string>();

  /** One line per tab in the panel's own chat. The reason stays in the log. */
  function tellPage(page: WaitingPage, base: string): void {
    if (told.has(page.tabId)) return;
    const vars = { pack: PANEL_REGISTRY_ID, version: PROOF_PANEL_VERSION };
    const locale = page.locale ?? "en";
    const line = forks.has(base)
      ? trFor(
          locale,
          "say.panel_heal.forked",
          "⚠️ This panel is too old to connect securely. It is a modified copy, so it was left alone. Bring your copy up to panel version {version} or newer and restart ComfyUI. Or, to use the original panel, remove your copy from the custom_nodes folder first, so that there are never two, then install \"{pack}\" in ComfyUI-Manager and restart ComfyUI. Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
          vars,
        )
      : trFor(
          locale,
          "say.panel_heal.failed",
          "⚠️ This panel is too old to connect securely, and it could not be updated automatically. In ComfyUI-Manager, reinstall \"{pack}\" in version {version} or newer and restart ComfyUI. Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
          vars,
        );
    if (!page.say(line)) return;
    if (told.size > 500) told.clear();
    told.add(page.tabId);
  }

  /** Until then the page only shows that it is connecting, for minutes. */
  function tellSlow(page: WaitingPage): void {
    if (toldSlow.has(page.tabId)) return;
    const line = trFor(
      page.locale ?? "en",
      "say.panel_heal.waiting",
      "Updating the Agent panel. Waiting for ComfyUI Manager, this can take about 3 minutes.",
    );
    if (!page.say(line)) return;
    if (toldSlow.size > 500) toldSlow.clear();
    toldSlow.add(page.tabId);
  }

  async function waitFor(check: () => Promise<boolean>, limitMs: number, inARow = 1, everyMs = POLL_MS): Promise<boolean> {
    const deadline = deps.now() + limitMs;
    for (let seen = 0; ; ) {
      seen = (await check()) ? seen + 1 : 0;
      if (seen >= inARow) return true;
      if (deps.now() >= deadline) return false;
      await deps.sleep(everyMs);
    }
  }

  /** Resolves to what went wrong, or undefined when the panel's files are current. */
  async function bringUpToDate(target: HealTarget, started: () => void, slow: () => void): Promise<string | undefined> {
    const { base } = target;
    // No answer says nothing about the version, so it is not a failure to wait out either.
    let installed: string | null | undefined;
    const answered = await waitFor(async () => (installed = await deps.installedVersion(base)) !== undefined, ANSWER_LIMIT_MS);
    if (!answered) return NO_ANSWER;
    if (current(installed)) return undefined;
    if (new URL(base).protocol !== "https:") return "a ComfyUI at an http address is not restarted without asking";
    if (deps.disabled()) return "automatic panel updates are turned off (COMFYUI_MCP_PANEL_AUTOINSTALL)";
    const version = await deps.availableVersion();
    if (!version || !current(version)) return `the Comfy Registry does not offer panel ${PROOF_PANEL_VERSION} yet`;
    if (deps.restartedFor(base) === version) return "an earlier update and restart did not change the panel's version";
    const moved = "another ComfyUI was chosen before the update finished";
    if (!target.holds()) return moved;
    started();
    logger.info(`[panel-heal] updating the panel on ${base}`);
    // By turns: the exact version needs no catalogue, but an older Manager on an open
    // address may refuse to install one and still allow a plain update.
    let exact = false;
    let unresolved = "";
    const attempt = async (): Promise<boolean> => {
      unresolved = "";
      let done = false;
      try {
        done = await deps.update(target, (exact = !exact) ? version : undefined);
      } catch (err) {
        // Manager knows a git checkout for the panel only once its catalogue is in.
        if (!(err instanceof PackNotResolvedError && err.notYet)) throw err;
        unresolved = `: ${err.message}`;
      }
      // A modified copy is left alone, so nothing there is being updated.
      if (!done && !(await isFork(base))) slow();
      return done;
    };
    if (!(await waitFor(attempt, UPDATE_LIMIT_MS, 1, UPDATE_RETRY_MS))) {
      return `ComfyUI-Manager did not accept the update${unresolved}`;
    }
    const before = deps.restartedFor(base) ?? "";
    const busyUntil = deps.now() + IDLE_LIMIT_MS;
    let refused: string | undefined;
    for (;;) {
      const left = busyUntil - deps.now();
      if (left <= 0 || !(await waitFor(() => deps.idle(base), left, IDLE_LOOKS))) {
        return "ComfyUI stayed busy, so it was not restarted";
      }
      if (!target.holds()) return moved;
      // Written first: if this cannot be remembered, there is no restart.
      deps.noteRestart(base, version);
      // Preparing the restart takes a moment, and a job may be queued in it.
      let jobCame = false;
      refused = await deps.restart(target, async () => !(jobCame = !(await deps.idle(base))));
      if (!jobCame) break;
      deps.noteRestart(base, before);
    }
    // A refusal can be an unreadable answer from a pod that did restart, so it counts too.
    if (refused) return `ComfyUI was not restarted: ${refused}`;
    if (!(await waitFor(async () => current(await deps.installedVersion(base)), RESTART_LIMIT_MS))) {
      return "the panel was still the old version after ComfyUI restarted";
    }
    logger.info(`[panel-heal] the panel on ${base} is up to date`);
    return undefined;
  }

  async function run(target: HealTarget, started: () => void, slow: () => void): Promise<Outcome> {
    let why: string | undefined;
    forks.delete(target.base);
    try {
      why = await bringUpToDate(target, started, slow);
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    if (why === undefined) return "current";
    if (why === NO_ANSWER) {
      logger.info(`[panel-heal] ${target.base} did not answer; its panel is checked again when a page next connects`);
      return "unknown";
    }
    if (!target.holds()) return "unknown";
    failedAt.set(target.base, deps.now());
    const forked = await isFork(target.base);
    if (forked) forks.add(target.base);
    deps.tell(
      forked
        ? `[panel-heal] The panel on ${target.base} is too old to connect securely. It is a modified copy, ` +
            `so it was left alone. Bring that copy up to panel ${PROOF_PANEL_VERSION} or newer, or remove it ` +
            `from custom_nodes before installing "${PANEL_REGISTRY_ID}" in ComfyUI-Manager. Then restart ComfyUI.`
        : `[panel-heal] The panel on ${target.base} is too old to connect securely and could not be updated ` +
            `automatically: ${why}. Update "${PANEL_REGISTRY_ID}" to ${PROOF_PANEL_VERSION} or newer in ` +
            `ComfyUI-Manager there, then restart ComfyUI.`,
    );
    return "failed";
  }

  return async (page) => {
    // A panel that can prove itself and did not is not paired; it shows its pairing card.
    if (page.canProve) return;
    const target = deps.target();
    const { base } = target;
    // Only the ComfyUI this page is on, and never the one on this computer.
    if (!page.origin || podOrigin(page.origin) !== podOrigin(base) || isLoopbackHost(new URL(base).hostname)) return;
    const failed = failedAt.get(base);
    if (failed !== undefined && deps.now() - failed < RETRY_AFTER_MS) return tellPage(page, base);
    let job = running.get(base);
    if (!job) {
      const fresh: Job = { working: false, slow: false, pages: new Map(), done: Promise.resolve("unknown") };
      running.set(base, fresh);
      fresh.done = run(target, () => {
        fresh.working = true;
        for (const p of fresh.pages.values()) p.hold();
      }, () => {
        fresh.slow = true;
        for (const p of fresh.pages.values()) if (p.here()) tellSlow(p);
      }).finally(() => running.delete(base));
      job = fresh;
    }
    for (const [id, p] of job.pages) if (!p.here()) job.pages.delete(id);
    if (job.pages.size >= MAX_PAGES && !job.pages.has(page.tabId)) return;
    job.pages.set(page.tabId, page);
    if (job.working) page.hold();
    if (job.slow) tellSlow(page);
    const outcome = await job.done;
    if (outcome === "unknown" || job.pages.get(page.tabId) !== page) return;
    if (outcome === "failed") return tellPage(page, base);
    const count = reloads.get(page.tabId) ?? 0;
    if (count >= MAX_RELOADS_PER_TAB) {
      // The version is read from one file, which can be new while the panel's code is not:
      // an update that broke off while unpacking, or an old copy in the browser's cache.
      if (!told.has(page.tabId)) {
        deps.tell(`[panel-heal] The panel on ${base} reports a current version, but its page is still an old one after ${count} reloads.`);
      }
      return tellPage(page, base);
    }
    if (await page.reload()) {
      if (reloads.size > 500) reloads.clear();
      reloads.set(page.tabId, count + 1);
    }
  };
}
