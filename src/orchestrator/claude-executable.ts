import { accessSync, constants, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { compareSemver } from "../services/self-update.js";

// Claude Code gates the account catalog by CLI version. Its native installer
// points ~/.local/bin/claude at a versioned file, which on macOS can itself
// link into an app bundle. Never run an arbitrary PATH entry to check versions.
export function newerNativeClaude(home = homedir(), sdkEntry?: string): string | undefined {
  try {
    const bin = join(home, ".local", "bin", "claude");
    const versions = join(home, ".local", "share", "claude", "versions");
    const candidate = resolve(dirname(bin), readlinkSync(bin));
    const version = basename(candidate);
    if (dirname(candidate) !== versions || !/^\d+\.\d+\.\d+$/.test(version)) return;

    const sdk = sdkEntry ?? createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
    const { claudeCodeVersion } = JSON.parse(readFileSync(join(dirname(sdk), "package.json"), "utf8"));
    if (typeof claudeCodeVersion !== "string" || compareSemver(version, claudeCodeVersion) <= 0) return;

    const executable = realpathSync(candidate);
    if (!executable.startsWith(realpathSync(versions) + sep) || !statSync(executable).isFile()) return;
    accessSync(executable, constants.X_OK);
    return executable;
  } catch {
    return; // No known, complete newer install. Use the SDK's bundled executable.
  }
}
