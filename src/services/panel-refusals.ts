// What came of a panel update on this computer, and what the person is told about it.
//
// ComfyUI-Manager's settings can forbid the update. That answer is final: nothing else is tried, and
// the checks that run by themselves don't ask again for the same version. It is kept in a file,
// because the bridge restarts more often than settings change.
// Someone who asks for the update by hand is not held back here. Manager decides again.
//
// An allowed update of a registry copy is only prepared: Manager installs it when ComfyUI starts
// next. Until then the version on disk stays the same, and there is nothing more to ask for.

import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { trFor, type Locale } from "../i18n/index.js";
import { logger } from "../utils/logger.js";
import { pairingFilePath } from "./bridge-pairing.js";
import { readOfferedPanel, type OfferedPanel } from "./panel-offer.js";
import { installSteps } from "./panel-version-step.js";
import { isNewer } from "./self-update.js";

export interface PanelPlace {
  dir: string | undefined;
  /** The ComfyUI that was asked. */
  base: string | undefined;
  /** The running ComfyUI itself named this folder. False when it didn't answer. */
  live: boolean;
}

/**
 * What came of an update: Manager didn't allow it ("refused"), it installs it when ComfyUI starts
 * next ("prepared"), or it did neither, or ComfyUI did start and the update still isn't there
 * ("missed"), or it put an older version in place ("older"). "outdated": it refused, because
 * ComfyUI is too old for it. "gone": the update left no panel behind.
 */
export type PanelOutcome = "refused" | "prepared" | "missed" | "older" | "outdated" | "gone";

export interface PreparedPanel {
  /** Unknown when Manager's note doesn't say it. */
  version?: string;
  /** The version on disk until then. */
  from?: string;
}

export interface AfterStart extends PreparedPanel {
  outcome: "missed" | "older";
}

interface Entry extends PreparedPanel {
  /** Entries without it are refusals. */
  outcome?: PanelOutcome;
  told?: boolean;
  dir?: string;
  base?: string;
  offered?: OfferedPanel;
  /** ComfyUI's version, for "outdated". */
  comfyui?: string;
}

export interface PanelRefusals {
  /** Manager 3.x and the legacy interface of 4.x tell only their log that they turned a flagged
   *  version down. True when they do that with the version offered now. */
  turnsDownFlagged: (base: string | undefined, comfyPath: string | undefined) => Promise<boolean>;
  offered: () => Promise<OfferedPanel | undefined>;
  note: (place: PanelPlace, news?: AfterStart | { outcome: "refused" | "outdated" }) => Promise<void>;
  /** Notes a check that got neither the update nor a reason. True when that was so ten minutes ago,
   *  too. Then the version on offer is held back until the bridge starts again. */
  missedAgain: (place: PanelPlace, offer: OfferedPanel | undefined) => boolean;
  /** What still holds for the panel that is `installed`, so that Manager isn't asked again. */
  held: (place: PanelPlace, installed?: string) => Promise<{ outcome: PanelOutcome; version?: string } | undefined>;
  /** Remembers a prepared update. True when the person has already been told about it. */
  notePrepared: (place: PanelPlace, prepared: PreparedPanel) => boolean;
  toldPrepared: (place: PanelPlace) => void;
  /** What a prepared update came to: it is still not there, unless another is on offer by now, or
   *  it was an older version. Only for a panel that has nothing waiting any more: then ComfyUI has
   *  started since. */
  afterStart: (place: PanelPlace, installed: string | undefined) => Promise<AfterStart | undefined>;
  clear: (place: PanelPlace) => void;
}

const MAX_ENTRIES = 50;
/** Manager needs up to four minutes after a start until it can update anything. */
const MANAGER_LOADS_MS = 10 * 60_000;

/** What ComfyUI was started with, and its version. */
async function readSystem(base: string | undefined): Promise<{ argv?: unknown; comfyui_version?: unknown } | undefined> {
  if (!base) return undefined;
  try {
    const res = await comfyuiFetch(`${base}/system_stats`, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as { system?: { argv?: unknown; comfyui_version?: unknown } }).system : undefined;
  } catch {
    return undefined;
  }
}

