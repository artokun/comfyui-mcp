import { realpathSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export interface DshInstallation {
  command: string;
  args: string[];
  home: string;
  source: "configured" | "path" | "standard";
}

interface DiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  node?: string;
}

function file(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// There is also an unrelated Unix distributed shell called dsh. Only auto-discover
// the npm CLI. A customized launcher is an explicit host administrator choice.
function packageEntry(candidate: string): string | undefined {
  try {
    const entry = realpathSync(candidate);
    if (!file(entry)) return;
    const root = dirname(dirname(entry));
    if (entry !== join(root, "lib", "bin.js")) return;
    const manifest = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    );
    if (
      manifest.name === "@deepseek-ai/dsh" &&
      /^(?:\.\/)?lib\/bin\.js$/.test(manifest.bin?.dsh)
    )
      return entry;
  } catch {
    /* Stale npm link or a different program. */
  }
}

function npmEntry(dir: string): string | undefined {
  // Windows npm shims must not be run through cmd.exe. Resolve their adjacent
  // package directly, including local node_modules/.bin installations.
  return (
    packageEntry(join(dir, "node_modules/@deepseek-ai/dsh/lib/bin.js")) ??
    packageEntry(join(dir, "../@deepseek-ai/dsh/lib/bin.js"))
  );
}

/** Host-only, read-only discovery. DSH manages its own profile and credentials. */
export function discoverDsh(
  options: DiscoveryOptions = {},
): DshInstallation | null {
  const env = options.env ?? process.env;
  const base = options.home ?? homedir();
  const home = env.COMFYUI_MCP_DSH_HOME || env.DSH_HOME || join(base, ".dsh");
  if (!isAbsolute(home))
    throw new Error("DSH home must be an absolute directory");
  const win = (options.platform ?? process.platform) === "win32";
  const js = (
    path: string,
    source: DshInstallation["source"],
  ): DshInstallation => ({
    command: options.node ?? process.execPath,
    args: [path],
    home,
    source,
  });
  const configured = env.COMFYUI_MCP_DSH_BIN;
  if (configured) {
    if (isAbsolute(configured) && file(configured)) {
      if (/\.[cm]?js$/i.test(configured)) return js(configured, "configured");
      if (/\.(?:cmd|bat|ps1)$/i.test(configured)) {
        const entry = npmEntry(dirname(configured));
        if (entry) return js(entry, "configured");
      } else if (!win || /\.exe$/i.test(configured)) {
        return { command: configured, args: [], home, source: "configured" };
      }
    }
    throw new Error(
      "Configured DSH CLI must be an existing absolute executable or JavaScript entry",
    );
  }
  const path = env.PATH ?? env.Path ?? "";
  for (const dir of path.split(win ? ";" : delimiter)) {
    if (!isAbsolute(dir)) continue;
    const entry = win
      ? file(join(dir, "dsh.cmd")) && npmEntry(dir)
      : packageEntry(join(dir, "dsh"));
    if (entry) return js(entry, "path");
  }
  const prefixes = win
    ? [env.APPDATA && join(env.APPDATA, "npm")]
    : [
        join(dirname(process.execPath), "../lib"),
        join(base, ".local/lib"),
        "/opt/homebrew/lib",
        "/usr/local/lib",
        "/usr/lib",
      ];
  for (const prefix of prefixes) {
    if (!prefix || !isAbsolute(prefix)) continue;
    const entry = packageEntry(
      join(prefix, "node_modules/@deepseek-ai/dsh/lib/bin.js"),
    );
    if (entry) return js(entry, "standard");
  }
  return null;
}
