// #2045 — WinGet's versioned Node dir (`node-vX.Y.Z-win-x64`) is deleted on
// update while a live Codex app-server still points at
// `...\codex-code-mode-host.exe` there. These tests drive the shipped path
// helpers: resolve the host from the active package, skip a gone WinGet path,
// and keep a stable copy when the dest is locked.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  codeModeHostPathFromError,
  ensureStableCodexVendor,
  globalNpmModules,
  isVolatileCodexPackagePath,
  newerGlobalCodex,
  resolveCodexCodeModeHostPath,
  resolveCodexLaunchBin,
} from "../../orchestrator/codex-backend.js";

const WINGET_HOST =
  "C:\\Users\\x\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.LTS_8wekyb3d8bbwe\\node-v24.19.0-win-x64\\node_modules\\comfyui-mcp\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex-code-mode-host.exe";

const NVM_HOST =
  "C:\\Users\\x\\AppData\\Roaming\\nvm\\v22.22.3\\node_modules\\comfyui-mcp\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex-code-mode-host.exe";

describe("codeModeHostPathFromError (#2045)", () => {
  it("pulls the executable path out of the reporter's spawn error", () => {
    const message =
      `failed to spawn code-mode host ${WINGET_HOST}: The system cannot find the path specified. (os error 3)`;
    expect(codeModeHostPathFromError(message)).toBe(WINGET_HOST);
  });
});

describe("isVolatileCodexPackagePath (#2045)", () => {
  it("matches the reporter's WinGet node-v* package dir", () => {
    expect(isVolatileCodexPackagePath(WINGET_HOST)).toBe(true);
  });

  it("matches the #1929 nvm-windows package dir", () => {
    expect(isVolatileCodexPackagePath(NVM_HOST)).toBe(true);
  });

  it("does not match a stable user-data vendor copy", () => {
    expect(isVolatileCodexPackagePath("C:\\Users\\x\\.comfyui-mcp\\codex-vendor\\codex.exe")).toBe(
      false,
    );
  });
});

describe("resolveCodexCodeModeHostPath (#2045)", () => {
  it("returns the host next to the active platform package", () => {
    const pkgJson =
      "C:\\app\\node_modules\\@openai\\codex-win32-x64\\package.json";
    const host = resolveCodexCodeModeHostPath({
      platform: "win32",
      arch: "x64",
      resolve: (id) => {
        expect(id).toBe("@openai/codex-win32-x64/package.json");
        return pkgJson;
      },
      existsSync: (p) => p.endsWith("codex-code-mode-host.exe"),
    });
    expect(host).toBe(
      path.join(
        path.dirname(pkgJson),
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex-code-mode-host.exe",
      ),
    );
  });

  it("returns null when the WinGet package path is gone", () => {
    const host = resolveCodexCodeModeHostPath({
      platform: "win32",
      arch: "x64",
      resolve: () =>
        path.join(
          path.dirname(WINGET_HOST),
          "..",
          "..",
          "..",
          "package.json",
        ),
      existsSync: () => false,
    });
    expect(host).toBeNull();
  });
});

describe("ensureStableCodexVendor (#2045)", () => {
  const destDir = "C:\\stable-vendor";
  const destHost = path.join(destDir, "codex-code-mode-host.exe");
  const destExe = path.join(destDir, "codex.exe");
  const srcExe = path.join(path.dirname(WINGET_HOST), "codex.exe");

  it("copies the vendor pair out of a live WinGet dir", () => {
    const present = new Set([WINGET_HOST, srcExe]);
    const copied: Array<[string, string]> = [];
    const host = ensureStableCodexVendor(WINGET_HOST, {
      destDir,
      existsSync: (p) => present.has(p),
      mkdirSync: () => undefined,
      copyFileSync: (src, dest) => {
        copied.push([src, dest]);
        present.add(dest);
      },
    });
    expect(host).toBe(destHost);
    expect(copied).toEqual([
      [srcExe, destExe],
      [WINGET_HOST, destHost],
    ]);
  });

  it("reuses the stable host when the WinGet src path is gone", () => {
    const present = new Set([destHost, destExe]);
    const host = ensureStableCodexVendor(WINGET_HOST, {
      destDir,
      existsSync: (p) => present.has(p),
      mkdirSync: () => {
        throw new Error("should not mkdir");
      },
      copyFileSync: () => {
        throw new Error("should not copy");
      },
    });
    expect(host).toBe(destHost);
  });

  it("keeps the dest copy when replacement hits a sharing violation", () => {
    const present = new Set([WINGET_HOST, srcExe, destHost, destExe]);
    const host = ensureStableCodexVendor(WINGET_HOST, {
      destDir,
      existsSync: (p) => present.has(p),
      mkdirSync: () => undefined,
      copyFileSync: () => {
        const err = new Error(
          "The process cannot access the file because it is being used by another process. (os error 32)",
        );
        throw err;
      },
    });
    expect(host).toBe(destHost);
  });
});

