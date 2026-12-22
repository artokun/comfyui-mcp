import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";

const manifest = "plugin/.claude-plugin/plugin.json";
const catalog = ".claude-plugin/marketplace.json";
const script = "scripts/sync-plugin-version.mjs";
const other = { name: "another", version: "0.1.0", source: "./other" };
const comfy = { name: "comfy", version: "0.1.0", source: "./plugin" };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(version: string, entries = [other, comfy]) {
  const cwd = mkdtempSync(join(tmpdir(), "comfy-plugin-version-"));
  dirs.push(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), JSON.stringify(value) + "\r\n");
  };
  write("package.json", { version });
  write(manifest, { name: "comfy", version: "0.1.0", keywords: ["image"] });
  write(catalog, { name: "example", plugins: entries });
  mkdirSync(join(cwd, "scripts"));
  copyFileSync(new URL("../../../" + script, import.meta.url), join(cwd, script));
  const run = () => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  const read = (file: string) => readFileSync(join(cwd, file), "utf8");
  return { run, read, git };
}

it("stages both stable release versions and preserves other plugin metadata", () => {
  const { run, read, git } = fixture("1.2.0");
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(read(manifest))).toEqual({ name: "comfy", version: "1.2.0", keywords: ["image"] });
  expect(JSON.parse(read(catalog))).toEqual({
    name: "example",
    plugins: [other, { ...comfy, version: "1.2.0" }],
  });
  expect(read(catalog)).toMatch(/\r\n$/);
  expect(git("diff", "--cached", "--name-only").trim().split("\n")).toEqual([catalog, manifest]);
  const first = git("write-tree");
  expect(run().status).toBe(0);
  expect(git("write-tree")).toBe(first);
  expect(git("diff")).toBe("");
});

it("does not advance or stage the Claude plugin for npm prereleases", () => {
  const { run, read, git } = fixture("1.2.0-beta.1");
  const before = [read(manifest), read(catalog)];
  expect(run().status).toBe(0);
  expect([read(manifest), read(catalog)]).toEqual(before);
  expect(git("ls-files")).toBe("");
});

it("rejects an ambiguous marketplace before touching either manifest", () => {
  const { run, read, git } = fixture("1.2.0", [comfy, comfy]);
  const before = [read(manifest), read(catalog)];
  const result = run();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("single comfy marketplace entry");
  expect([read(manifest), read(catalog)]).toEqual(before);
  expect(git("ls-files")).toBe("");
});
