// Updates the panel on a remote ComfyUI when a page there is too old to prove it is
// paired (see UiBridge.useTicket), then reloads that page. The user sees the panel
// reload and connect. Nothing here loosens what the bridge accepts: a page that
// cannot be updated stays in the waiting room, and one message there says what to do.
//
// ComfyUI-Manager applies a registry update when ComfyUI restarts, so this restarts
// it too. A stranger with the pod's URL can also set this off, so it acts only on the
// ComfyUI the page came from, only while that one is in use here and idle, and it
// restarts it for a given panel version MAX_RESTARTS times at most, ever.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { getComfyUIBaseUrl, isLoopbackHost } from "../config.js";
import { trFor } from "../i18n/index.js";
import { logger } from "../utils/logger.js";
import { pairingFilePath, podOrigin, PROOF_PANEL_VERSION } from "./bridge-pairing.js";
import { gitCopyNote } from "./git-copy-note.js";
import { detectManagerApi, fetchManagerQueueCounts, fetchManagerTaskHistoryEntry, isManagerSecurityRefusal, isOutdatedComfyUIRefusal, isPanelFork, isSecurityRefusalResult, PackNotResolvedError, updateCustomNode } from "./node-management.js";
import { isPanelAutoInstallDisabled, PANEL_REGISTRY_ID } from "./panel-installer.js";
import { captureComfyUITargetFence, restartComfyUI, targetFenceMatchesCurrent, type ComfyUITargetFence } from "./process-control.js";
import { chooseVersionStep, newestPanel, noteNewestPanel } from "./panel-version-step.js";
import { isNewer } from "./self-update.js";
import type { WaitingPage } from "./ui-bridge.js";

const RETRY_AFTER_MS = 30 * 60_000;
/** Manager downloads the new version while ComfyUI starts. If that fails, ComfyUI comes back with
 *  the old one, and only another update and restart can help. */
const MAX_RESTARTS = 3;
const POLL_MS = 5_000;
const ANSWER_LIMIT_MS = 2 * 60_000;
const IDLE_LIMIT_MS = 60 * 60_000;
/** Looks at the queue in a row that must all find it empty. */
const IDLE_LOOKS = 3;
const RESTART_LIMIT_MS = 5 * 60_000;
/** Manager turns updates down until its catalogue is in, minutes after ComfyUI starts. */
const UPDATE_LIMIT_MS = 15 * 60_000;
const UPDATE_RETRY_MS = 20_000;
/** "An error occurred while updating" says nothing. A Manager that is still loading answers
 *  a git checkout with it, and so does one that never updates it, before 4.4 for any reason. */
const NO_REASON_LIMIT_MS = 5 * 60_000;
/** A download that failed may work a moment later. */
const DOWNLOAD_LIMIT_MS = 5 * 60_000;
/** How often the result of an update is looked for again. */
const RESULT_LOOKS = 3;
const MAX_RELOADS_PER_TAB = 2;
const MAX_PAGES = 32;

/**
 * Why Manager turned an update down. "loading" passes by itself, and "unclear" or a
 * "download" that failed may. The others stay: a "checkout" that is on a branch of its own or has
 * no remote, a "manual" copy that Manager did not install, its security level, or a ComfyUI that
 * is "outdated" for this Manager.
 */
export type Refusal = "loading" | "unclear" | "checkout" | "manual" | "blocked" | "outdated" | "download" | "other";

export type UpdateAnswer = { ok: boolean; why?: Refusal; said?: string; gitCheckout?: boolean };

