// The Windows helper that installs an update once the bridge has stopped, with a simulated
// npm failure and a stand-in for PowerShell. The script itself runs only on Windows.
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => [] as string[]);
const starts = vi.hoisted(() => ({ ok: true }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: (file: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { unref: () => {} });
    if (starts.ok) spawned.push(`${file} ${args.at(-1)}`);
    queueMicrotask(() => child.emit(starts.ok ? "spawn" : "error", new Error("no PowerShell")));
    return child;
  },
}));
const { checkAndSelfUpdate, defaultDeps } = await import("../../services/self-update.js");

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cmcp-helper-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, dir);
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  spawned.length = 0;
  starts.ok = true;
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const scripts = () => readdirSync(dir).filter((name) => name.endsWith(".ps1"));
/** One look for an update: 1.2.0 is out, and npm fails on files that are in use. */
const look = () =>
  checkAndSelfUpdate({
    deps: {
      ...defaultDeps,
      env: () => ({}),
      platform: () => "win32",
      packageDir: () => "/usr/lib/node_modules/comfyui-mcp",
      isSymlink: () => false,
      realpath: (path: string) => path,
      existsSync: () => false,
      readFile: () => JSON.stringify({ name: "comfyui-mcp", version: "1.1.0" }),
      getLatestVersion: async () => ({ version: "1.2.0" }),
      runNpm: async () => ({ ok: false, stdout: "", stderr: "npm error code EBUSY\nnpm error syscall rename\nnpm error resource busy or locked, libvips-42.dll" }),
    },
  });

it("starts one helper, no second one while it waits, and a new one after it gave up", async () => {
  expect((await look()).action).toBe("scheduled");
  expect(spawned).toHaveLength(1);
  expect(scripts()).toHaveLength(1);

  expect((await look()).action).toBe("scheduled");
  expect(spawned).toHaveLength(1);

  rmSync(join(dir, scripts()[0])); // the last thing a helper does, also when it gives up
  expect((await look()).action).toBe("scheduled");
  expect(spawned).toHaveLength(2);
  expect(scripts()).toHaveLength(1);
});

it("doesn't claim a helper that could not start, and tries again at the next look", async () => {
  starts.ok = false;
  expect((await look()).action).not.toBe("scheduled");
  expect(scripts()).toEqual([]);
  starts.ok = true;
  expect((await look()).action).toBe("scheduled");
  expect(spawned).toHaveLength(1);
});
