// The check runs against real files with the real Node, because what counts is what Node
// loads. Each file prints when it runs, so a check that runs one is caught.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { replacementProblem } from "../../services/replacement-check.js";

let dir: string;
const at = (path: string) => join(dir, path);
const write = (path: string, text: string) => {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), text);
};
/** Leaves a file behind when it runs. */
const ran = (name: string) =>
  `import { writeFileSync as w } from "node:fs"; w(${JSON.stringify(at(`ran-${name}`))}, "");\n`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "replacement-check-"));
  write("package.json", JSON.stringify({ type: "module", version: "1.2.5" }));
  write(
    "dist/index.js",
    `if (process.argv.includes("--version")) console.log("1.2.5");\nelse {\n  await import("./boot.js");\n}\n`,
  );
  write(
    "dist/boot.js",
    `${ran("boot")}import { a } from "dep";\nif (a) {\n  const { b } = await import("./orchestrator/index.js");\n}\n`,
  );
  write("dist/orchestrator/index.js", `${ran("bridge")}import { c } from "./deep.js";\nexport const b = c;\n`);
  write("dist/orchestrator/deep.js", `export const c = 1;\n`);
  write("node_modules/dep/package.json", JSON.stringify({ name: "dep", type: "module", exports: "./main.js" }));
  write("node_modules/dep/main.js", `${ran("dep")}export const a = 1;\n`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const check = (newerThan?: string) => replacementProblem(at("dist/index.js"), newerThan);

describe("can the version on disk start?", () => {
  it("a complete one can, and nothing of it runs", async () => {
    expect(await check("1.2.4")).toBeUndefined();
    expect(["boot", "bridge", "dep"].filter((name) => existsSync(at(`ran-${name}`)))).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("also through the link npm puts on the PATH", async () => {
    symlinkSync(at("dist/index.js"), at("comfyui-mcp"));
    expect(await replacementProblem(at("comfyui-mcp"), "1.2.4")).toBeUndefined();
  });

  it.each(["dist/boot.js", "dist/orchestrator/index.js", "dist/orchestrator/deep.js", "node_modules/dep/main.js"])(
    "not without %s",
    async (path) => {
      rmSync(at(path));
      expect(await check("1.2.4")).toMatch(/no such file|Cannot find/i);
    },
  );

  it("not with a dependency that is missing altogether", async () => {
    rmSync(at("node_modules/dep"), { recursive: true });
    expect(await check("1.2.4")).toMatch(/Cannot find package 'dep'/);
  });

  it("not with a file that was only partly written", async () => {
    write("dist/orchestrator/deep.js", "export con");
    expect(await check("1.2.4")).toMatch(/SyntaxError/);
    write("dist/orchestrator/deep.js", "");
    expect(await check("1.2.4")).toMatch(/does not provide an export/);
  });

  it("not when it isn't newer", async () => {
    expect(await check("1.2.5")).toBe("it reports version 1.2.5");
  });

  it("not without an entry file", async () => {
    rmSync(at("dist/index.js"));
    expect(await check("1.2.4")).toMatch(/Cannot find module/);
    expect(await replacementProblem(undefined)).toBeTruthy();
  });

  it("a developer's build is not asked for its version", async () => {
    write("dist/index.js", `${ran("index")}await import("./boot.js");\n`);
    expect(await check()).toBeUndefined();
    expect(existsSync(at("ran-index"))).toBe(false);
  });
});
