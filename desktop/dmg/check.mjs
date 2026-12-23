// Opens a finished .dmg and stops the build unless its window is laid out as planned:
//   node dmg/check.mjs <.dmg>
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (command, args, input) => execFileSync(command, args, { encoding: "utf8", input });
const problems = [];
const expect = (what, found, wanted) => {
  console.log(`${what}: ${found}`);
  if (String(found) !== String(wanted)) problems.push(`${what} is ${found}, expected ${wanted}`);
};

/** Like in make.sh: "Resource busy" passes, and a finished build shouldn't fail on it. */
const again = (...command) => {
  for (const wait of [5, 10, 20, 40]) {
    try { return run(...command); } catch { run("sleep", [String(wait)]); }
  }
  return run(...command);
};

const mount = mkdtempSync(join(tmpdir(), "dmg-"));
again("hdiutil", ["attach", "-quiet", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, process.argv[2]]);
try {
  const store = readFileSync(join(mount, ".DS_Store"));
  /** One setting: the item's name, the setting's name and "blob", the length, then the value. */
  const setting = (item, name) => {
    const key = Buffer.concat([Buffer.from(item, "utf16le").swap16(), Buffer.from(`${name}blob`)]);
    const at = store.indexOf(key) + key.length;
    if (at < key.length) throw new Error(`No ${name} for ${item} in .DS_Store`);
    return store.subarray(at + 4, at + 4 + store.readUInt32BE(at));
  };
  const value = (plist, key) => run("plutil", ["-extract", key, "raw", "-o", "-", "-"], plist).trim();
  const position = (item) => { const at = setting(item, "Iloc"); return `${at.readUInt32BE(0)},${at.readUInt32BE(4)}`; };

  const frame = setting(".", "bwsp");
  expect("Window", value(frame, "WindowBounds").replace(/^{{.*?}, /, "").replace("}}", "}"), "{660, 400}");
  for (const bar of ["ShowToolbar", "ShowSidebar", "ShowStatusBar", "ShowPathbar"]) expect(bar, value(frame, bar), false);

  const view = setting(".", "icvp");
  expect("Background is a picture", value(view, "backgroundType"), 2);
  const alias = Buffer.from(value(view, "backgroundImageAlias"), "base64").toString("latin1");
  expect("Background file", alias.includes("ComfyUI MCP") && alias.includes(".background.tiff"), true);
  expect("Icon size", Number(value(view, "iconSize")), 112);
  const sizes = run("tiffutil", ["-info", join(mount, ".background.tiff")]).match(/Image Width: \d+ Image Length: \d+/g);
  expect("Background sizes", sizes, "Image Width: 660 Image Length: 400,Image Width: 1320 Image Length: 800");

  // Finder finds the picture by the volume's name too.
  expect("Volume name", run("diskutil", ["info", mount]).match(/Volume Name: +(.*)/)?.[1], "ComfyUI MCP");
  expect("Volume icon", run("xattr", ["-px", "com.apple.FinderInfo", mount]).replace(/\s/g, "").slice(16, 20), "0400");
  expect("App position", position("ComfyUI MCP.app"), "165,168");
  expect("Applications position", position("Applications"), "495,168");
  expect("App is there", lstatSync(join(mount, "ComfyUI MCP.app")).isDirectory(), true);
  expect("Applications link", readlinkSync(join(mount, "Applications")), "/Applications");
} finally {
  // A disk that stays is no fault of the .dmg, and mustn't hide one.
  try {
    again("hdiutil", ["detach", "-quiet", "-force", mount]);
    rmdirSync(mount);
  } catch (e) { console.log(`::warning::${e.message}`); }
}
if (problems.length) {
  for (const p of problems) console.log(`::error::${p}`);
  process.exit(1);
}