/** Reads the result of Manager's update or install task. The texts are those of 4.0 to 4.7. */
export function readUpdateResult(result: string | undefined, gitCheckout = false): UpdateAnswer {
  // Before 4.0 Manager keeps no result, so `said` stays empty.
  if (result === undefined || result === "success") return { ok: true, said: result, gitCheckout };
  const why: Refusal =
    // Up to date with its own branch. The caller looks whether that branch is new enough.
    result === "skip" ? (gitCheckout ? "checkout" : "other")
    : /^(Not updatable branch|Failed to switch to default branch|Failed to get remote)/.test(result) ? "checkout"
    : /^(Cannot update '|Not a git repository|Path not found)/.test(result) ? "manual"
    : isSecurityRefusalResult(result) ? "blocked"
    : /^(Failed to fetch|not available node|Failed to extract|Empty archive|Installation failed)/.test(result) ? "download"
    : /^(Update not available|Cannot resolve install target)/.test(result) ? "loading"
    : /^An error occurred while updating/.test(result) ? (gitCheckout ? "unclear" : "loading")
    : "other";
  return { ok: false, why, said: result, gitCheckout };
}

/** Manager may have pulled: it said so, or it failed at a point that doesn't rule it out. */
function mayHavePulled({ ok, why, said, gitCheckout }: UpdateAnswer): boolean {
  return gitCheckout === true && said !== "skip" && (ok || why === "unclear" || why === "other");
}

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
  /** Queue the update, to exactly `version` when given. */
  update: (target: HealTarget, version?: string) => Promise<UpdateAnswer>;
  /** True when the panel there is someone's modified copy. */
  forked: (base: string) => Promise<boolean>;
  /** True when nothing is running, queued, downloading or installing on the pod. */
  idle: (base: string) => Promise<boolean>;
  /** Why the restart was refused, or undefined when it went ahead. It asks `ready` right
   *  before it sends the reboot, and sends nothing when that says no. */
  restart: (target: HealTarget, ready: () => Promise<boolean>) => Promise<string | undefined>;
  /** How often this ComfyUI was restarted for this panel version, kept across restarts of this process. */
  restartsFor: (base: string, version: string) => number;
  noteRestarts: (base: string, version: string, count: number) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  tell: (message: string) => void;
  /** Manager updated a git copy of the panel there. The user is told once the new panel connects:
   *  the old page is about to reload. */
  gitCopyUpdated: (base: string) => void;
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

/** Up to 1.2.6 an entry was the version alone, for its one restart. */
type Restarts = Record<string, string | { version: string; count: number }>;

function readRestarts(): Restarts {
  try {
    const parsed = JSON.parse(readFileSync(restartsFile(), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Restarts) : {};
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
    let done;
    try {
      done = await updateCustomNode({ id: PANEL_REGISTRY_ID, onlyOn: base, version });
    } catch (err) {
      const outdated = isOutdatedComfyUIRefusal(err);
      if (!outdated && !isManagerSecurityRefusal(err)) throw err;
      return { ok: false, why: outdated ? "outdated" : "blocked", said: err instanceof Error ? err.message : String(err) };
    }
    const read = async () =>
      done.taskUiId ? await fetchManagerTaskHistoryEntry(done.taskUiId, done.managerBase) : undefined;
    let entry = await read();
    // Manager keeps a result since 4.0. Without it, nobody knows whether the update was allowed,
    // so it doesn't count as done. A git copy shows by its files what happened.
    // unknown-ok: a Manager that can't be identified has not proven that it keeps none.
    if (!entry?.result && !done.gitCheckout && (await detectManagerApi(base).catch(() => "v2")) === "v2") {
      for (let i = 0; i < RESULT_LOOKS && !entry?.result; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        entry = await read();
      }
      if (!entry?.result) return { ok: false, why: "other", said: "its result could not be read" };
    }
    return readUpdateResult(entry?.result, done.gitCheckout);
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
  restartsFor: (base, version) => {
    const last = readRestarts()[base];
    if (typeof last === "string") return last === version ? 1 : 0;
    return last?.version === version ? last.count : 0;
  },
  noteRestarts: (base, version, count) => {
    const all: Restarts = { ...readRestarts(), [base]: { version, count } };
    mkdirSync(dirname(restartsFile()), { recursive: true, mode: 0o700 });
    writeFileSync(restartsFile(), JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  tell: (message) => logger.warn(message),
  gitCopyUpdated: () => {},
};

const NO_ANSWER = "no answer";

/** The same steps as in the chat, for the log. */
const installSteps = () =>
  `In ComfyUI-Manager there, search for "${PANEL_REGISTRY_ID}". ${chooseVersionStep()} and restart ComfyUI.`;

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

/** What the page is told: what is wrong with this copy of the panel, and what to do. */
function refusalLine(locale: Parameters<typeof trFor>[0], why: Refusal | "forked" | undefined): string {
  const version = PROOF_PANEL_VERSION;
  // Manager's plain Install takes the version the registry calls the latest. That can be an old
  // one, so the version is always chosen by hand. ComfyUI's versions differ in which entry they
  // call "Latest".
  const install = trFor(
    locale,
    "say.panel_heal.install",
    "In ComfyUI-Manager, search for \"{pack}\". Click the version number on its card, choose {version} or newer (go by the number), scroll down in that list and press the Install button there. Then restart ComfyUI.",
    { pack: PANEL_REGISTRY_ID, version: newestPanel() },
  );
  const move = trFor(
    locale,
    "say.panel_heal.move",
    "Read these steps to the end before you start, because this chat is not available while the panel is moved away. Move the panel's folder out of custom_nodes to another place. Renaming it inside custom_nodes is not enough. Restart ComfyUI. {install} If the new version can't be installed, move the folder back and restart ComfyUI: that restores the old state.",
    { install },
  );
  switch (why) {
    case "forked":
      return trFor(
        locale,
        "say.panel_heal.forked",
        "⚠️ This panel is too old to connect securely. It is a modified copy, so it was left alone. Bring your copy up to panel version {version} or newer and restart ComfyUI. Or, to use the original panel: {move} Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
        { version, move },
      );
    case "checkout":
      return trFor(
        locale,
        "say.panel_heal.checkout",
        "⚠️ This panel is too old to connect securely, and ComfyUI Manager can't update it, because its folder is a git checkout with its own branch or its own changes. If you use git, leave the folder where it is, switch it to the main branch, pull and restart ComfyUI. If git says you have local changes, run `git stash` first. If you don't use git: {move} Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
        { move },
      );
    case "manual":
      return trFor(
        locale,
        "say.panel_heal.manual",
        "⚠️ This panel is too old to connect securely, and ComfyUI Manager can't update it, because it didn't install this copy or the copy is damaged. {move} Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
        { move },
      );
    case "blocked":
      return trFor(
        locale,
        "say.panel_heal.blocked",
        "⚠️ This panel is too old to connect securely, and the security level of ComfyUI Manager doesn't allow updating it from here. Whoever runs this ComfyUI needs to update \"{pack}\" to version {version} or newer and restart ComfyUI. Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
        { pack: PANEL_REGISTRY_ID, version },
      );
    case "outdated":
      return trFor(
        locale,
        "say.panel_heal.outdated",
        "⚠️ This panel is too old to connect securely. ComfyUI Manager didn't allow the panel update, so nothing was changed. Whoever runs this ComfyUI needs to update ComfyUI first, then \"{pack}\" to version {version} or newer, and restart ComfyUI. Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
        { pack: PANEL_REGISTRY_ID, version },
      );
    case "download":
      return trFor(
        locale,
        "say.panel_heal.download",
        "⚠️ This panel is too old to connect securely, and ComfyUI Manager couldn't download the new version. Check that the computer ComfyUI runs on can reach the internet. {install} Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
        { install },
      );
    default:
      return trFor(
        locale,
        "say.panel_heal.failed",
        "⚠️ This panel is too old to connect securely, and it could not be updated automatically. {install} Then reload this page with Ctrl+Shift+R (Cmd+Shift+R on a Mac).",
        { install },
      );
  }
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
  const toldReload = new Set<string>();
  // unknown-ok: without Manager's list there is nothing to call a modified copy, so the page
  // gets the general texts.
  const isFork = (base: string): Promise<boolean> => deps.forked(base).catch(() => false);
  /** Where the last failure was on a modified copy of the panel. */
  const forks = new Set<string>();
  /** Why Manager turned the last update down. */
  const refusals = new Map<string, Refusal>();
  /** Where Manager doesn't allow the update, and why. It isn't asked again there until this
   *  process restarts; a panel that someone updates by hand is still noticed. */
  const blocked = new Map<string, Refusal>();
  /** Git copies that Manager may have pulled, until the user has been told about it. */
  const pulled = new Set<string>();

  /** One line per tab in the panel's own chat. The reason stays in the log. */
  function tellPage(page: WaitingPage, base: string): void {
    if (told.has(page.tabId)) return;
    const locale = page.locale ?? "en";
    const refusal = refusalLine(locale, forks.has(base) ? "forked" : refusals.get(base));
    const line = pulled.has(base) ? `${refusal}\n\n${gitCopyNote(locale)}` : refusal;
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

  /** The old page refuses to reload while a workflow has unsaved changes. */
  function tellReload(page: WaitingPage): void {
    if (toldReload.has(page.tabId)) return;
    const line = trFor(
      page.locale ?? "en",
      "say.panel_heal.reload",
      "The panel is updated. Reload this page; save your workflow first if you changed it.",
    );
    if (!page.say(line)) return;
    if (toldReload.size > 500) toldReload.clear();
    toldReload.add(page.tabId);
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
    const before = blocked.get(base);
    if (before) {
      refusals.set(base, before);
      return "ComfyUI-Manager did not allow the update before, so it was not asked again";
    }
    const version = await deps.availableVersion();
    if (version) noteNewestPanel(version);
    if (!version || !current(version)) return `the Comfy Registry does not offer panel ${PROOF_PANEL_VERSION} yet`;
    const restarts = deps.restartsFor(base, version);
    if (restarts >= MAX_RESTARTS) return "earlier updates and restarts did not change the panel's version";
    const moved = "another ComfyUI was chosen before the update finished";
    if (!target.holds()) return moved;
    started();
    logger.info(`[panel-heal] updating the panel on ${base}`);
    const giveUpAt = deps.now() + UPDATE_LIMIT_MS;
    const noReasonUntil = deps.now() + NO_REASON_LIMIT_MS;
    let downloadUntil: number | undefined;
    let answer: UpdateAnswer;
    for (;;) {
      try {
        answer = await deps.update(target, version);
      } catch (err) {
        if (!(err instanceof PackNotResolvedError)) {
          refusals.delete(base); // that was the answer to an earlier try
          throw err;
        }
        // Manager knows a git checkout for the panel only once its catalogue is in. One it does
        // not list after that, such as a copy without a remote, is not its own: an install
        // would leave two active panels.
        answer = { ok: false, why: err.notYet ? "loading" : "manual", said: err.message };
      }
      if (mayHavePulled(answer)) pulled.add(base);
      // On a detached copy, Manager first switches to the main branch. If that one is already new,
      // there is nothing left to pull and it says "skip", but the files did change.
      if (answer.gitCheckout && answer.said === "skip" && current(await deps.installedVersion(base))) {
        pulled.add(base); // commits of one's own on that detached copy are only in the reflog now
        answer = { ok: true, gitCheckout: true };
      } else if (answer.ok && answer.gitCheckout) {
        // A pull changes the files at once. If they are still old, a restart is no help:
        // the branch is old too, or, when Manager keeps no result, it may have done nothing.
        const now = await deps.installedVersion(base);
        if (now && !current(now)) {
          answer = { ok: false, why: answer.said ? "checkout" : "unclear", said: `the git checkout is still at ${now}` };
        }
      }
      if (answer.ok) break;
      const { why = "other", said } = answer;
      const refused = `ComfyUI-Manager did not accept the update${said ? `: ${said}` : ""}`;
      logger.info(`[panel-heal] ${base}: ${refused} (${why})`);
      refusals.set(base, why === "unclear" ? "checkout" : why);
      if (why === "blocked" || why === "outdated") blocked.set(base, why);
      // Only these can pass by themselves. Everything else is final, a refusal above all: no
      // other way to update may follow it. Waiting changes nothing for a modified copy either.
      if (!(why === "loading" || why === "unclear" || why === "download") || (await isFork(base))) return refused;
      if (why === "download") downloadUntil ??= deps.now() + DOWNLOAD_LIMIT_MS;
      const until = why === "unclear" ? noReasonUntil : why === "download" ? downloadUntil! : giveUpAt;
      if (deps.now() >= until) return refused;
      slow();
      await deps.sleep(UPDATE_RETRY_MS);
      if (!target.holds()) return moved;
    }
    refusals.delete(base);
    // Without Manager's own word that it went through, one restart has to be enough.
    if (restarts > 0 && answer.said !== "success") {
      deps.noteRestarts(base, version, MAX_RESTARTS);
      return "an earlier update and restart did not change the panel's version";
    }
    const busyUntil = deps.now() + IDLE_LIMIT_MS;
    let refused: string | undefined;
    for (;;) {
      const left = busyUntil - deps.now();
      if (left <= 0 || !(await waitFor(() => deps.idle(base), left, IDLE_LOOKS))) {
        return "ComfyUI stayed busy, so it was not restarted";
      }
      if (!target.holds()) return moved;
      // Written first: if this cannot be remembered, there is no restart.
      deps.noteRestarts(base, version, restarts + 1);
      // Preparing the restart takes a moment, and a job may be queued in it.
      let jobCame = false;
      refused = await deps.restart(target, async () => !(jobCame = !(await deps.idle(base))));
      if (!jobCame) break;
      deps.noteRestarts(base, version, restarts);
    }
    if (refused) {
      // It can be an unreadable answer from a pod that did restart, so nothing is sent again.
      deps.noteRestarts(base, version, MAX_RESTARTS);
      return `ComfyUI was not restarted: ${refused}`;
    }
    if (!(await waitFor(async () => current(await deps.installedVersion(base)), RESTART_LIMIT_MS))) {
      return "the panel was still the old version after ComfyUI restarted";
    }
    logger.info(`[panel-heal] the panel on ${base} is up to date`);
    return undefined;
  }

  async function run(target: HealTarget, started: () => void, slow: () => void): Promise<Outcome> {
    let why: string | undefined;
    forks.delete(target.base);
    refusals.delete(target.base);
    try {
      why = await bringUpToDate(target, started, slow);
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    if (why === undefined) {
      if (pulled.delete(target.base)) deps.gitCopyUpdated(target.base);
      return "current";
    }
    if (why === NO_ANSWER) {
      logger.info(`[panel-heal] ${target.base} did not answer; its panel is checked again when a page next connects`);
      return "unknown";
    }
    if (!target.holds()) return "unknown";
    failedAt.set(target.base, deps.now());
    const forked = await isFork(target.base);
    if (forked) forks.add(target.base);
    const refusal = refusals.get(target.base);
    const steps =
      forked || refusal === "checkout" || refusal === "manual"
        ? `Move the panel's folder out of custom_nodes to another place, restart ComfyUI, then: ${installSteps()} ` +
          `Moving the folder back restores the old state if the new version can't be installed.`
        : refusal === "blocked"
          ? `ComfyUI Manager's security level there doesn't allow it, so whoever runs that ComfyUI needs to update ` +
            `"${PANEL_REGISTRY_ID}" to version ${PROOF_PANEL_VERSION} or newer.`
          : refusal === "outdated"
            ? `That ComfyUI is too old for its ComfyUI Manager, so whoever runs it needs to update ComfyUI first, then ` +
              `"${PANEL_REGISTRY_ID}" to version ${PROOF_PANEL_VERSION} or newer.`
            : installSteps();
    deps.tell(
      forked
        ? `[panel-heal] The panel on ${target.base} is too old to connect securely. It is a modified copy, ` +
            `so it was left alone. Bring that copy up to panel ${PROOF_PANEL_VERSION} or newer and restart ` +
            `ComfyUI. Or, to use the original panel: ${steps}`
        : `[panel-heal] The panel on ${target.base} is too old to connect securely and could not be updated ` +
            `automatically: ${why}. ${steps}`,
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
    } else if (page.here()) {
      tellReload(page);
    }
  };
}
