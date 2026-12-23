// Gathers one build's files under plain names, plus the update entries for it:
//   node scripts/collect.mjs collect <rust target> <out dir>
//   node scripts/collect.mjs manifest <dir with every build> <download base URL>
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
// [bundle folder, file ending, name to publish, updater platform]
const FILES = {
  "aarch64-apple-darwin": [["dmg", ".dmg", "mac-apple-silicon.dmg"], ["macos", ".app.tar.gz", "mac-apple-silicon.app.tar.gz", "darwin-aarch64"]],
  "x86_64-apple-darwin": [["dmg", ".dmg", "mac-intel.dmg"], ["macos", ".app.tar.gz", "mac-intel.app.tar.gz", "darwin-x86_64"]],
  "x86_64-pc-windows-msvc": [["nsis", "-setup.exe", "windows-setup.exe", "windows-x86_64"]],
  "x86_64-unknown-linux-gnu": [["appimage", ".AppImage", "linux.AppImage", "linux-x86_64"], ["deb", ".deb", "ubuntu.deb", "linux-x86_64-deb"]],
};

const [, , command, first, second] = process.argv;
if (command === "collect") {
  const bundle = fileURLToPath(new URL(`../src-tauri/target/${first}/release/bundle/`, import.meta.url));
  mkdirSync(second, { recursive: true });
  for (const [folder, ending, name, platform] of FILES[first]) {
    const dir = join(bundle, folder);
    const found = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(ending) && f.includes(platform?.startsWith("darwin") ? "" : version)) : [];
    if (found.length !== 1) {
      // Unsigned test builds have no update file on Mac.
      if (platform?.startsWith("darwin") && !process.env.TAURI_SIGNING_PRIVATE_KEY) continue;
      throw new Error(`Expected one *${ending} in ${dir}, found ${found.length}`);
    }
    const file = `ComfyUI-MCP-${version}-${name}`;
    copyFileSync(join(dir, found[0]), join(second, file));
    const sig = join(dir, `${found[0]}.sig`);
    if (platform && existsSync(sig)) {
      writeFileSync(join(second, `${platform}.update.json`), JSON.stringify({ platform, file, signature: readFileSync(sig, "utf8") }));
    }
  }
} else if (command === "manifest") {
  const names = readdirSync(first);
  const platforms = {};
  for (const n of names.filter((f) => f.endsWith(".update.json"))) {
    const { platform, file, signature } = JSON.parse(readFileSync(join(first, n), "utf8"));
    platforms[platform] = { signature, url: `${second}/${file}` };
  }
  const missing = ["darwin-aarch64", "darwin-x86_64", "windows-x86_64", "linux-x86_64"].filter((p) => !platforms[p]);
  if (missing.length) throw new Error(`No signed update for ${missing.join(", ")}`);
  writeFileSync(join(first, "latest.json"), JSON.stringify({ version, pub_date: new Date().toISOString(), platforms }, null, 2));
  const sums = names.filter((f) => f.startsWith("ComfyUI-MCP-"))
    .map((f) => `${createHash("sha256").update(readFileSync(join(first, f))).digest("hex")}  ${f}\n`);
  writeFileSync(join(first, "SHA256SUMS.txt"), sums.join(""));
} else throw new Error("Use collect or manifest");
