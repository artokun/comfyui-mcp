// `connect <comfyui-url>` left the orchestrator's own config in LOCAL mode.
//
// config.ts resolves its target once, when the module is first evaluated, from
// `--comfyui-url` or COMFYUI_URL. `connect` takes the URL as a positional argument,
// and boot.ts exported it to COMFYUI_URL only after its static imports — config.ts
// among them — had already run. So the agents' MCP children (which inherit the
// env) drove the remote ComfyUI, while everything the orchestrator does in-process
// still read "local, 127.0.0.1:8188, COMFYUI_PATH auto-detected":
//
//   - the panel sync on every hello inspected THIS machine's custom_nodes and
//     pushed its verdict into the chat of a panel served by the remote;
//   - direct (no-agent-turn) tool calls from the panel resolved paths and the
//     ComfyUI client against this machine.
//
// The hello retarget did not rescue it: it only fires when the panel's URL differs
// from the orchestrator's own `comfyuiUrl`, which `connect` had already set.
//
// The module state is exercised for real below. boot.ts is a program that seizes
// stdio and cannot be imported, so its one wiring line is checked as text.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OLD_ENV = process.env;
const OLD_ARGV = process.argv;
const REMOTE = "https://comfy.example.com:8443";

/** Evaluate config.ts the way `connect <url>` does: nothing names the target yet. */
async function importConfigBeforeUrlIsKnown() {
  const mod = await import("../config.js");
  expect(mod.isLocalMode()).toBe(true);
  return mod;
}

describe("connect <url> targets the orchestrator's own config", () => {
  let sandbox: string;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...OLD_ENV };
    // A loopback/LAN retarget is persisted as the "local" target — keep that out of
    // the real ~/.comfyui-mcp.
    sandbox = mkdtempSync(join(tmpdir(), "connect-url-target-"));
    process.env.COMFYUI_MCP_LOCAL_TARGET_FILE = join(sandbox, "local-target.json");
    process.argv = ["node", "comfyui-mcp", "connect", REMOTE];
    // "" rather than delete: dotenv will not override a value that is already set.
    process.env.COMFYUI_API_KEY = "";
    process.env.COMFYUI_URL = "";
    process.env.COMFYUI_PATH = "";
    process.env.COMFYUI_CODE_PATH = "";
    process.env.COMFYUI_HOST = "127.0.0.1";
    process.env.COMFYUI_PORT = "8188"; // skip the port probe
    process.env.COMFYUI_MCP_FORCE_REMOTE = "";
  });

  afterEach(() => {
    process.env = OLD_ENV;
    process.argv = OLD_ARGV;
    vi.restoreAllMocks();
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("exporting COMFYUI_URL after config has loaded does not retarget it", async () => {
    // The defect, pinned: this is all boot.ts used to do.
    const mod = await importConfigBeforeUrlIsKnown();
    process.env.COMFYUI_URL = REMOTE;
    expect(mod.isLocalMode()).toBe(true);
    expect(mod.getComfyUIBaseUrl()).toBe("http://127.0.0.1:8188");
  });

  it("applyConnectUrl puts a remote URL's config in remote mode", async () => {
    const mod = await importConfigBeforeUrlIsKnown();

    expect(mod.applyConnectUrl(REMOTE)).toBe(true);

    expect(mod.isRemoteMode()).toBe(true);
    expect(mod.isLocalMode()).toBe(false);
    expect(mod.getComfyUIBaseUrl()).toBe(REMOTE);
    // A remote target has no local filesystem: local-FS tools must refuse, and the
    // panel sync must answer "not applicable" instead of describing this machine.
    expect(mod.config.comfyuiPath).toBeUndefined();
    // The MCP children inherit the env, as before.
    expect(process.env.COMFYUI_URL).toBe(REMOTE);
  });

  it("applyConnectUrl follows a loopback URL to its port and stays local", async () => {
    // Same defect, quieter face: `connect http://127.0.0.1:8190` drove the tab on
    // 8190 while in-process calls went to the default port.
    const mod = await importConfigBeforeUrlIsKnown();

    expect(mod.applyConnectUrl("http://127.0.0.1:8190")).toBe(true);

    expect(mod.isLocalMode()).toBe(true);
    expect(mod.getComfyUIBaseUrl()).toBe("http://127.0.0.1:8190");
  });

  it("a malformed URL changes nothing and says so", async () => {
    const mod = await importConfigBeforeUrlIsKnown();
    expect(mod.applyConnectUrl("not a url")).toBe(false);
    expect(mod.isLocalMode()).toBe(true);
    expect(mod.getComfyUIBaseUrl()).toBe("http://127.0.0.1:8188");
    expect(process.env.COMFYUI_URL).toBe("");
  });

  it("a remote connect target makes the panel sync not applicable", async () => {
    const mod = await importConfigBeforeUrlIsKnown();
    mod.applyConnectUrl(REMOTE);
    const { detectPanelInstall } = await import("../services/panel-installer.js");
    // The real deps: `isLocalMode` and `comfyuiPath` are read from the config above.
    const detection = await detectPanelInstall();
    expect(detection.applicable).toBe(false);
    expect(detection.isDevSymlink).toBe(false);
  });
});

describe("boot.ts wires the connect URL through applyConnectUrl", () => {
  const bootSrc = readFileSync(new URL("../boot.ts", import.meta.url), "utf-8");

  it("applies the URL to config, not only to the environment", () => {
    expect(bootSrc).toMatch(/applyConnectUrl\(cli\.comfyuiUrl\)/);
    expect(bootSrc).not.toMatch(/process\.env\.COMFYUI_URL\s*=\s*cli\.comfyuiUrl/);
  });

  it("does so before the orchestrator is loaded", () => {
    const applyAt = bootSrc.indexOf("applyConnectUrl(cli.comfyuiUrl)");
    const orchestratorAt = bootSrc.indexOf('await import("./orchestrator/index.js")');
    expect(applyAt).toBeGreaterThan(-1);
    expect(orchestratorAt).toBeGreaterThan(applyAt);
  });
});
