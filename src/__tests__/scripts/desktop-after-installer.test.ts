import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve("desktop/src-tauri/src/after-installer.js");

// Stand-ins for `reg` and the app are shell scripts, so this can't run on Windows itself.
describe.skipIf(process.platform === "win32")("after a stopped Windows app installer", () => {
  let dir: string;
  const path = (...p: string[]) => join(dir, ...p);
  const program = (file: string, text: string) => { writeFileSync(file, `#!/bin/sh\n${text}\n`); chmodSync(file, 0o755); };
  /** Runs it for an installer that has already ended, with `recorded` as the installed version. */
  const run = (recorded: string) => {
    program(path("bin", "reg"), `echo "    DisplayVersion    REG_SZ    ${recorded}"`);
    writeFileSync(path("pid"), String(spawnSync("true").pid));
    spawnSync(process.execPath, [SCRIPT, path("pid"), "0.2.0", "App", path("app"), path("copy"), "app.exe", path("marker")],
      { env: { ...process.env, PATH: `${path("bin")}:${process.env.PATH}` } });
  };
  const opened = async () => {
    for (let i = 0; i < 40 && !existsSync(path("opened")); i++) await new Promise((r) => setTimeout(r, 50));
    return existsSync(path("opened")) ? readFileSync(path("opened"), "utf8").trim() : null;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cmcp-after-"));
    for (const d of ["bin", "app", "copy"]) mkdirSync(path(d));
    program(path("copy", "app.exe"), `echo old > "${path("opened")}"`);
    writeFileSync(path("app", "app.exe"), ""); // cut short
    writeFileSync(path("marker"), "0.2.0");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("puts the old app back and opens it", async () => {
    run("0.1.0");
    expect(await opened()).toBe("old");
  }, 15_000);

  it("opens the new app when every file was written", async () => {
    program(path("app", "app.exe"), `echo new > "${path("opened")}"`);
    run("0.2.0");
    expect(await opened()).toBe("new");
  }, 15_000);

  it("does nothing once the app has started again", async () => {
    rmSync(path("marker"));
    run("0.1.0");
    expect(readFileSync(path("app", "app.exe"), "utf8")).toBe("");
    expect(existsSync(path("opened"))).toBe(false);
  }, 15_000);
});
