// Makes the Windows installer in two rounds, so that the signing happens in another job:
//   node scripts/windows-files.mjs take <folder>    bundle, and copy out each file that needs a signature
//   node scripts/windows-files.mjs put <folder>     bundle again, with the signed files from the folder
// Tauri runs its sign command on each file at the moment it must be signed. That command is
// this script too: in round one it copies the file, in round two it puts the signed one in place.
// The installer itself stays unsigned here.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP = "comfyui-mcp-desktop.exe";
const UNINSTALLER = "uninstall.exe";
// Tauri only warns when it can't find one of these to sign.
const PLUGINS = ["NSISdl.dll", "StartMenu.dll", "System.dll", "nsDialogs.dll", "nsis_tauri_utils.dll"];

/** The name a file gets in the folder, or nothing for the installer. */
function nameFor(file) {
  const name = basename(file.replaceAll("\\", "/"));
  if (name.endsWith("-setup.exe")) return undefined;
  if (name === APP || name.endsWith(".dll")) return name;
  // Tauri comes here with Node only if Windows rejected Node's own signature.
  if (name.endsWith(".exe")) throw new Error(`${name} must keep its own signature`);
  // NSIS gives the uninstaller a temporary name.
  return UNINSTALLER;
}

const [, , command, folder, file] = process.argv;
if (!["take", "put"].includes(command) || !folder) throw new Error("Use take <folder> or put <folder>");
const dir = resolve(folder);
if (file) {
  const name = nameFor(file);
  if (name) copyFileSync(...(command === "take" ? [file, join(dir, name)] : [join(dir, name), file]));
} else {
  mkdirSync(dir, { recursive: true });
  const target = "x86_64-pc-windows-msvc";
  const root = fileURLToPath(new URL("..", import.meta.url));
  if (command === "put") {
    // Round one already marked this exe as the installer's kind, so Tauri must not touch it.
    const release = join(root, "src-tauri", "target", target, "release");
    mkdirSync(release, { recursive: true });
    copyFileSync(join(dir, APP), join(release, APP));
  }
  const signCommand = { cmd: "node", args: [fileURLToPath(import.meta.url), command, dir, "%1"] };
  execFileSync(process.execPath, [
    join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"), "bundle", "--target", target, "--bundles", "nsis",
    ...(command === "put" ? ["--no-binary-patching"] : []),
    "-c", JSON.stringify({ bundle: { createUpdaterArtifacts: false, windows: { signCommand } } }),
  ], { cwd: root, stdio: "inherit" });
  // NSIS doesn't always stop when the command fails for the uninstaller.
  for (const name of [APP, UNINSTALLER, ...PLUGINS]) if (!existsSync(join(dir, name))) throw new Error(`Tauri never asked to sign ${name}`);
}
