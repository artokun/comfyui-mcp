// Can the version on disk start? Asked before a restart ends the running bridge.
//
// npm writes package.json before it has finished, so a slow or interrupted install shows the
// new version number while files are still missing. A bridge that restarted into that would
// stay down. Neither question starts a bridge, opens a port or looks for ComfyUI.

import { execFile } from "node:child_process";
import { isNewer } from "./self-update.js";

/** Generous: the first load of new files can be slow with a virus scanner. */
const CHECK_TIMEOUT_MS = 60_000;

/**
 * Loads every file the entry needs at startup and runs none of them.
 *
 * Node finds, parses and connects ALL static imports of a module before it runs the first
 * one. The first one here ends the process, so exit code 0 means that all the rest was
 * found and fits together. The entry loads boot.js dynamically, and boot.js the bridge, so
 * those imports are read from the text, two levels deep.
 *
 * Not covered: files that a CommonJS package loads with require(). Node only sees those
 * when the package runs.
 */
const LOAD_WITHOUT_RUNNING = `
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const entry = createRequire(pathToFileURL(process.cwd() + "/").href).resolve(process.argv[1]);
const files = new Set([pathToFileURL(entry).href]);
for (let level = 0; level < 2; level++) {
  for (const file of [...files]) {
    const text = readFileSync(new URL(file), "utf8");
    for (const [, path] of text.matchAll(/\\bawait import\\("(\\.[^"]+)"\\)/g)) files.add(new URL(path, file).href);
  }
}
const all = ["data:text/javascript,process.exit(0)", ...files];
await import("data:text/javascript," + encodeURIComponent(all.map((f) => "import " + JSON.stringify(f) + ";").join("")));
process.exit(1);
`;

function runNode(args: string[]): Promise<{ stdout: string; error?: string }> {
  return new Promise((done) => {
    const child = execFile(
      process.execPath,
      args,
      { timeout: CHECK_TIMEOUT_MS, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return done({ stdout });
        const line = stderr.split("\n").find((l) => /Error|Cannot|missing/i.test(l) && !/^\s*throw /.test(l));
        done({ stdout, error: (line ?? err.message.split("\n")[0]).trim() });
      },
    );
    child.stdin?.end();
  });
}

/**
 * Undefined when the program at `entry` can start, otherwise why not.
 * `newerThan`: it must also report a version newer than this one. Leave it out for a
 * developer's own build, which keeps its version number and may predate `--version`.
 */
export async function replacementProblem(entry: string | undefined, newerThan?: string): Promise<string | undefined> {
  if (!entry) return "the path of the program is unknown";
  if (newerThan) {
    const asked = await runNode([entry, "--version"]);
    if (asked.error) return asked.error;
    const version = asked.stdout.trim();
    if (!isNewer(version, newerThan)) return `it reports version ${version || "(none)"}`;
  }
  return (await runNode(["--input-type=module", "-e", LOAD_WITHOUT_RUNNING, entry])).error;
}
