// A bridge that restarted itself is detached, so on Windows it has no console. A console
// program it starts then gets a new one, which can be visible unless that call sets
// windowsHide. It isn't passed on to children, so every call needs it.
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..");

/** Never started on Windows. */
const NOT_ON_WINDOWS =
  /^\s*["'`](lsof|ps|pgrep|pkill|kill|sysctl|getconf|open|sleep|test|launchctl|systemctl|\/usr\/bin\/security)\b/;
/** The terminal with `comfyui-mcp connect`, meant to be seen. Nothing calls it at the moment. */
const VISIBLE_ON_PURPOSE = /windowsHide: false/;

/** Argument text of the call whose "(" ends at `from`; strings and comments are skipped. */
function argsOf(text: string, from: number): string {
  let depth = 0;
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (text.startsWith("//", i)) i = text.indexOf("\n", i);
    else if (text.startsWith("/*", i)) i = text.indexOf("*/", i) + 1;
    else if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && depth-- === 0) return text.slice(from, i);
  }
  return text.slice(from);
}

/** Direct calls, promisified ones, and panel-launcher's injectable `run`. The restart itself is tested in self-restart.test.ts. */
const CALL =
  /(?<![\w.])(?:childProcess\.)?(?:spawn|spawnSync|spawnImpl|spawnBroker|fork|execSync|execAsync|execFile|execFileSync|execFileAsync)\(|promisify\(execFile\)\(|\?\? execFileSync\)\(/g;
const LAUNCHER_CALL = /(?<![\w.])run\(/g;

describe("child processes on Windows", () => {
  it("are all started with windowsHide", () => {
    const offenders: string[] = [];
    const visible: string[] = [];
    let checked = 0;
    for (const file of globSync("**/*.ts", { cwd: SRC })) {
      if (file.includes("__tests__") || file.endsWith(".test.ts")) continue;
      const text = readFileSync(join(SRC, file), "utf-8");
      if (!text.includes("child_process")) continue;
      const name = file.replaceAll("\\", "/");
      const calls = [...text.matchAll(CALL)];
      if (name === "services/panel-launcher.ts") calls.push(...text.matchAll(LAUNCHER_CALL));
      for (const m of calls) {
        const lineStart = text.lastIndexOf("\n", m.index) + 1;
        if (/^\s*(\/\/|\*|\/\*)|\bfunction\s+$/.test(text.slice(lineStart, m.index))) continue;
        const args = argsOf(text, m.index + m[0].length);
        if (NOT_ON_WINDOWS.test(args)) continue;
        checked++;
        const at = `${name}:${text.slice(0, m.index).split("\n").length}`;
        if (VISIBLE_ON_PURPOSE.test(args)) visible.push(name);
        else if (!/windowsHide/.test(args)) offenders.push(`${at} ${args.trim().slice(0, 60)}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(visible).toEqual(["services/panel-launcher.ts"]);
    expect(checked).toBeGreaterThan(70); // the scan really finds the calls
  });
});
