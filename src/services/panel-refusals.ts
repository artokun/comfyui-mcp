// ComfyUI-Manager's settings can forbid updating the panel on this computer. That answer is
// final: nothing else is tried, and the checks that run by themselves don't ask again for the
// same version. It is kept in a file, because the bridge restarts more often than settings change.
// Someone who asks for the update by hand is not held back here. Manager decides again.

import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { trFor, type Locale } from "../i18n/index.js";
import { logger } from "../utils/logger.js";
import { pairingFilePath } from "./bridge-pairing.js";

/** What the Comfy Registry gives Manager for a plain update. */
export interface OfferedPanel {
  version: string;
  flagged: boolean;
}

export interface PanelPlace {
  dir: string | undefined;
  /** The ComfyUI that was asked. */
  base: string | undefined;
  /** The running ComfyUI itself named this folder. False when it didn't answer. */
  live: boolean;
}

interface Entry {
  dir?: string;
  base?: string;
  offered?: OfferedPanel;
}

export interface PanelRefusals {
  /** Manager 3.x and the legacy interface of 4.x tell only their log that they turned a flagged
   *  version down. True when they do that with the version offered now. */
  turnsDownFlagged: (base: string | undefined, comfyPath: string | undefined) => Promise<boolean>;
  note: (place: PanelPlace) => Promise<void>;
  /** Whether its refusal still holds for this panel. */
  held: (place: PanelPlace) => Promise<boolean>;
  clear: (place: PanelPlace) => void;
}

const MAX_ENTRIES = 50;

async function readOffered(): Promise<OfferedPanel | undefined> {
  try {
    const res = await fetch("https://api.comfy.org/nodes/comfyui-agent-panel/install", { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return undefined;
    const { version, status } = (await res.json()) as { version?: unknown; status?: unknown };
    return typeof version === "string" ? { version, flagged: status === "NodeVersionStatusFlagged" } : undefined;
  } catch {
    return undefined;
  }
}

/** What ComfyUI was started with. */
async function readArgv(base: string | undefined): Promise<unknown> {
  if (!base) return undefined;
  try {
    const res = await comfyuiFetch(`${base}/system_stats`, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as { system?: { argv?: unknown } }).system?.argv : undefined;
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
  over: Partial<{ file: () => string; offered: () => Promise<OfferedPanel | undefined>; argv: (base: string | undefined) => Promise<unknown> }> = {},
): PanelRefusals {
  const file = over.file ?? (() => join(dirname(pairingFilePath()), "panel-refused.json"));
  const offered = over.offered ?? readOffered;
  const argv = over.argv ?? readArgv;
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

  return {
    turnsDownFlagged: async (base, comfyPath) =>
      !flaggedAllowed(comfyPath) && listensToOthers(await argv(base)) && !!(await offered())?.flagged,
    note: async (place) => {
      const entry: Entry = { dir: realDir(place.dir), base: place.base, offered: await offered() };
      write([...read().filter((e) => !matches(e, place)), entry]);
    },
    held: async (place) => {
      const entry = read().filter((e) => matches(e, place)).pop();
      if (!entry) return false;
      const now = await offered();
      // Only something known to be different is worth asking Manager about once more.
      return !(now && entry.offered && (now.version !== entry.offered.version || (entry.offered.flagged && !now.flagged)));
    },
    clear: (place) => {
      const all = read();
      const left = all.filter((e) => !matches(e, place));
      if (left.length !== all.length) write(left);
    },
  };
}

export interface RefusedPanel {
  dir?: string;
  gitCopy: boolean;
}

export function refusedPanelText(l: Locale, { dir, gitCopy }: RefusedPanel): string {
  const what = trFor(
    l,
    "say.panel_refused.nothing_changed",
    "ComfyUI Manager didn't allow the panel update, so nothing was changed.",
  );
  const folder = dir ?? "custom_nodes/comfyui-agent-panel";
  const how = gitCopy
    ? trFor(l, "say.panel_refused.git", "To update it yourself, run `git pull` in \"{folder}\" and restart ComfyUI.", { folder })
    : trFor(
        l,
        "say.panel_refused.registry",
        "To update it yourself, stop ComfyUI and move the folder \"{folder}\" out of custom_nodes to another place. Then run `git clone https://github.com/artokun/comfyui-mcp-panel` in custom_nodes and start ComfyUI again.",
        { folder },
      );
  return `${what} ${how}`;
}

/** Tells the person once per run of the bridge, as soon as a page of that ComfyUI is there. */
export function createRefusalNotice(deps: {
  tabs: () => string[];
  shows: (tab: string, base: string) => boolean;
  locale: (tab: string) => Locale;
  say: (tab: string, text: string) => boolean;
}): { refused: (panel: RefusedPanel, base: string) => void; hello: (tab: string) => void } {
  const waiting = new Map<string, RefusedPanel>();
  const told = new Set<string>();
  const key = (base: string, p: RefusedPanel): string => `${base} ${p.dir ?? ""}`;
  const hello = (tab: string): void => {
    for (const [base, panel] of waiting) {
      if (!deps.shows(tab, base) || !deps.say(tab, `⚠️ ${refusedPanelText(deps.locale(tab), panel)}`)) continue;
      waiting.delete(base);
      told.add(key(base, panel));
    }
  };
  return {
    hello,
    refused: (panel, base) => {
      if (told.has(key(base, panel))) return;
      waiting.set(base, panel);
      for (const tab of deps.tabs()) hello(tab);
    },
  };
}
