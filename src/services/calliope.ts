// Calliope, the story-to-video app the panel opens over the canvas: download, install,
// start. It lives here and not in the panel because the Comfy Registry flags node packs
// that install packages or start programs.
//
// Everything stays under <data dir>/calliope and nothing touches ComfyUI's Python. uv
// brings a Python of its own, so the steps are the same on every system:
//   uv-<version>/   the uv program
//   app-<commit>/   one version of Calliope and its packages; replaced by an update
//   data/, config.json   the user's films and settings; kept by an update

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { getComfyUIBaseUrl } from "../config.js";
import { logger } from "../utils/logger.js";
import { downloadFetch } from "./download-proxy.js";

export const CALLIOPE_VERSION = "1.8.0";
/** A commit on artokun/Calliope's panel-dist branch, made by its release-panel.sh. */
const CALLIOPE_COMMIT = "743ade021ec0a82ac193ba4664f1d05886d6ecc9";
const PORT = 8247;

const UV_VERSION = "0.14.0";
/** Release file and its SHA-256, by `${platform}-${arch}`. */
const UV_FILES: Record<string, [string, string]> = {
  "darwin-arm64": ["uv-aarch64-apple-darwin.tar.gz", "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1"],
  "darwin-x64": ["uv-x86_64-apple-darwin.tar.gz", "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45"],
  "linux-x64": ["uv-x86_64-unknown-linux-gnu.tar.gz", "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9"],
  "linux-arm64": ["uv-aarch64-unknown-linux-gnu.tar.gz", "8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef"],
  "win32-x64": ["uv-x86_64-pc-windows-msvc.zip", "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f"],
  "win32-arm64": ["uv-aarch64-pc-windows-msvc.zip", "8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404"],
};

export type CalliopeStep = "download" | "install" | "start";
export interface CalliopeStatus {
  version: string;
  address: string;
  installed: boolean;
  running: boolean;
  /** The step under way, or the one that failed when `error` is set. */
  step: CalliopeStep | null;
  error: string | null;
}

const windows = process.platform === "win32";
const root = () => join(process.env.COMFYUI_MCP_DATA_DIR?.trim() || join(homedir(), ".comfyui-mcp"), "calliope");
const appDir = () => join(root(), `app-${CALLIOPE_COMMIT.slice(0, 12)}`);
const readyFile = () => join(appDir(), ".ready");
const programs = () => join(appDir(), ".venv", windows ? "Scripts" : "bin");
const uvDir = () => join(root(), `uv-${UV_VERSION}`);

let step: CalliopeStep | null = null;
let error: string | null = null;
let work: Promise<void> | null = null;
let children: ChildProcess[] = [];
let port = PORT;
const address = () => `http://127.0.0.1:${port}`;

/** Whether a Calliope that works with the panel answers. The original has no host API. */
async function answers(): Promise<boolean> {
  try {
    const res = await fetch(`${address()}/api/host/tools`, { signal: AbortSignal.timeout(2000) });
    return res.ok && ((await res.json()) as { protocol?: number }).protocol === 1;
  } catch {
    return false;
  }
}

export async function calliopeStatus(): Promise<CalliopeStatus> {
  return {
    version: CALLIOPE_VERSION,
    address: address(),
    installed: existsSync(readyFile()),
    running: await answers(),
    step,
    error,
  };
}

/**
 * Begin installing (when needed) and starting Calliope, and return at once; the caller
 * follows calliopeStatus(). `install: false` starts an installed Calliope and does
 * nothing when there is none.
 */
export async function openCalliope({ install }: { install: boolean }): Promise<CalliopeStatus> {
  if (!work && (install || existsSync(readyFile()))) {
    error = null;
    step = existsSync(readyFile()) ? "start" : "download";
    work = (async () => {
      if (!existsSync(readyFile())) await installCalliope();
      step = "start";
      await startCalliope();
      step = null;
    })()
      .catch((err: unknown) => {
        error = err instanceof Error ? err.message : String(err);
        logger.warn(`[calliope] ${step} failed: ${error}`);
      })
      .finally(() => {
        work = null;
      });
  }
  return calliopeStatus();
}

/** All that Calliope and its installer get from our environment, in upper case. */
const PASSED_ON = new Set([
  ...["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TEMP", "TMP", "TZ", "LANG", "LANGUAGE"],
  // Windows programs don't start or find their folders without these.
  ...["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "OS", "USERNAME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"],
  ...["APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"],
  // Networks that need a proxy or a certificate of their own.
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"],
  ...["SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "UV_NATIVE_TLS", "UV_SYSTEM_CERTS"],
]);

/**
 * The environment for every program started here. Ours holds API keys and the console
 * token, and may hold another Python's settings, so only names on the list go through.
 */
export function calliopeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const passed = Object.entries(process.env).filter(([name]) => {
    const upper = name.toUpperCase(); // Windows says "Path"; proxies are often lower case
    return PASSED_ON.has(upper) || upper.startsWith("LC_");
  });
  return { ...Object.fromEntries(passed), ...extra };
}

/** Run a program to its end. A failure is thrown with the last lines it printed. */
function run(program: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: root(), env: env ?? calliopeEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-4000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(lastLines(output) || `${program} stopped with code ${code}`));
    });
  });
}

const lastLines = (text: string) => text.trim().split(/\r?\n/).slice(-6).join("\n");

