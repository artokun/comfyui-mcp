// Waiting while npm replaces this package.
//
// npm moves the whole old package aside, unpacks the new one and only then removes the old.
// For that time (3 to 26 seconds seen, longer on a slow computer) our own files, the Claude
// program and the tool server are missing or incomplete, and no agent can start.
import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { replacementProblem } from "./replacement-check.js";
import { detectInstallMode, defaultDeps } from "./self-update.js";

export const PACKAGE_WAIT_MS = 60_000;

/** The files are still missing or incomplete after the wait. */
export class PackageIncompleteError extends Error {
  constructor(readonly problem: string) {
    super(`the files of comfyui-mcp are incomplete, probably because an update is being installed (${problem})`);
    this.name = "PackageIncompleteError";
  }
}

export interface PackageFilesDeps {
  /** Changes when the package is replaced; "" while it is missing. */
  fingerprint: () => string;
  /** The folders npm has moved aside for the length of an install. */
  movedAside: () => string[];
  /** Why the files on disk cannot start, or undefined. */
  problem: () => Promise<string | undefined>;
  limitMs?: number;
  pollMs?: number;
}

export class PackageFiles {
  /** The state in which the files are known to be complete. */
  private good: string;
  /** Left behind by an earlier install that was cut off. */
  private readonly leftovers: Set<string>;
  private installs = 0;
  private waiting: Promise<void> | undefined;

  constructor(private readonly deps: PackageFilesDeps) {
    this.good = deps.fingerprint();
    this.leftovers = new Set(deps.movedAside());
  }

  /** Our own npm runs. Known before the files disappear, while npm still downloads. */
  async during<T>(install: () => Promise<T>): Promise<T> {
    this.installs++;
    try {
      return await install();
    } finally {
      this.installs--;
    }
  }

  private installing(): boolean {
    return this.installs > 0 || this.deps.movedAside().some((d) => !this.leftovers.has(d));
  }

  /** Undefined when the files are fine. Otherwise resolves once they are, or rejects after a minute. */
  wait(): Promise<void> | undefined {
    if (!this.installing() && this.deps.fingerprint() === this.good) return undefined;
    this.waiting ??= this.untilComplete().finally(() => {
      this.waiting = undefined;
    });
    return this.waiting;
  }

  private async untilComplete(): Promise<void> {
    const end = Date.now() + (this.deps.limitMs ?? PACKAGE_WAIT_MS);
    while (Date.now() < end) {
      if (!this.installing() && (await this.complete()) === undefined && !this.installing()) return;
      await new Promise((r) => setTimeout(r, this.deps.pollMs ?? 500));
    }
    // npm is still running or was cut off. The files may be fine all the same: still the old
    // ones during a long download, or complete with a folder left behind.
    const problem = await this.complete();
    if (problem !== undefined) throw new PackageIncompleteError(problem);
    for (const d of this.deps.movedAside()) this.leftovers.add(d);
  }

  private async complete(): Promise<string | undefined> {
    const now = this.deps.fingerprint();
    if (!now) return "package.json is missing";
    if (now === this.good) return undefined;
    const problem = await this.deps.problem();
    if (problem !== undefined) return problem;
    if (this.deps.fingerprint() !== now) return "the files are changing";
    this.good = now;
    return undefined;
  }
}

/** Undefined for a checkout and for npx, where nothing is replaced under a running bridge. */
export function installedPackageFiles(): PackageFiles | undefined {
  const info = detectInstallMode(defaultDeps);
  if (info.mode !== "global" && info.mode !== "local") return undefined;
  const parent = dirname(info.packageDir);
  const aside = new RegExp(`^\\.${basename(info.packageDir)}-[A-Za-z0-9]{8}$`);
  const id = (path: string): string => {
    try {
      const s = statSync(path);
      return `${s.ino}:${s.mtimeMs}:${s.size}`;
    } catch {
      return "";
    }
  };
  return new PackageFiles({
    fingerprint: () => id(join(info.packageDir, "package.json")),
    movedAside: () => {
      try {
        // With its id: npm uses the same name again next time.
        return readdirSync(parent).filter((n) => aside.test(n)).map((n) => `${n}:${id(join(parent, n))}`);
      } catch {
        return [];
      }
    },
    problem: () => replacementProblem(process.argv[1]),
  });
}
