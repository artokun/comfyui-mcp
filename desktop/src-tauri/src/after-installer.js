// Windows: brings the app back when its update installer is stopped halfway, for example
// by antivirus. The app has closed by then and its files may be cut short, so nothing in
// it can do this. It runs from the copy of the app made just before, and starts before the
// installer, which closes the app within moments. The app then leaves the installer's
// process id in a file.
//   node after-installer.js <process id file> <version> <product> <app folder> <copy> <exe> <marker>
const { execFileSync, spawn } = require("node:child_process");
const { cpSync, existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const [pidFile, version, product, app, copy, exe, marker] = process.argv.slice(2);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const installer = () => { try { return Number(readFileSync(pidFile, "utf8")) || null; } catch { return null; } };
// The installer records the version after it has written every file.
const complete = () => {
  try {
    const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${product}`;
    const out = execFileSync("reg", ["query", key, "/v", "DisplayVersion"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    return out.trim().split(/\s+/).pop() === version;
  } catch { return false; }
};

(async () => {
  // Without a process id the installer never started, and the app deals with that itself.
  for (let i = 0; i < 100 && !installer(); i++) await wait(100);
  const pid = installer();
  if (!pid) return;
  while (running(pid)) await wait(300);
  // The app removes the marker as soon as it starts, or if it saw the installer fail itself.
  for (let i = 0; i < 10 && existsSync(marker); i++) await wait(500);
  if (!existsSync(marker)) return;
  if (!complete()) {
    for (let tries = 0; ; tries++) {
      try { cpSync(copy, app, { recursive: true, force: true }); break; } catch (e) { if (tries === 5) throw e; await wait(1000); }
    }
  }
  spawn(join(app, exe), [], { cwd: app, detached: true, stdio: "ignore" }).on("error", () => {}).unref();
})();
