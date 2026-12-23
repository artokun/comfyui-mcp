import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve("desktop/scripts/collect.mjs");
const { version, plugins } = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8"));
const BASE = `https://github.com/artokun/comfyui-mcp/releases/download/desktop-v${version}`;
const FILES: Record<string, string> = {
  "darwin-aarch64": "mac-apple-silicon.app.tar.gz",
  "darwin-x86_64": "mac-intel.app.tar.gz",
  "windows-x86_64": "windows-setup.exe",
  "linux-x86_64": "linux.AppImage",
  "linux-x86_64-deb": "ubuntu.deb",
};
const appKey = Buffer.from(Buffer.from(plugins.updater.pubkey, "base64").toString().split("\n")[1], "base64").subarray(2, 10);

/** The parts of a minisign signature that name its key. The rest is never checked here. */
const signature = (key: Buffer) =>
  Buffer.from(`untrusted comment: x\n${Buffer.concat([Buffer.from("ED"), key, Buffer.alloc(64)]).toString("base64")}\n`).toString("base64");

describe("desktop update manifest", () => {
  let dir: string;
  const add = (platform: string, key = appKey) => {
    const file = `ComfyUI-MCP-${version}-${FILES[platform]}`;
    writeFileSync(join(dir, file), platform);
    writeFileSync(join(dir, `${platform}.update.json`), JSON.stringify({ platform, file, signature: signature(key) }));
  };
  const manifest = () => spawnSync(process.execPath, [SCRIPT, "manifest", dir, BASE], { encoding: "utf8" });

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cmcp-collect-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("points every platform at its file in this version's release", () => {
    Object.keys(FILES).forEach((p) => add(p));
    expect(manifest().stderr).toBe("");
    const latest = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
    expect(latest.version).toBe(version);
    for (const [platform, name] of Object.entries(FILES)) {
      expect(latest.platforms[platform].url).toBe(`${BASE}/ComfyUI-MCP-${version}-${name}`);
    }
  });

  // Without its own entry an installed .deb falls back to the AppImage, which it can't install.
  it("refuses a release without the .deb update", () => {
    Object.keys(FILES).filter((p) => p !== "linux-x86_64-deb").forEach((p) => add(p));
    expect(manifest().stderr).toContain("No signed update for linux-x86_64-deb");
  });

  it("refuses updates the installed app would reject", () => {
    Object.keys(FILES).forEach((p) => add(p, p === "windows-x86_64" ? Buffer.alloc(8, 7) : appKey));
    expect(manifest().stderr).toContain("Signed with another key than the app's: windows-x86_64");
  });
});
