// Puts the official Node build (checksum-verified) where Tauri bundles it from.
// The app runs the agent with this copy, so nobody has to install Node.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = "v24.24.0";
const TARGETS = {
  "aarch64-apple-darwin": ["darwin-arm64", "tar.gz"],
  "x86_64-apple-darwin": ["darwin-x64", "tar.gz"],
  "x86_64-unknown-linux-gnu": ["linux-x64", "tar.gz"],
  "x86_64-pc-windows-msvc": ["win-x64", "zip"],
};
const HOST = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "win32-x64": "x86_64-pc-windows-msvc",
};
const triple = process.argv[2] ?? HOST[`${process.platform}-${process.arch}`];
if (!TARGETS[triple]) throw new Error(`No Node build is configured for ${triple}`);
const [name, ext] = TARGETS[triple];
const windows = ext === "zip";
const folder = `node-${VERSION}-${name}`;
const file = `${folder}.${ext}`;
const base = `https://nodejs.org/dist/${VERSION}`;
const get = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};
const [archive, sums] = await Promise.all([get(`${base}/${file}`), get(`${base}/SHASUMS256.txt`)]);
const expected = sums.toString().split("\n").find((l) => l.endsWith(`  ${file}`))?.split(" ")[0];
const actual = createHash("sha256").update(archive).digest("hex");
if (!expected || expected !== actual) throw new Error(`Checksum mismatch for ${file}`);

const work = mkdtempSync(join(tmpdir(), "cmcp-node-"));
try {
  writeFileSync(join(work, file), archive);
  // Windows' own tar.exe reads zip; Git's GNU tar on the same PATH does not.
  const tar = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-xf", file], { cwd: work, stdio: "inherit" });
  const root = join(work, folder);
  const out = new URL("../src-tauri/", import.meta.url);
  const bin = new URL(`binaries/comfyui-mcp-node-${triple}${windows ? ".exe" : ""}`, out);
  const npm = new URL("resources/npm/", out);
  mkdirSync(new URL("binaries/", out), { recursive: true });
  cpSync(join(root, windows ? "node.exe" : "bin/node"), bin);
  chmodSync(bin, 0o755);
  rmSync(npm, { recursive: true, force: true });
  cpSync(join(root, windows ? "node_modules/npm" : "lib/node_modules/npm"), npm, { recursive: true });
  console.log(`Node ${VERSION} ready for ${triple}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