async function download(url: string, file: string, sha256?: string): Promise<void> {
  const res = await downloadFetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status} for ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (sha256 && createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`${url} isn't the file it should be, so it wasn't used.`);
  }
  writeFileSync(file, bytes);
}

/** Windows' own tar reads zip files; one from Git may come first on PATH and doesn't. */
const tar = () => (windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar");

/** Download an archive and unpack it into a new `dir`. */
async function unpack(url: string, dir: string, { sha256, strip }: { sha256?: string; strip: boolean }): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const archive = `${dir}.download`;
  try {
    await download(url, archive, sha256);
    await run(tar(), ["-xf", archive, "-C", dir, ...(strip ? ["--strip-components=1"] : [])]);
  } finally {
    rmSync(archive, { force: true });
  }
}

async function installCalliope(): Promise<void> {
  step = "download";
  mkdirSync(root(), { recursive: true });
  const uv = join(uvDir(), windows ? "uv.exe" : "uv");
  if (!existsSync(uv)) {
    const file = UV_FILES[`${process.platform}-${process.arch}`];
    if (!file) throw new Error(`Calliope can't be installed on ${process.platform} ${process.arch}.`);
    await unpack(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${file[0]}`, uvDir(), {
      sha256: file[1],
      strip: !windows,
    });
  }
  await unpack(`https://codeload.github.com/artokun/Calliope/tar.gz/${CALLIOPE_COMMIT}`, appDir(), { strip: true });

  step = "install";
  const env = calliopeEnv({ UV_PYTHON_INSTALL_DIR: join(root(), "python"), UV_CACHE_DIR: join(root(), "cache") });
  const venv = join(appDir(), ".venv");
  await run(uv, ["venv", "--python", "3.12", "--python-preference", "only-managed", venv], env);
  await run(uv, ["pip", "install", "--python", venv, "-r", join(appDir(), "requirements.txt")], env);
  writeFileSync(readyFile(), CALLIOPE_COMMIT);

  for (const name of readdirSync(root())) {
    if (!/^app-[0-9a-f]{12}$/.test(name) || join(root(), name) === appDir()) continue;
    try {
      rmSync(join(root(), name), { recursive: true, force: true });
    } catch {
      /* an old version still in use; the next update removes it */
    }
  }
}

function portIsFree(candidate: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port: candidate, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** `first` or the next free port: it may be taken, even by the user's own Calliope. */
async function freePort(first: number): Promise<number> {
  for (let candidate = first; candidate < first + 40; candidate++) {
    if (await portIsFree(candidate)) return candidate;
  }
  throw new Error(`No free port between ${first} and ${first + 39}.`);
}

/**
 * Point Calliope at this ComfyUI. Its settings file wins over the environment, so an
 * address we wrote is brought up to date there, and one the user chose is left alone.
 */
export function writeCalliopeConfig(dir: string, addresses: { comfyui_base_url: string; comfy_api_base_url: string }): void {
  const file = join(dir, "config.json");
  const ours = join(dir, "addresses.json");
  const read = (path: string): Record<string, unknown> =>
    existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
  const config = read(file);
  const before = read(ours);
  config.data_dir ??= join(dir, "data");
  for (const [key, value] of Object.entries(addresses)) {
    if (config[key] === undefined || config[key] === before[key]) config[key] = value;
  }
  writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  writeFileSync(ours, JSON.stringify(addresses));
}

async function startCalliope(): Promise<void> {
  if (await answers()) return;
  stopCalliope();
  port = await freePort(PORT);
  const proxyPort = await freePort(8189); // Calliope renders through comfy-api-proxy
  const comfyui = getComfyUIBaseUrl();
  writeCalliopeConfig(root(), { comfyui_base_url: comfyui, comfy_api_base_url: `http://127.0.0.1:${proxyPort}` });

  const log = join(root(), "calliope.log");
  const out = openSync(log, "w");
  const launch = (program: string, args: string[], cwd: string, env?: Record<string, string>) => {
    const child = spawn(join(programs(), windows ? `${program}.exe` : program), args, {
      cwd,
      env: calliopeEnv(env),
      windowsHide: true,
      stdio: ["ignore", out, out],
    });
    child.on("error", (err) => logger.warn(`[calliope] ${program}: ${err.message}`));
    children.push(child);
    return child;
  };
  try {
    launch("comfy-api-proxy", ["run", "--comfyui", comfyui, "--port", String(proxyPort), "--state-dir", join(root(), "proxy")], root());
    const app = launch(
      "python",
      ["-m", "calliope.main", "--host", "127.0.0.1", "--port", String(port)],
      join(appDir(), "calliope-backend", "src"),
      { CALLIOPE_CONFIG_FILE: join(root(), "config.json"), PYTHONUNBUFFERED: "1" },
    );
    process.off("exit", stopCalliope);
    process.once("exit", stopCalliope);
    let ended = false;
    app.once("exit", () => (ended = true));
    app.once("error", () => (ended = true));
    for (let waited = 0; waited < 90_000; waited += 500) {
      if (await answers()) return;
      if (ended) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } finally {
    closeSync(out);
  }
  stopCalliope();
  throw new Error(lastLines(readFileSync(log, "utf8")) || "Calliope didn't start.");
}

/** Stop the Calliope this process started. */
export function stopCalliope(): void {
  for (const child of children) child.kill();
  children = [];
}
