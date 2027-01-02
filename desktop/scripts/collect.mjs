// Gathers one build's files under plain names, plus the update entries for it:
//   node scripts/collect.mjs collect <rust target> <out dir> [public key] [--signed]
//   node scripts/collect.mjs manifest <dir with every build> <download base URL> [public key]
// The public key is the app's own, unless a test gives another. --signed: every update must be there and signed.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash, createPublicKey, verify } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { version, plugins } = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
// [bundle folder, file ending, name to publish, updater platform]
const FILES = {
  "aarch64-apple-darwin": [["dmg", ".dmg", "mac-apple-silicon.dmg"], ["macos", ".app.tar.gz", "mac-apple-silicon.app.tar.gz", "darwin-aarch64"]],
  "x86_64-apple-darwin": [["dmg", ".dmg", "mac-intel.dmg"], ["macos", ".app.tar.gz", "mac-intel.app.tar.gz", "darwin-x86_64"]],
  "x86_64-pc-windows-msvc": [["nsis", "-setup.exe", "windows-setup.exe", "windows-x86_64"]],
  "x86_64-unknown-linux-gnu": [["appimage", ".AppImage", "linux.AppImage", "linux-x86_64"], ["deb", ".deb", "ubuntu.deb", "linux-x86_64-deb"]],
};

/** Whether a Tauri (minisign) signature was made over this file with the private half of `pubkey`. */
function fits(file, signature) {
  // Line 2 of both: 2 bytes for the kind, 8 that name the key, then the key or signature itself.
  const line2 = (text) => Buffer.from(Buffer.from(text, "base64").toString().split("\n")[1] ?? "", "base64");
  const key = line2(pubkey);
  const sig = line2(signature);
  if (sig.length !== 74 || !sig.subarray(2, 10).equals(key.subarray(2, 10))) return false;
  const signed = sig.subarray(0, 2).toString() === "ED" ? createHash("blake2b512").update(file).digest() : file;
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]);
  return verify(null, signed, createPublicKey({ key: der, format: "der", type: "spki" }), sig.subarray(10));
}

const [, , command, first, second, pubkey = plugins.updater.pubkey] = process.argv.filter((a) => a !== "--signed");
const signed = process.argv.includes("--signed");
if (command === "collect") {
  const bundle = fileURLToPath(new URL(`../src-tauri/target/${first}/release/bundle/`, import.meta.url));
  mkdirSync(second, { recursive: true });
  for (const [folder, ending, name, platform] of FILES[first]) {
    const dir = join(bundle, folder);
    const found = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(ending) && f.includes(platform?.startsWith("darwin") ? "" : version)) : [];
    if (found.length !== 1) {
      // Unsigned test builds have no update file on Mac.
      if (platform?.startsWith("darwin") && !signed) continue;
      throw new Error(`Expected one *${ending} in ${dir}, found ${found.length}`);
    }
    const file = `ComfyUI-MCP-${version}-${name}`;
    copyFileSync(join(dir, found[0]), join(second, file));
    const sig = join(dir, `${found[0]}.sig`);
    if (platform && signed && !existsSync(sig)) throw new Error(`No update signature for ${found[0]}`);
    if (platform && existsSync(sig)) {
      // Signing the Windows installer after its update signature would break updates.
      if (!fits(readFileSync(join(second, file)), readFileSync(sig, "utf8"))) throw new Error(`The update signature doesn't fit ${found[0]} and the app's key`);
      writeFileSync(join(second, `${platform}.update.json`), JSON.stringify({ platform, file, signature: readFileSync(sig, "utf8") }));
    }
  }
} else if (command === "manifest") {
  const names = readdirSync(first);
  const platforms = {};
  for (const n of names.filter((f) => f.endsWith(".update.json"))) {
    const { platform, file, signature } = JSON.parse(readFileSync(join(first, n), "utf8"));
    platforms[platform] = { signature, url: `${second}/${file}`, file };
  }
  const missing = ["darwin-aarch64", "darwin-x86_64", "windows-x86_64", "linux-x86_64", "linux-x86_64-deb"].filter((p) => !platforms[p]);
  if (missing.length) throw new Error(`No signed update for ${missing.join(", ")}`);
  // An app refuses an update whose signature doesn't fit the file and its own key.
  const wrong = Object.entries(platforms).filter(([, { file, signature }]) => !fits(readFileSync(join(first, file)), signature));
  if (wrong.length) throw new Error(`The update signature doesn't fit the file and the app's key: ${wrong.map(([p]) => p).join(", ")}`);
  for (const entry of Object.values(platforms)) delete entry.file;
  writeFileSync(join(first, "latest.json"), JSON.stringify({ version, pub_date: new Date().toISOString(), platforms }, null, 2));
  const sums = names.filter((f) => f.startsWith("ComfyUI-MCP-"))
    .map((f) => `${createHash("sha256").update(readFileSync(join(first, f))).digest("hex")}  ${f}\n`);
  writeFileSync(join(first, "SHA256SUMS.txt"), sums.join(""));
} else throw new Error("Use collect or manifest");
