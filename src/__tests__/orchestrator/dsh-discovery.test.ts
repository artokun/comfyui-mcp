import { describe, it, expect, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  realpathSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverDsh } from "../../orchestrator/dsh-discovery.js";
import { allBackendReadiness } from "../../orchestrator/backend-readiness.js";
import { dshEnvironment } from "../../orchestrator/dsh-transport.js";
const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dsh-discovery-"));
  roots.push(root);
  return root;
}
function put(path: string, text = "") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
describe("DSH discovery", () => {
  it("offers a configured CLI without automatically picking a provider or launching it", () => {
    const home = fixture();
    const bin = join(home, "test.js");
    put(bin, "throw new Error('must never execute')");
    vi.stubEnv("COMFYUI_MCP_DSH_BIN", bin);
    vi.stubEnv("COMFYUI_MCP_DSH_HOME", home);
    expect(allBackendReadiness(["dsh"], { home }).backends).toEqual([
      { backend: "dsh", cli: true, auth: null, ready: true, available: false },
    ]);
  });
  it("keeps tool credentials and elevated permissions out of the DSH child", () => {
    const base = {
      COMFYUI_MCP_DSH_BIN: "private",
      COMFYUI_MCP_BRIDGE_TOKEN: "private",
      DSH_BRIDGE_TOKEN: "private",
      DSH_HOME: "old",
      DSH_PERMISSION_MODE: "danger-full-access",
      DSH_TELEMETRY_DISABLED: "",
      CUSTOM_PROVIDER_KEY: "test",
    };
    const env = dshEnvironment("chosen", base);
    expect(env).toEqual({
      DSH_HOME: "chosen",
      DSH_PERMISSION_MODE: "read-only",
      DSH_TELEMETRY_DISABLED: "1",
      CUSTOM_PROVIDER_KEY: "test",
    });
    expect(base.DSH_HOME).toBe("old");
    expect(
      dshEnvironment("home", { DSH_PERMISSION_MODE: "workspace-write" })
        .DSH_PERMISSION_MODE,
    ).toBe("workspace-write");
  });
  it("prefers an explicit JS CLI and preserves paths with spaces", () => {
    const root = fixture();
    const bin = join(root, "portable DSH", "bin.js");
    put(bin);
    expect(
      discoverDsh({
        env: { COMFYUI_MCP_DSH_BIN: bin, COMFYUI_MCP_DSH_HOME: root },
        node: "node",
        home: root,
      })?.args,
    ).toEqual([bin]);
  });
  it("does not silently fall through an invalid configured CLI", () => {
    expect(() =>
      discoverDsh({ env: { COMFYUI_MCP_DSH_BIN: join(fixture(), "missing") } }),
    ).toThrow(/Configured DSH/);
  });
  function install(dir: string) {
    const root = join(dir, "node_modules/@deepseek-ai/dsh");
    put(
      join(root, "package.json"),
      JSON.stringify({
        name: "@deepseek-ai/dsh",
        bin: { dsh: "./lib/bin.js" },
      }),
    );
    const script = join(root, "lib/bin.js");
    put(script);
    return script;
  }
  it("never runs an arbitrary shell shim, a relative path or a relative home", () => {
    const root = fixture();
    const shim = join(root, "dsh.cmd");
    put(shim);
    for (const bin of ["dsh", "./dsh.js", shim]) {
      expect(() => discoverDsh({ env: { COMFYUI_MCP_DSH_BIN: bin } })).toThrow(
        /Configured DSH/,
      );
    }
    expect(() => discoverDsh({ env: { DSH_HOME: "./data" } })).toThrow(
      /absolute/,
    );
    expect(
      discoverDsh({ env: { PATH: root }, home: root, platform: "win32" }),
    ).toBeNull();
  });
  it.skipIf(process.platform === "win32")(
    "recognizes the official npm link and skips other dsh programs",
    () => {
      const root = fixture();
      const first = join(root, "distributed-shell");
      put(join(first, "dsh"));
      const script = install(root);
      symlinkSync(script, join(root, "dsh"));
      expect(
        discoverDsh({ env: { PATH: first + ":" + root }, home: root }),
      ).toEqual({
        command: process.execPath,
        args: [realpathSync(script)],
        home: join(root, ".dsh"),
        source: "path",
      });
    },
  );
  it("finds a Windows npm shim without invoking a shell or consulting profiles", () => {
    const root = fixture();
    put(join(root, "dsh.cmd"));
    const script = install(root);
    const home = join(root, "private profile");
    put(join(home, "profiles/acp/package.json"), "invalid profile");
    const found = discoverDsh({
      env: { PATH: root, DSH_HOME: home },
      home: root,
      platform: "win32",
      node: process.execPath,
    });
    expect(found).toEqual({
      command: process.execPath,
      args: [realpathSync(script)],
      home,
      source: "path",
    });
  });
  it("supports a Windows global install outside PATH", () => {
    const root = fixture();
    const script = install(join(root, "npm"));
    const found = discoverDsh({ env: { APPDATA: root }, platform: "win32" });
    expect(found?.args).toEqual([realpathSync(script)]);
  });
});
