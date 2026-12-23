import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve("desktop/scripts/collect.mjs");
const { version } = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8"));
const BASE = `https://github.com/artokun/comfyui-mcp/releases/download/desktop-v${version}`;
const FILES: Record<string, string> = {
  "darwin-aarch64": "mac-apple-silicon.app.tar.gz",
  "darwin-x86_64": "mac-intel.app.tar.gz",
  "windows-x86_64": "windows-setup.exe",
  "linux-x86_64": "linux.AppImage",
  "linux-x86_64-deb": "ubuntu.deb",
};
const keyId = Buffer.alloc(8, 3);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const minisign = (...parts: Buffer[]) => Buffer.from(`untrusted comment: x\n${Buffer.concat(parts).toString("base64")}\n`).toString("base64");
const PUBKEY = minisign(Buffer.from("Ed"), keyId, publicKey.export({ format: "der", type: "spki" }).subarray(-32));

/** What Tauri writes next to an update: a minisign signature over the file's BLAKE2b hash. */
const signature = (file: string, id = keyId) =>
  minisign(Buffer.from("ED"), id, sign(null, createHash("blake2b512").update(file).digest(), privateKey));

describe("desktop update manifest", () => {
  let dir: string;
  const add = (platform: string, id = keyId) => {
    const file = `ComfyUI-MCP-${version}-${FILES[platform]}`;
    writeFileSync(join(dir, file), platform);
    writeFileSync(join(dir, `${platform}.update.json`), JSON.stringify({ platform, file, signature: signature(platform, id) }));
  };
  const manifest = () => spawnSync(process.execPath, [SCRIPT, "manifest", dir, BASE, PUBKEY], { encoding: "utf8" });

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
    Object.keys(FILES).forEach((p) => add(p, p === "windows-x86_64" ? Buffer.alloc(8, 7) : keyId));
    expect(manifest().stderr).toContain("doesn't fit the file and the app's key: windows-x86_64");
  });

  // Windows signing changes the installer, so it has to come before the update signature.
  it("refuses an installer that changed after its update signature", () => {
    Object.keys(FILES).forEach((p) => add(p));
    writeFileSync(join(dir, `ComfyUI-MCP-${version}-windows-setup.exe`), "windows-x86_64 plus a certificate");
    expect(manifest().stderr).toContain("doesn't fit the file and the app's key: windows-x86_64");
  });
});

describe("collecting one build", () => {
  let root: string;
  let bundle: string;
  const TARGET = "x86_64-pc-windows-msvc";
  // The script reads the config and the build next to itself, so it runs from a copy.
  const collect = (target: string, ...more: string[]) =>
    spawnSync(process.execPath, [join(root, "scripts/collect.mjs"), "collect", target, join(root, "out"), PUBKEY, ...more], { encoding: "utf8" });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cmcp-collect-"));
    bundle = join(root, "src-tauri/target", TARGET, "release/bundle/nsis");
    mkdirSync(bundle, { recursive: true });
    cpSync(SCRIPT, join(root, "scripts/collect.mjs"));
    cpSync("desktop/src-tauri/tauri.conf.json", join(root, "src-tauri/tauri.conf.json"));
    writeFileSync(join(bundle, `App_${version}_x64-setup.exe`), "installer");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const sig = (text: string) => writeFileSync(join(bundle, `App_${version}_x64-setup.exe.sig`), text);

  it("takes a signed update", () => {
    sig(signature("installer"));
    expect(collect(TARGET, "--signed")).toMatchObject({ status: 0, stderr: "" });
  });

  it("refuses a release build whose update signature is missing or doesn't fit", () => {
    expect(collect(TARGET, "--signed").stderr).toContain("No update signature for");
    sig(signature("another file"));
    expect(collect(TARGET, "--signed").stderr).toContain("doesn't fit");
  });

  it("needs the Mac update file in a release build only", () => {
    const mac = join(root, "src-tauri/target/aarch64-apple-darwin/release/bundle/dmg");
    mkdirSync(mac, { recursive: true });
    writeFileSync(join(mac, `App_${version}.dmg`), "dmg");
    expect(collect("aarch64-apple-darwin").status).toBe(0);
    expect(collect("aarch64-apple-darwin", "--signed").stderr).toContain("Expected one *.app.tar.gz");
  });

  it("takes an unsigned pull request build", () => {
    expect(collect(TARGET).status).toBe(0);
  });
});