// Exercise real npm package resolution in a private prefix. None of these
// launchers should ever execute to determine their version.
function cliFixture(version = "0.180.0", layout: "nested" | "sibling" | "ancestor" = "nested") {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "cmcp-codex-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  function stub(file: string, pkgVersion?: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, pkgVersion
      ? JSON.stringify({ name: "@openai/codex", version: pkgVersion })
      : "throw new Error('launcher executed')", { mode: 0o755 });
    return file;
  }
  const bundled = stub(path.join(dir, "bundled", "package.json"), "0.175.0");
  const modules = path.join(dir, "lib", "node_modules");
  const root = path.join(modules, "@openai", "codex");
  const manifest = stub(path.join(root, "package.json"), version);
  const js = stub(path.join(root, "bin", "codex.js"));
  const platform = `${process.platform}-${process.arch}`;
  const parent = { nested: path.join(root, "node_modules"), sibling: modules, ancestor: path.join(dir, "node_modules") };
  const native = stub(path.join(parent[layout], "@openai", `codex-${platform}`, "package.json"), `${version}-${platform}`);
  const host = stub(resolveCodexCodeModeHostPath({ resolve: () => native, existsSync: () => true })!);
  const exe = stub(path.join(path.dirname(host), process.platform === "win32" ? "codex.exe" : "codex"));
  const probe = () => newerGlobalCodex(bundled, modules);
  return { manifest, js, host, exe, native, probe };
}

describe.skipIf(process.platform === "win32")("globalNpmModules", () => {
  it.each([
    ["/opt/homebrew/Cellar/node/25.2.1/bin/node", "/opt/homebrew/lib/node_modules"],
    ["/usr/local/Cellar/node@22/22.22.0/bin/node", "/usr/local/lib/node_modules"],
    ["/Users/x/.nvm/versions/node/v24.14.0/bin/node", "/Users/x/.nvm/versions/node/v24.14.0/lib/node_modules"],
    ["/usr/bin/node", "/usr/lib/node_modules"],
  ])("finds the npm directory for %s", (node, modules) => {
    expect(globalNpmModules(node)).toBe(modules);
  });
});

describe("newerGlobalCodex", () => {
  it.each(["nested", "sibling"] as const)("uses a newer complete npm CLI with a %s native package", (layout) => {
    const { probe, host, js } = cliFixture("0.180.0", layout);
    expect(probe()).toEqual({ js, host, version: "0.180.0" });
    expect(resolveCodexLaunchBin({ newerGlobal: probe, ensureStable: () => null, resolveJs: () => "bundled.js" })).toBe(js);
  });

  it("does not borrow a native package from outside the npm prefix", () => {
    expect(cliFixture("0.180.0", "ancestor").probe()).toBeUndefined();
  });

  it.each(["0.99.0", "0.175.0", "0.180.0-alpha.1"])("keeps the bundle over global %s", (version) => {
    const { probe } = cliFixture(version);
    expect(probe()).toBeUndefined();
    expect(resolveCodexLaunchBin({
      newerGlobal: probe, resolveHost: () => null, resolveJs: () => "bundled.js", existsSync: () => true,
    })).toBe("bundled.js");
  });

  it.each(["manifest", "js", "host", "exe", "native"] as const)("ignores a missing %s", (file) => {
    const cli = cliFixture();
    rmSync(cli[file]);
    expect(cli.probe()).toBeUndefined();
  });

  it("rejects a mismatched native version", () => {
    const { native, probe } = cliFixture();
    writeFileSync(native, JSON.stringify({ name: "@openai/codex", version: `0.160.0-${process.platform}-${process.arch}` }));
    expect(probe()).toBeUndefined();
  });

  it("ignores malformed package metadata", () => {
    const { manifest, probe } = cliFixture();
    writeFileSync(manifest, "{");
    expect(probe()).toBeUndefined();
  });
});

describe("resolveCodexLaunchBin (#2045)", () => {
  it("stabilizes the newer global vendor pair when it lives under nvm", () => {
    const stable = path.join("stable", "codex-code-mode-host.exe");
    expect(resolveCodexLaunchBin({
      newerGlobal: () => ({ js: "global.js", host: NVM_HOST, version: "0.180.0" }),
      resolveHost: () => WINGET_HOST,
      ensureStable: (host) => host === NVM_HOST ? stable : null,
      existsSync: () => true,
    })).toBe(path.join("stable", "codex.exe"));
  });

  it("retains PATH fallback when no npm launcher exists", () => {
    expect(resolveCodexLaunchBin({
      newerGlobal: () => undefined, resolveHost: () => null, resolveJs: () => "missing.js", existsSync: () => false,
    })).toBe("codex");
  });

  it("spawns the stable vendor exe for a volatile WinGet host", () => {
    const destDir = "C:\\stable-vendor";
    const destHost = path.join(destDir, "codex-code-mode-host.exe");
    const destExe = path.join(destDir, "codex.exe");
    const bin = resolveCodexLaunchBin({
      newerGlobal: () => undefined,
      resolveHost: () => WINGET_HOST,
      existsSync: (p) => p === destExe || p === destHost || p === WINGET_HOST,
      ensureStable: () => destHost,
      resolveJs: () => {
        throw new Error("JS launcher must not be used for a volatile host");
      },
    });
    expect(bin).toBe(destExe);
  });

  it("falls through to the JS launcher when the host is not a volatile path", () => {
    const js = "C:\\app\\node_modules\\@openai\\codex\\bin\\codex.js";
    const bin = resolveCodexLaunchBin({
      newerGlobal: () => undefined,
      resolveHost: () =>
        "C:\\app\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex-code-mode-host.exe",
      existsSync: (p) => p === js,
      resolveJs: () => js,
      ensureStable: () => {
        throw new Error("must not copy a non-volatile package");
      },
    });
    expect(bin).toBe(js);
  });
});