/** Other computers can reach a ComfyUI started like this. */
function listensToOthers(argv: unknown): boolean {
  if (!Array.isArray(argv)) return false;
  const at = argv.findIndex((a) => typeof a === "string" && /^--listen(=|$)/.test(a));
  if (at < 0) return false;
  const next = argv[at] === "--listen" ? argv[at + 1] : String(argv[at]).slice("--listen=".length);
  if (typeof next !== "string" || next.startsWith("--")) return true;
  return next.split(",").some((a) => !/^(localhost|127(\.\d+){3}|::1)$/i.test(a.trim()));
}

/** Someone allowed flagged versions in Manager's settings. */
function flaggedAllowed(comfyPath: string | undefined): boolean {
  if (!comfyPath) return false;
  return [["__manager"], ["default", "ComfyUI-Manager"]].some((folder) => {
    try {
      return /^\s*allow_flagged_nodepack_install\s*=\s*true\s*$/im.test(readFileSync(join(comfyPath, "user", ...folder, "config.ini"), "utf8"));
    } catch {
      return false;
    }
  });
}

function realDir(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

export function createPanelRefusals(
  over: Partial<{ file: () => string; offered: () => Promise<OfferedPanel | undefined>; system: typeof readSystem; now: () => number }> = {},
): PanelRefusals {
  const file = over.file ?? (() => join(dirname(pairingFilePath()), "panel-refused.json"));
  const offered = over.offered ?? readOfferedPanel;
  const system = over.system ?? readSystem;
  const comfyuiVersion = async (base: string | undefined): Promise<string | undefined> => {
    const version = (await system(base))?.comfyui_version;
    return typeof version === "string" ? version : undefined;
  };
  const now = over.now ?? Date.now;
  const misses = new Map<string, { since: number; final: boolean; version?: string }>();
  const missKey = (place: PanelPlace): string => realDir(place.dir) ?? place.base ?? "";
  /** Holds what could not be written, too. */
  let memory: Entry[] = [];

  const read = (): Entry[] => {
    try {
      const parsed = JSON.parse(readFileSync(file(), "utf8")) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((e): e is Entry => !!e && typeof e === "object");
    } catch {
      /* none yet, or unreadable */
    }
    return memory;
  };
  const write = (entries: Entry[]): void => {
    memory = entries.slice(-MAX_ENTRIES);
    try {
      mkdirSync(dirname(file()), { recursive: true, mode: 0o700 });
      const next = `${file()}.${process.pid}`;
      writeFileSync(next, JSON.stringify(memory, null, 2) + "\n", { mode: 0o600 });
      renameSync(next, file());
    } catch (err) {
      logger.warn(`[panel] could not save ComfyUI Manager's answer: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  /** Without an answer from ComfyUI the folder may be the wrong one, so its address counts too. */
  const matches = (e: Entry, place: PanelPlace): boolean => {
    const dir = realDir(place.dir);
    return (!!dir && e.dir === dir) || (!place.live && !!place.base && e.base === place.base);
  };

  const find = (place: PanelPlace): Entry | undefined => read().filter((e) => matches(e, place)).pop();
  const put = (place: PanelPlace, entry: Entry): void =>
    write([...read().filter((e) => !matches(e, place)), { ...entry, dir: realDir(place.dir), base: place.base }]);

  return {
    turnsDownFlagged: async (base, comfyPath) =>
      !flaggedAllowed(comfyPath) && listensToOthers((await system(base))?.argv) && !!(await offered())?.flagged,
    offered,
    note: async (place, news = { outcome: "refused" }) =>
      put(place, {
        ...news,
        offered: await offered(),
        ...(news.outcome === "outdated" ? { comfyui: await comfyuiVersion(place.base) } : {}),
      }),
    missedAgain: (place, offer) => {
      const last = misses.get(missKey(place));
      const since = last && last.version === offer?.version ? last.since : now();
      const final = now() - since >= MANAGER_LOADS_MS;
      misses.set(missKey(place), { since, final, version: offer?.version });
      return final;
    },
    held: async (place, installed) => {
      const entry = find(place);
      const miss = misses.get(missKey(place));
      if (miss?.final) {
        const offer = await offered();
        if (!offer || offer.version === miss.version) return { outcome: "missed", version: miss.version };
      }
      if (!entry || entry.outcome === "prepared") return undefined;
      const offer = await offered();
      if (entry.outcome === "outdated") {
        const running = await comfyuiVersion(place.base);
        if (running && running !== entry.comfyui) return undefined;
      }
      if (entry.outcome === "older") {
        const { version } = entry;
        if (!version || (installed && installed !== version) || (offer && isNewer(offer.version, version))) return undefined;
        return { outcome: "older", version };
      }
      // Only something known to be different is worth asking Manager about once more.
      if (offer && entry.offered && (offer.version !== entry.offered.version || (entry.offered.flagged && !offer.flagged))) return undefined;
      return { outcome: entry.outcome ?? "refused", version: entry.version };
    },
    notePrepared: (place, { version, from }) => {
      const entry = find(place);
      if (entry?.outcome === "prepared" && entry.version === version && entry.from === from) return entry.told === true;
      put(place, { outcome: "prepared", version, from });
      return false;
    },
    toldPrepared: (place) => {
      const entry = find(place);
      if (entry?.outcome === "prepared") put(place, { ...entry, told: true });
    },
    afterStart: async (place, installed) => {
      const entry = find(place);
      if (entry?.outcome !== "prepared" || !installed) return undefined;
      const { version, from } = entry;
      if (from && isNewer(from, installed) && (!version || version === installed)) return { outcome: "older", version: installed, from };
      if (from !== installed || version === installed) return undefined;
      const offer = await offered();
      return offer && version && offer.version !== version ? undefined : { outcome: "missed", version, from };
    },
    clear: (place) => {
      misses.delete(missKey(place));
      const all = read();
      const left = all.filter((e) => !matches(e, place));
      if (left.length !== all.length) write(left);
    },
  };
}

export interface PanelCopies {
  own: string;
  /** The one to rename, if `sure`. */
  other: string;
  /** False when it isn't certain which one to keep, or whether one is a link to the other. */
  sure: boolean;
}

export interface PanelNews {
  outcome: PanelOutcome;
  dir?: string;
  gitCopy: boolean;
  version?: string;
  /** Two folders in custom_nodes with a copy of the panel. Manager 3.x can't update it then. */
  copies?: PanelCopies;
  /** With "gone": the folder of a panel that is switched off. */
  switchedOff?: string;
  /** False once it is out of date, because ComfyUI has started since. */
  holds?: () => boolean;
  /** The person knows already, from an earlier run of the bridge. */
  told?: boolean;
  onTold?: () => void;
}

export function panelNewsText(l: Locale, { outcome, dir, gitCopy, version, copies, switchedOff }: PanelNews): string {
  if (outcome === "prepared") {
    return trFor(l, "say.panel_update.prepared", "A panel update is ready. Restart ComfyUI to finish it, then reload this page.");
  }
  if (outcome === "outdated") {
    return trFor(
      l,
      "say.panel_update.outdated",
      "A newer panel is available, but ComfyUI Manager can't install it, because this ComfyUI is too old. First update ComfyUI and restart it.",
    );
  }
  const folder = dir ?? "custom_nodes/comfyui-agent-panel";
  if (outcome === "gone") {
    return switchedOff
      ? trFor(
          l,
          "say.panel_update.gone_off",
          "The panel is no longer in \"{folder}\", but there is a copy that is switched off. To use that copy, stop ComfyUI, rename \"{off}\" to \"{folder}\" and start ComfyUI again.",
          { folder, off: switchedOff },
        )
      : trFor(
          l,
          "say.panel_update.gone",
          "ComfyUI Manager was asked to update the panel, and now the folder \"{folder}\" is gone. To get the panel back, you need Git. Stop ComfyUI, run `git clone https://github.com/artokun/comfyui-mcp-panel` in custom_nodes and start ComfyUI again.",
          { folder },
        );
  }
  const pull = (): string =>
    // An update by Manager 3.x can leave changed files behind, also for someone who changed nothing.
    trFor(
      l,
      "say.panel_refused.git",
      "Stop ComfyUI. In the folder \"{folder}\", run `git pull`. If git says that files would be overwritten, add .disabled to the folder's name and run `git clone https://github.com/artokun/comfyui-mcp-panel` in custom_nodes instead. Then start ComfyUI.",
      { folder },
    );
  if (outcome === "missed") {
    const what = trFor(l, "say.panel_update.missed", "A newer panel is available, but ComfyUI Manager didn't install it.");
    const names = copies && { own: copies.own, other: copies.other };
    // The panel shows the same two texts.
    const first = !names
      ? undefined
      : copies.sure
        ? trFor(
            l,
            "say.panel_update.copies",
            "Two copies of this panel are installed. Keep custom_nodes/{own}. Close ComfyUI, rename custom_nodes/{other} to {other}.disabled, then start ComfyUI again.",
            names,
          )
        : trFor(
            l,
            "say.panel_update.copies_unsure",
            "This panel is in custom_nodes twice: {own} and {other}. Close ComfyUI. If one of the two is a link to the other, rename only the link; otherwise rename the one you don't need. Add .disabled to the end of its name, then start ComfyUI again.",
            names,
          );
    return `${what} ${first ?? (gitCopy ? pull() : installSteps(l, version))}`;
  }
  if (outcome === "older") {
    const what = trFor(l, "say.panel_update.older", "ComfyUI Manager installed an older version of the panel: {version}.", { version: version ?? "?" });
    return `${what} ${cloneSteps(l, folder)}`;
  }
  const what = trFor(
    l,
    "say.panel_refused.nothing_changed",
    "ComfyUI Manager didn't allow the panel update, so nothing was changed.",
  );
  return `${what} ${gitCopy ? pull() : cloneSteps(l, folder)}`;
}

function cloneSteps(l: Locale, folder: string): string {
  return trFor(
    l,
    "say.panel_refused.registry",
    "To update it yourself, you need Git. Stop ComfyUI and move the folder \"{folder}\" out of custom_nodes to another place. Then run `git clone https://github.com/artokun/comfyui-mcp-panel` in custom_nodes and start ComfyUI again.",
    { folder },
  );
}

/** Tells the person once per run of the bridge, as soon as a page of that ComfyUI is there. A
 *  prepared update is told only once at all. */
export function createPanelNotice(deps: {
  tabs: () => string[];
  shows: (tab: string, base: string) => boolean;
  locale: (tab: string) => Locale;
  say: (tab: string, text: string) => boolean;
}): { tell: (news: PanelNews, base: string) => void; hello: (tab: string) => void } {
  const waiting = new Map<string, PanelNews>();
  const told = new Set<string>();
  const key = (base: string, n: PanelNews): string => [base, n.outcome, n.version ?? "", n.dir ?? "", ...(n.copies ? [n.copies.own, n.copies.other] : [])].join(" ");
  const hello = (tab: string): void => {
    for (const [base, news] of waiting) {
      if (news.holds?.() === false) {
        waiting.delete(base);
        continue;
      }
      const sign = news.outcome === "prepared" ? "⬆️" : "⚠️";
      if (!deps.shows(tab, base) || !deps.say(tab, `${sign} ${panelNewsText(deps.locale(tab), news)}`)) continue;
      waiting.delete(base);
      told.add(key(base, news));
      news.onTold?.();
    }
  };
  return {
    hello,
    tell: (news, base) => {
      if (news.told || told.has(key(base, news))) return;
      waiting.set(base, news);
      for (const tab of deps.tabs()) hello(tab);
    },
  };
}
