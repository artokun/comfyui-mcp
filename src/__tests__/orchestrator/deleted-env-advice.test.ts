// #2849 — the orchestrator deletes ANTHROPIC_API_KEY from its own process.env at
// startup (the subscription lane must sign in with the claude.ai login), and
// nothing puts it back. Five messages still told a blocked user to set it, so
// following the advice changed nothing. This pins the remedies and adds a cheap
// gate: no variable the orchestrator deletes may be named in prose it shows
// (orchestrator source and every locale catalog) or in the train tool
// description the model reads.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { providerAuthRemedy } from "../../orchestrator/cli-remedy.js";
import { captionAuthRemedy } from "../../services/train-caption.js";

const ROOT = join(__dirname, "..", "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "__tests__") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

const ORCH_FILES = walk(join(ROOT, "src", "orchestrator"));

/** Variables the orchestrator unsets on itself: `delete process.env.X` / `["X"]`. */
function deletedVars(): string[] {
  const names = new Set<string>();
  for (const f of ORCH_FILES) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/delete\s+process\.env(?:\.([A-Z0-9_]+)|\[\s*["']([A-Z0-9_]+)["']\s*\])/g)) {
      names.add(m[1] ?? m[2]);
    }
  }
  return [...names];
}

/** True when `name` sits inside a quoted span that also holds whitespace, i.e.
 *  inside a sentence rather than as a bare key literal ("NAME"). */
function namedInProse(line: string, name: string): boolean {
  const q = "[^\"'`\\n]*";
  return (
    new RegExp(`["'\`]${q}\\s${q}\\b${name}\\b`).test(line) ||
    new RegExp(`\\b${name}\\b${q}\\s${q}["'\`]`).test(line)
  );
}

function codeLines(file: string): Array<[number, string]> {
  return readFileSync(file, "utf8")
    .split("\n")
    .map((l, i) => [i + 1, l] as [number, string])
    .filter(([, l]) => !/^\s*(\/\/|\*|\/\*)/.test(l));
}

describe("deleted-env advice gate (#2849)", () => {
  it("finds the startup delete of ANTHROPIC_API_KEY (the gate is live)", () => {
    expect(deletedVars()).toContain("ANTHROPIC_API_KEY");
  });

  it("no orchestrator message, locale string or train tool description names a deleted variable", () => {
    const hits: string[] = [];
    const vars = deletedVars();
    const files = [
      ...ORCH_FILES,
      join(ROOT, "src", "tools", "train.ts"),
      ...readdirSync(join(ROOT, "locales")).map((l) => join(ROOT, "locales", l, "main.json")),
    ];
    for (const f of files) {
      for (const [n, line] of codeLines(f)) {
        for (const v of vars) {
          if (namedInProse(line, v)) hits.push(`${relative(ROOT, f)}:${n} names ${v}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it("the gate itself flags advice and ignores bare key literals", () => {
    expect(namedInProse('"set a provider API key (e.g. ANTHROPIC_API_KEY / X)"', "ANTHROPIC_API_KEY")).toBe(true);
    expect(namedInProse("`or set ANTHROPIC_API_KEY, then`", "ANTHROPIC_API_KEY")).toBe(true);
    expect(namedInProse('  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],', "ANTHROPIC_API_KEY")).toBe(false);
  });
});

describe("credential remedies name what actually works (#2849)", () => {
  it("pi names keys that reach it, plus pi /login", () => {
    const msg = providerAuthRemedy("pi");
    expect(msg).not.toMatch(/ANTHROPIC_API_KEY/);
    expect(msg).toMatch(/OPENAI_API_KEY/);
    expect(msg).toMatch(/\/login/);
  });

  it("claude keeps `claude setup-token` and drops the API-key fallback", () => {
    const msg = providerAuthRemedy("claude");
    expect(msg).toMatch(/claude setup-token/);
    expect(msg).not.toMatch(/ANTHROPIC_API_KEY/);
  });

  it("captioning under the panel does not advise the deleted key; standalone still may", () => {
    expect(captionAuthRemedy({ COMFYUI_MCP_TAB: "tab-1" })).not.toMatch(/ANTHROPIC_API_KEY/);
    expect(captionAuthRemedy({ COMFYUI_MCP_TAB: "tab-1" })).toMatch(/claude \/login/);
    expect(captionAuthRemedy({})).toMatch(/ANTHROPIC_API_KEY/);
  });
});
