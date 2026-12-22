import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newerNativeClaude } from "../../orchestrator/claude-executable.js";

describe.skipIf(process.platform === "win32")("Claude native installer", () => {
  let home: string, bin: string, versions: string, sdk: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "claude-version-"));
    versions = join(home, ".local", "share", "claude", "versions");
    bin = join(home, ".local", "bin", "claude");
    sdk = join(home, "sdk.mjs");
    mkdirSync(versions, { recursive: true });
    mkdirSync(join(home, ".local", "bin"));
    writeFileSync(join(home, "package.json"), JSON.stringify({ claudeCodeVersion: "2.1.353" }));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("picks up a newer stable CLI through the installer's app bundle link", () => {
    expect(newerNativeClaude(home, sdk)).toBeUndefined();
    const native = join(versions, "bundles", "claude");
    mkdirSync(join(versions, "bundles"));
    writeFileSync(native, "", { mode: 0o755 });
    symlinkSync("bundles/claude", join(versions, "2.1.354"));
    symlinkSync(join(versions, "2.1.354"), bin);
    expect(newerNativeClaude(home, sdk)).toBe(realpathSync(native));
    chmodSync(native, 0o644);
    expect(newerNativeClaude(home, sdk)).toBeUndefined();
  });

  it.each(["2.1.353", "2.1.99", "2.1.355-beta.1", "current"])("keeps the bundled CLI for %s", (v) => {
    const target = join(versions, v);
    writeFileSync(target, "", { mode: 0o755 });
    symlinkSync(target, bin);
    expect(newerNativeClaude(home, sdk)).toBeUndefined();
  });

  it("ignores broken installs and links outside the install directory", () => {
    const target = join(versions, "2.1.354");
    symlinkSync(target, bin);
    expect(newerNativeClaude(home, sdk)).toBeUndefined();
    writeFileSync(sdk, "", { mode: 0o755 });
    symlinkSync(sdk, target);
    expect(newerNativeClaude(home, sdk)).toBeUndefined();
  });
});
