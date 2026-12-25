// Which key or login goes to which address (services/credential-addresses.ts and its callers).
import { spawnSync } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ADDRESS_FORMS from "../fixtures/address-forms.json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { objectInfoAuthError } from "../../comfyui/client.js";
import { classifyNonJson, NonJsonResponseError } from "../../comfyui/json-guard.js";
import { explainManagerAuthenticationRequired } from "../../services/node-management.js";
import { comfyuiFetch } from "../../comfyui/fetch.js";
import { applyConnectUrl, configuredComfyuiLogin, getComfyUIAuthHeaders, getComfyUIBaseUrl, isOwnHostAddress, setComfyuiTarget } from "../../config.js";
import { unmarkFileDerived } from "../../env-file.js";
import { allBackendReadiness } from "../../orchestrator/backend-readiness.js";
import { OllamaBackend } from "../../orchestrator/ollama-backend.js";
import {
  COMFYUI_LOGIN,
  COMFYUI_PAIRING,
  comfyuiStartEnv,
  confirmAddress,
  credentialAddressesPath,
  forgetAddresses,
  mayCarry,
  noteComfyuiStart,
  noteOwnPods,
  onCredentialEntered,
  onLoginHeldAtRedirect,
  resetCredentialAddressesForTests,
  setOwnAddressCheck,
  type AddressedCredential,
} from "../../services/credential-addresses.js";
import { probeOk } from "../../orchestrator/probe-ok.js";
import { loginHint, withHeldLoginNote } from "../../services/held-login.js";
import { isSignInPage } from "../../utils/fetch-following.js";
import { normalizeOllamaAddress } from "../../services/ollama-address.js";
import { checkOwnPod } from "../../services/own-pods.js";
import { buildComfyuiMcpEnv, setAgentSecret, setComfyuiSecret } from "../../services/panel-secrets.js";
import { setAgentSettings } from "../../services/panel-settings.js";
import { endpointAddress, endpointKey, heldAtRedirectSay, heldKeySay, heldLoginSay, heldSay, keySavedSay, openrouterKey, panelConfirmsAddresses } from "../../services/provider-keys.js";
import * as runpod from "../../services/runpod-client.js";
import { selfRestartChildEnv } from "../../services/self-restart.js";

const LOGIN = ["COMFYUI_AUTH_TOKEN", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"] as const;
const PROVIDERS = ["COMFYUI_MCP_OLLAMA_API_KEY", "COMFYUI_MCP_CUSTOM_API_KEY"] as const;
const CHANGEABLE: AddressedCredential[] = [...PROVIDERS, ...COMFYUI_LOGIN];
const VARS = [
  ...CHANGEABLE,
  "OPENROUTER_API_KEY",
  "COMFYUI_AUTH_HEADER",
  "COMFYUI_AUTH_SCHEME",
  "COMFYUI_MCP_OLLAMA_BASE_URL",
  "COMFYUI_MCP_CUSTOM_BASE_URL",
  "OLLAMA_HOST",
  "COMFYUI_URL",
  "COMFYUI_MCP_START_COMFYUI_ORIGIN",
  "COMFYUI_MCP_RESTART_GEN",
  "COMFYUI_MCP_ENV_FILE",
  "COMFYUI_MCP_PANEL_SETTINGS",
  "COMFYUI_MCP_PANEL_SECRETS",
  "COMFYUI_MCP_LOCAL_TARGET_FILE",
];
const FIRST = "https://first.example/v1";
const SECOND = "https://second.example/v1";
const POD = "https://abc123def-3000.proxy.runpod.net";
const REPO = join(import.meta.dirname, "..", "..", "..");

let dir: string;
let before: Record<string, string | undefined>;
beforeEach(() => {
  before = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
  for (const v of VARS) delete process.env[v];
  dir = mkdtempSync(join(tmpdir(), "credential-addresses-"));
  process.env.COMFYUI_MCP_ENV_FILE = join(dir, ".env");
  process.env.COMFYUI_MCP_PANEL_SETTINGS = join(dir, "panel-settings.json");
  process.env.COMFYUI_MCP_PANEL_SECRETS = join(dir, "panel-secrets.json");
  process.env.COMFYUI_MCP_LOCAL_TARGET_FILE = join(dir, "target.json");
  resetCredentialAddressesForTests();
});
afterEach(() => {
  setComfyuiTarget("http://127.0.0.1:8188");
  vi.restoreAllMocks();
  for (const v of VARS) {
    if (before[v] === undefined) delete process.env[v];
    else process.env[v] = before[v];
    unmarkFileDerived(v);
  }
  resetCredentialAddressesForTests();
  rmSync(dir, { recursive: true, force: true });
});

const goes = (address: string) => CHANGEABLE.filter((name) => mayCarry(name, address));

describe("a) an address on this computer", () => {
  it("gets every credential except the OpenRouter key", () => {
    for (const at of ["http://127.0.0.1:8188", "http://localhost:11434/v1", "http://[::1]:1", "ws://127.0.0.1:8188/ws", "http://127.8.9.1"]) {
      expect(goes(at), at).toEqual(CHANGEABLE);
      expect(mayCarry("OPENROUTER_API_KEY", at), at).toBe(false);
    }
  });
  it("is told apart from addresses that only look like one", () => {
    for (const at of [
      "http://127.0.0.1.example:8188",
      "http://localhost.example",
      "http://localhost@second.example",
      "http://192.168.1.5:8188",
      "ftp://127.0.0.1",
      "not an address",
      "",
    ]) {
      expect(goes(at), at).toEqual([]);
    }
  });
});

it("an IP address of this computer gets the credentials, a name doesn't", () => {
  setOwnAddressCheck((host) => host === "192.0.2.7" || host === "[2001:db8::7]");
  try {
    for (const at of ["http://192.0.2.7:8188", "http://[2001:db8::7]:8188"]) {
      expect(goes(at), at).toEqual(CHANGEABLE);
      expect(mayCarry("OPENROUTER_API_KEY", at)).toBe(false);
    }
    expect(goes("http://192.0.2.8:8188")).toEqual([]);
    expect(goes("http://192.0.2.7.example:8188")).toEqual([]);
  } finally {
    setOwnAddressCheck(isOwnHostAddress);
  }
  const own = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4");
  if (own) expect(goes(`http://${own.address}:8188`)).toEqual(CHANGEABLE);
  expect(goes(`http://${hostname().replace(/[^a-z0-9.-]/gi, "")}.example:8188`)).toEqual([]);
});

describe("b) an address from the environment or the command line", () => {
  it("gets the key of the provider it is set for", () => {
    process.env.COMFYUI_MCP_CUSTOM_BASE_URL = FIRST;
    process.env.COMFYUI_MCP_OLLAMA_BASE_URL = SECOND;
    process.env.OLLAMA_HOST = "gpu-box";
    expect(goes(FIRST)).toEqual(["COMFYUI_MCP_CUSTOM_API_KEY"]);
    expect(goes(SECOND)).toEqual(["COMFYUI_MCP_OLLAMA_API_KEY"]);
    expect(goes("http://gpu-box:11434")).toEqual(["COMFYUI_MCP_OLLAMA_API_KEY"]);
    expect(goes("http://gpu-box:11435")).toEqual([]);
  });
  it("gets the login for ComfyUI when ComfyUI was started with it", () => {
    process.env.COMFYUI_URL = "https://gate.example/comfy";
    noteComfyuiStart("https://gate.example/comfy", false);
    expect(goes("https://gate.example")).toEqual([...COMFYUI_LOGIN]);
    expect(goes("https://gate.example:8443")).toEqual([]);
    noteComfyuiStart("https://argv.example", true);
    expect(goes("https://argv.example")).toEqual([...COMFYUI_LOGIN]);
    expect(goes("https://gate.example")).toEqual([]);
    // The desktop app also starts the agent with `connect <address>`.
    expect(applyConnectUrl("https://connect.example/comfy")).toBe(true);
    expect(goes("https://connect.example")).toEqual([...COMFYUI_LOGIN]);
    setComfyuiSecret("COMFYUI_AUTH_TOKEN", "made-up");
    expect(heldLoginSay(configuredComfyuiLogin(), "https://connect.example/comfy")).toBeUndefined();
  });
  it("doesn't count when the bridge itself wrote COMFYUI_URL, also not in children and after a restart", () => {
    process.env.COMFYUI_URL = "https://gate.example";
    noteComfyuiStart("https://gate.example", false);
    expect(setComfyuiTarget("https://later.example")).toBe(true);
    expect(process.env.COMFYUI_URL).toBe("https://later.example");
    expect(goes("https://later.example")).toEqual([]);

    const child = buildComfyuiMcpEnv({ COMFYUI_URL: getComfyUIBaseUrl() });
    const restarted = selfRestartChildEnv(process.env);
    for (const env of [child, restarted]) {
      resetCredentialAddressesForTests();
      process.env.COMFYUI_URL = env.COMFYUI_URL;
      process.env.COMFYUI_MCP_START_COMFYUI_ORIGIN = env.COMFYUI_MCP_START_COMFYUI_ORIGIN;
      noteComfyuiStart(env.COMFYUI_URL!, false);
      expect(goes("https://later.example")).toEqual([]);
      expect(goes("https://gate.example")).toEqual([...COMFYUI_LOGIN]);
    }
    // A new COMFYUI_URL beside an old marker is the person's own.
    process.env.COMFYUI_URL = "https://new.example";
    noteComfyuiStart("https://new.example", false);
    expect(goes("https://new.example")).toEqual([...COMFYUI_LOGIN]);
  });
  it("isn't known after a restart by an earlier version, unless the .env names it", () => {
    process.env.COMFYUI_URL = "https://gate.example";
    process.env.COMFYUI_MCP_RESTART_GEN = "1";
    noteComfyuiStart("https://gate.example", false);
    expect(goes("https://gate.example")).toEqual([]);
    expect(heldLoginSay(["COMFYUI_AUTH_TOKEN"], "https://gate.example")).toContain("restart ComfyUI-MCP once");
    writeFileSync(join(dir, ".env"), "COMFYUI_URL=https://gate.example\n");
    noteComfyuiStart("https://gate.example", false);
    expect(goes("https://gate.example")).toEqual([...COMFYUI_LOGIN]);
  });
  it("is read by config.ts from COMFYUI_URL and --comfyui-url", () => {
    const run = (env: Record<string, string>, ...args: string[]) => {
      const script = join(dir, "run.mts");
      writeFileSync(
        script,
        `import { getComfyUIAuthHeaders as h } from ${JSON.stringify(pathToFileURL(join(REPO, "src/config.ts")).href)};\n` +
          `console.log(JSON.stringify(["https://env.example","https://argv.example","https://x.example"].filter((u) => h(u).Authorization)));process.exit(0);`,
      );
      const out = spawnSync(process.execPath, ["--import", "tsx", script, ...args], {
        cwd: REPO,
        encoding: "utf-8",
        env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot, COMFYUI_MCP_ENV_FILE: join(dir, "none"), COMFYUI_AUTH_TOKEN: "made-up", ...env } as NodeJS.ProcessEnv,
      });
      return JSON.parse(out.stdout.trim().split("\n").pop() || `"${out.stderr.slice(0, 500).replaceAll('"', "'").replaceAll("\n", " ")}"`);
    };
    // The user part of COMFYUI_URL belongs to that URL and isn't kept.
    expect(run({ COMFYUI_URL: "https://someone:word@env.example" })).toEqual(["https://env.example"]);
    expect(run({ COMFYUI_URL: "https://env.example" }, "--comfyui-url", "https://argv.example")).toEqual(["https://argv.example"]);
  }, 60_000);
});

describe("the user part of a ComfyUI address", () => {
  it("doesn't stay in the address the bridge uses, and goes when the address changes", () => {
    setComfyuiTarget("https://someone:word@first.example");
    expect(getComfyUIBaseUrl()).toBe("https://first.example:443");
    setComfyuiTarget("https://second.example");
    expect(getComfyUIBaseUrl()).not.toContain("word");
    expect(process.env.COMFYUI_URL).toBe("https://second.example");
    expect(comfyuiStartEnv().COMFYUI_MCP_START_COMFYUI_ORIGIN).not.toContain("word");
  });
});

describe("c) an address a credential was entered for", () => {
  const enterCustom = (value: string) => setAgentSecret("COMFYUI_MCP_CUSTOM_API_KEY", value);
  it("gets it, and the address before doesn't any more", async () => {
    const entered: string[][] = [];
    const off = onCredentialEntered((...e) => entered.push(e));
    setAgentSettings({ custom: { baseUrl: FIRST } });
    enterCustom("made-up-1");
    expect(goes("https://first.example:443/other")).toEqual(["COMFYUI_MCP_CUSTOM_API_KEY"]);
    for (const other of [SECOND, "http://first.example/v1", "https://first.example:8443/v1"]) expect(goes(other), other).toEqual([]);
    setAgentSettings({ custom: { baseUrl: SECOND } });
    enterCustom("made-up-2");
    expect(goes(SECOND)).toEqual(["COMFYUI_MCP_CUSTOM_API_KEY"]);
    expect(goes(FIRST)).toEqual([]);
    await Promise.resolve();
    off();
    expect(entered).toEqual([
      ["COMFYUI_MCP_CUSTOM_API_KEY", "https://first.example"],
      ["COMFYUI_MCP_CUSTOM_API_KEY", "https://second.example"],
    ]);
    expect(keySavedSay(entered[1][0], entered[1][1])).toContain("https://second.example");
  });
  it("goes nowhere when no address was set", () => {
    enterCustom("made-up");
    setAgentSettings({ custom: { baseUrl: FIRST } });
    expect(goes(FIRST)).toEqual([]);
    expect(keySavedSay("COMFYUI_MCP_CUSTOM_API_KEY", "")).toContain("no address is set");
  });
  it("holds for each part of the ComfyUI login, and the Cloudflare pair goes only together", () => {
    setComfyuiTarget("https://first.example");
    setComfyuiSecret("COMFYUI_AUTH_TOKEN", "made-up-t");
    setComfyuiSecret("CF_ACCESS_CLIENT_ID", "made-up-i");
    setComfyuiTarget("https://second.example");
    setComfyuiSecret("CF_ACCESS_CLIENT_SECRET", "made-up-s");
    expect(getComfyUIAuthHeaders("https://first.example")).toEqual({ Authorization: "Bearer made-up-t" });
    expect(getComfyUIAuthHeaders("https://second.example")).toEqual({});
    setComfyuiSecret("CF_ACCESS_CLIENT_ID", "made-up-i");
    expect(Object.values(getComfyUIAuthHeaders("wss://second.example/ws"))).toEqual(["made-up-i", "made-up-s"]);
  });
  it("isn't changed by a key that the environment overrides", () => {
    process.env.COMFYUI_MCP_CUSTOM_API_KEY = "made-up-env";
    setAgentSettings({ custom: { baseUrl: FIRST } });
    enterCustom("made-up-panel");
    expect(goes(FIRST)).toEqual([]);
  });
  it("doesn't get another key that was written into the .env by hand", () => {
    setAgentSettings({ custom: { baseUrl: FIRST } });
    enterCustom("made-up-1");
    confirmAddress(["COMFYUI_MCP_CUSTOM_API_KEY"], SECOND);
    process.env.COMFYUI_MCP_CUSTOM_API_KEY = "made-up-by-hand"; // as after a new start
    expect(goes(FIRST)).toEqual([]);
    expect(goes(SECOND)).toEqual([]);
    expect(heldKeySay("custom", FIRST)).toContain("https://first.example");
    process.env.COMFYUI_MCP_CUSTOM_API_KEY = "made-up-1";
    setComfyuiTarget("https://first.example");
    setComfyuiSecret("COMFYUI_AUTH_TOKEN", "made-up-t");
    expect(mayCarry("COMFYUI_AUTH_TOKEN", FIRST)).toBe(true);
    writeFileSync(join(dir, ".env"), "COMFYUI_AUTH_TOKEN=made-up-other\n");
    expect(mayCarry("COMFYUI_AUTH_TOKEN", FIRST)).toBe(false);
  });
});

describe("d) an address the person confirmed", () => {
  it("gets the credentials it was confirmed for", () => {
    expect(confirmAddress(["COMFYUI_MCP_CUSTOM_API_KEY"], FIRST)).toBe(true);
    expect(confirmAddress(["COMFYUI_MCP_CUSTOM_API_KEY"], "https://first.example/other")).toBe(false);
    expect(goes(FIRST)).toEqual(["COMFYUI_MCP_CUSTOM_API_KEY"]);
    confirmAddress(COMFYUI_LOGIN, SECOND);
    expect(goes(SECOND)).toEqual([...COMFYUI_LOGIN]);
    expect(goes("http://second.example")).toEqual([]);
    expect(confirmAddress(COMFYUI_LOGIN, "not an address")).toBe(false);
  });
  it("never makes the OpenRouter key go elsewhere", () => {
    confirmAddress(["OPENROUTER_API_KEY"], FIRST);
    expect(mayCarry("OPENROUTER_API_KEY", FIRST)).toBe(false);
  });
  it("is forgotten when the person takes the address away", () => {
    confirmAddress(["COMFYUI_MCP_CUSTOM_API_KEY"], FIRST);
    confirmAddress(["COMFYUI_MCP_OLLAMA_API_KEY"], FIRST);
    forgetAddresses("COMFYUI_MCP_CUSTOM_API_KEY");
    expect(goes(FIRST)).toEqual(["COMFYUI_MCP_OLLAMA_API_KEY"]);
  });
  it("counts only when the address was complete and the bridge uses it unchanged", () => {
    const confirm = (given: string) => confirmAddress(["COMFYUI_MCP_OLLAMA_API_KEY"], given, normalizeOllamaAddress(given));
    for (const given of ["first.example", "first.example:80", "//first.example", "http://0.0.0.0:11500", "ws://first.example", '"http://first.example"', "", "http://", "http:///first.example", "http:first.example"]) {
      expect(confirm(given), given).toBe(false);
    }
    expect(confirm("HTTP://First.example/")).toBe(true);
    expect(goes("http://first.example")).toEqual(["COMFYUI_MCP_OLLAMA_API_KEY"]);
    expect(goes("http://first.example:11434")).toEqual([]);
  });
  // The panel tests the same table, so both sides mean the same address.
  it.each(ADDRESS_FORMS as Array<[string, string, string]>)("%s address %j is %j in full", (purpose, given, full) => {
    const name = purpose === "ollama" ? "COMFYUI_MCP_OLLAMA_API_KEY" : purpose === "custom" ? "COMFYUI_MCP_CUSTOM_API_KEY" : "COMFYUI_AUTH_TOKEN";
    let used = full;
    if (purpose === "ollama") {
      expect(normalizeOllamaAddress(given)).toBe(full);
      used = normalizeOllamaAddress(full);
    } else if (purpose === "custom") used = endpointAddress("custom", full);
    else if (setComfyuiTarget(full)) used = getComfyUIBaseUrl();
    if (purpose !== "comfyui") expect(used).toBe(full);
    const complete = /^https?:/.test(full) && URL.canParse(full);
    expect(confirmAddress([name], full, used)).toBe(complete);
    if (complete) {
      expect(new URL(used).origin).toBe(new URL(full).origin);
      expect(readFileSync(credentialAddressesPath(), "utf-8")).toContain(`"${new URL(full).origin}"`);
      expect(mayCarry(name, used)).toBe(true);
    }
  });
  it("is not a Custom or Ollama address that an earlier version saved, after a new start without a page", () => {
    process.env.COMFYUI_MCP_CUSTOM_API_KEY = "made-up";
    process.env.COMFYUI_MCP_OLLAMA_API_KEY = "made-up";
    writeFileSync(
      join(dir, "panel-settings.json"),
      JSON.stringify({ agent: { ollama: { baseUrl: FIRST }, custom: { baseUrl: SECOND } } }),
    );
    for (const p of ["ollama", "custom"] as const) expect(endpointKey(p, endpointAddress(p, p === "ollama" ? FIRST : SECOND))).toBeUndefined();
  });
});

describe("e) well-known providers", () => {
  it("get the provider keys by exact host over https only, and never the ComfyUI login", () => {
    for (const at of ["https://api.openai.com/v1", "https://api.groq.com/openai/v1", "https://openrouter.ai/api/v1"]) {
      expect(goes(at), at).toEqual([...PROVIDERS]);
    }
    for (const at of [
      "http://api.openai.com/v1",
      "https://api.openai.com:8443/v1",
      "https://api.openai.com.example/v1",
      "https://eu.api.openai.com/v1",
      "https://openai.com",
      "https://api.openai.com@second.example/v1",
    ]) {
      expect(goes(at), at).toEqual([]);
    }
  });
  it("don't get the OpenRouter key, which goes to OpenRouter only", () => {
    process.env.OPENROUTER_API_KEY = "made-up-or";
    process.env.COMFYUI_MCP_OLLAMA_BASE_URL = "https://api.openai.com/v1";
    expect(endpointKey("ollama", "https://api.openai.com/v1")).toBeUndefined();
    expect(endpointKey("ollama", "https://openrouter.ai/api/v1")).toBe("made-up-or");
    expect(endpointKey("custom", "https://openrouter.ai/api/v1")).toBeUndefined();
    for (const at of ["http://openrouter.ai/api/v1", "https://openrouter.ai:8443", "https://api.openrouter.ai", "https://openrouter.ai.example"]) {
      expect(mayCarry("OPENROUTER_API_KEY", at), at).toBe(false);
    }
    delete process.env.OPENROUTER_API_KEY;
    process.env.COMFYUI_MCP_OLLAMA_API_KEY = "made-up-ol";
    expect(openrouterKey("https://openrouter.ai/api/v1")).toBe("made-up-ol");
    expect(openrouterKey(FIRST)).toBeUndefined();
    delete process.env.COMFYUI_MCP_OLLAMA_BASE_URL;
    const ready = () => allBackendReadiness(["openrouter"], { home: dir }).backends[0].ready;
    setAgentSettings({ ollama: { baseUrl: FIRST } });
    expect(ready()).toBe(false);
    setAgentSettings({ ollama: { baseUrl: "https://openrouter.ai/api/v1" } });
    expect(ready()).toBe(true);
  });
});

describe("f) the person's own pods", () => {
  it("get the ComfyUI login once RunPod has listed them for the person's key", async () => {
    const list = vi.spyOn(runpod, "listPods").mockResolvedValue([{ id: "abc123def" }] as never);
    await checkOwnPod("https://other999-3000.proxy.runpod.net");
    expect(goes("https://other999-3000.proxy.runpod.net")).toEqual([]);
    expect(goes(POD)).toEqual([]);
    await checkOwnPod(POD);
    expect(goes(POD)).toEqual([...COMFYUI_LOGIN]);
    for (const at of ["http://abc123def-3000.proxy.runpod.net", `${POD}.example`, "https://x.abc123def-3000.proxy.runpod.net"]) {
      expect(goes(at), at).toEqual([]);
    }
    list.mockClear();
    await checkOwnPod(POD);
    await checkOwnPod(FIRST);
    await checkOwnPod(undefined);
    expect(list).not.toHaveBeenCalled();
  });
  it("are asked for in one request that all wait for, and again after it failed", async () => {
    const at = "https://pod777-3000.proxy.runpod.net";
    let answer!: (pods: unknown) => void;
    const list = vi
      .spyOn(runpod, "listPods")
      .mockRejectedValueOnce(new Error("timed out"))
      .mockReturnValueOnce(new Promise((ok) => (answer = ok)) as never);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await checkOwnPod(at);
    expect(goes(at)).toEqual([]);
    expect(checkOwnPod(at)).toBeUndefined(); // too soon
    clock.mockReturnValue(start + 15_000);
    const both = [checkOwnPod(at), checkOwnPod(at)];
    expect(both.every((p) => p instanceof Promise)).toBe(true);
    answer([{ id: "pod777" }]);
    await Promise.all(both);
    expect(list).toHaveBeenCalledTimes(2);
    expect(goes(at)).toEqual([...COMFYUI_LOGIN]);
    expect(checkOwnPod(at)).toBeUndefined();
  });
  it("aren't assumed when RunPod can't be asked", async () => {
    vi.spyOn(runpod, "listPods").mockRejectedValue(new Error("no key"));
    await checkOwnPod("https://zzz1-3000.proxy.runpod.net");
    expect(goes("https://zzz1-3000.proxy.runpod.net")).toEqual([]);
    noteOwnPods(["../x"]);
    expect(goes("https://x-3000.proxy.runpod.net")).toEqual([]);
  });
});

describe("the record", () => {
  it("lies beside the keys with the same permissions and holds no key", () => {
    setAgentSettings({ custom: { baseUrl: "https://someone:made-up-word@first.example/v1?key=made-up-q" } });
    setAgentSecret("COMFYUI_MCP_CUSTOM_API_KEY", "made-up-cu");
    expect(credentialAddressesPath()).toBe(join(dir, "credential-addresses.json"));
    if (process.platform !== "win32") expect(statSync(credentialAddressesPath()).mode & 0o777).toBe(0o600);
    const text = readFileSync(credentialAddressesPath(), "utf-8");
    expect(text).toContain('"https://first.example"');
    expect(text).not.toContain("made-up");
  });
  it("confirms nothing when it can't be read", () => {
    for (const text of ["", "[]", "null", "{", '{"credentials":7}', '{"credentials":{"COMFYUI_MCP_CUSTOM_API_KEY":7}}', '{"credentials":{"COMFYUI_MCP_CUSTOM_API_KEY":{"origins":"https://first.example"}}}']) {
      writeFileSync(credentialAddressesPath(), text);
      expect(goes(FIRST), text).toEqual([]);
    }
  });
});

describe("what the person is told", () => {
  it("names the credential and the address, once", () => {
    process.env.COMFYUI_MCP_CUSTOM_API_KEY = "made-up";
    const said = heldKeySay("custom", FIRST);
    for (const part of ["COMFYUI_MCP_CUSTOM_API_KEY", "https://first.example", "update the ComfyUI-MCP panel and confirm the address"]) {
      expect(said).toContain(part);
    }
    expect(said).not.toContain("made-up");
    expect(heldKeySay("custom", FIRST)).toBeUndefined();
    expect(heldKeySay("custom", SECOND)).toContain("https://second.example");
    expect(heldKeySay("custom", "http://127.0.0.1:1")).toBeUndefined();
  });
  it("says it for the ComfyUI login only while one is set", () => {
    expect(heldSay(configuredComfyuiLogin(), FIRST)).toBeUndefined();
    process.env.CF_ACCESS_CLIENT_ID = "made-up-i";
    expect(heldSay(configuredComfyuiLogin(), FIRST)).toBeUndefined(); // half a pair is never sent
    process.env.CF_ACCESS_CLIENT_SECRET = "made-up-s";
    const said = heldLoginSay(configuredComfyuiLogin(), "https://someone:word@first.example/comfy/?x=1");
    for (const part of [
      "`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`",
      "`comfyui-mcp connect https://first.example/comfy`",
      "COMFYUI_URL",
      "ComfyUI MCP app",
      "confirm the address in the panel (1.3.0 or newer)",
    ]) {
      expect(said).toContain(part);
    }
    expect(said).not.toMatch(/word|made-up|secure connection/);
    expect(heldLoginSay(configuredComfyuiLogin(), FIRST)).toBeUndefined();
  });
  it("offers to enter the key again only where that works", () => {
    setComfyuiSecret("COMFYUI_AUTH_TOKEN", "made-up");
    expect(heldLoginSay(["COMFYUI_AUTH_TOKEN"], FIRST)).toContain("enter the login again");
    expect(heldLoginSay(["COMFY_API_KEY"], FIRST)).not.toContain("enter the login again");
    expect(heldSay(["COMFYUI_MCP_OLLAMA_API_KEY"], FIRST)).toContain("where you set the key");
  });
  it("says that RunPod hasn't answered, and the other reason only after that", async () => {
    const at = "https://saidpod1-3000.proxy.runpod.net";
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const list = vi.spyOn(runpod, "listPods").mockRejectedValue(new Error("timed out"));
    process.env.COMFYUI_AUTH_TOKEN = "made-up";
    await checkOwnPod(at);
    const said = heldLoginSay(["COMFYUI_AUTH_TOKEN"], at);
    expect(said).toContain("RunPod hasn't answered yet");
    expect(said).not.toContain("confirm");
    expect(heldLoginSay(["COMFYUI_AUTH_TOKEN"], at)).toBeUndefined();
    list.mockResolvedValue([{ id: "another" }] as never);
    clock.mockReturnValue(start + 15_000);
    await checkOwnPod(at);
    expect(heldLoginSay(["COMFYUI_AUTH_TOKEN"], at)).toContain("this address isn't confirmed");
    expect(heldLoginSay(["COMFYUI_AUTH_TOKEN"], at)).toBeUndefined();
  });
  it("doesn't wait for RunPod without a RunPod key", async () => {
    const at = "https://saidpod2-3000.proxy.runpod.net";
    vi.spyOn(runpod, "listPods").mockRejectedValue(new runpod.RunpodAuthError());
    process.env.COMFYUI_AUTH_TOKEN = "made-up";
    await checkOwnPod(at);
    expect(heldLoginSay(["COMFYUI_AUTH_TOKEN"], at)).toContain("this address isn't confirmed");
  });
  it("says it again when another login is set by hand, and leaves the connection confirmed", () => {
    process.env.COMFYUI_AUTH_TOKEN = "made-up-1";
    confirmAddress([...COMFYUI_LOGIN, COMFYUI_PAIRING], FIRST);
    expect(heldLoginSay(["COMFYUI_AUTH_TOKEN", COMFYUI_PAIRING], FIRST)).toBeUndefined();
    process.env.COMFYUI_AUTH_TOKEN = "made-up-2";
    const said = heldLoginSay(["COMFYUI_AUTH_TOKEN", COMFYUI_PAIRING], FIRST);
    expect(said).toContain("`COMFYUI_AUTH_TOKEN`");
    expect(said).not.toContain("secure connection");
  });
  it("forgets addresses for an empty one only when the panel confirms addresses", () => {
    const code = readFileSync(join(import.meta.dirname, "..", "..", "orchestrator", "index.ts"), "utf8");
    const uses = code.split("\n").filter((line) => line.includes("forgetAddresses("));
    expect(uses).toHaveLength(2);
    for (const line of uses) expect(line).toContain("confirmsAddresses.has(event.tab_id)");
  });
  it("knows which panels confirm addresses", () => {
    expect(["1.3.0", "1.3.0-rc.1", "1.12.4", "2.0.0"].filter(panelConfirmsAddresses)).toHaveLength(4);
    expect(["1.2.9", "0.15.189", "", "dev"].filter(panelConfirmsAddresses)).toEqual([]);
  });
  it("explains that the OpenRouter key is for OpenRouter", () => {
    process.env.OPENROUTER_API_KEY = "made-up";
    expect(heldKeySay("ollama", FIRST)).toContain("is only for https://openrouter.ai");
    expect(heldKeySay("ollama", FIRST)).toBeUndefined();
    expect(heldKeySay("ollama", "http://127.0.0.1:11434")).toBeUndefined();
  });
});

describe("requests", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  });
  type Seen = { method: string; url: string; body: string; headers: IncomingHttpHeaders };
  async function server(redirect?: { status: number; to: () => string }) {
    const seen: Seen[] = [];
    const s = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, body, headers: req.headers });
        if (redirect && !req.url!.startsWith("/moved")) {
          res.writeHead(redirect.status, { location: redirect.to() }).end("gone");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "m1" }] }));
      });
    });
    servers.push(s);
    await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
    return { seen, origin: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  }
  const loginIn = (r: Seen) => ["x-api-key", "cf-access-client-id", "cf-access-client-secret"].filter((h) => r.headers[h]).length;
  beforeEach(() => {
    process.env.COMFYUI_AUTH_TOKEN = "made-up-t";
    process.env.COMFYUI_AUTH_HEADER = "X-API-Key";
    process.env.CF_ACCESS_CLIENT_ID = "made-up-i";
    process.env.CF_ACCESS_CLIENT_SECRET = "made-up-s";
  });

  it("of a provider take the key along within the same origin only", async () => {
    const models = (address: string) => new OllamaBackend({ api: "openai", host: address, model: "m1", apiKey: "made-up" }).listModels();
    const other = await server();
    const across = await server({ status: 307, to: () => `${other.origin}/moved/models` });
    await models(`${across.origin}/v1`);
    expect(across.seen.map((r) => r.headers.authorization)).toEqual(["Bearer made-up"]);
    expect(other.seen.map((r) => r.headers.authorization)).toEqual([undefined]);
    const within = await server({ status: 307, to: () => "/moved/models" });
    await models(`${within.origin}/v1`);
    expect(within.seen.map((r) => r.headers.authorization)).toEqual(["Bearer made-up", "Bearer made-up"]);
  });

  it("to ComfyUI leave the login behind when they are forwarded to another origin, and say so once", async () => {
    const heard: unknown[][] = [];
    const off = onLoginHeldAtRedirect((...e) => heard.push(e));
    const other = await server();
    const across = await server({ status: 302, to: () => `${other.origin}/moved` });
    for (let i = 0; i < 2; i++) {
      const res = await comfyuiFetch(`${across.origin}/system_stats`);
      expect(res.redirected).toBe(true);
      expect(res.url).toBe(`${other.origin}/moved`);
      expect(await res.json()).toEqual({ data: [{ id: "m1" }] });
    }
    off();
    expect(across.seen.map(loginIn)).toEqual([3, 3]);
    expect(other.seen.map(loginIn)).toEqual([0, 0]);
    expect(heard).toEqual([[across.origin, other.origin, false]]);
  });

  it("to ComfyUI keep the login within the origin", async () => {
    const within = await server({ status: 301, to: () => "/moved" });
    await comfyuiFetch(`${within.origin}/queue`);
    expect(within.seen.map(loginIn)).toEqual([3, 3]);
  });

  it("are repeated as fetch does it", async () => {
    for (const [status, method, body] of [
      [302, "GET", ""],
      [303, "GET", ""],
      [307, "POST", '{"a":1}'],
      [308, "POST", '{"a":1}'],
    ] as const) {
      const s = await server({ status, to: () => "/moved" });
      await comfyuiFetch(`${s.origin}/prompt`, { method: "POST", body: '{"a":1}', headers: { "content-type": "application/json" } });
      expect([s.seen[1].method, s.seen[1].body, !!s.seen[1].headers["content-type"]], String(status)).toEqual([method, body, body !== ""]);
      if (status === 307) {
        await comfyuiFetch(new Request(`${s.origin}/prompt`, { method: "POST", body: "again" }));
        expect(s.seen[3].body).toBe("again");
      }
    }
    const loop = await server({ status: 302, to: () => "/again" });
    await expect(comfyuiFetch(`${loop.origin}/x`)).rejects.toThrow();
    expect(loop.seen).toHaveLength(21);
    const manual = await server({ status: 302, to: () => "/moved" });
    expect((await comfyuiFetch(`${manual.origin}/x`, { redirect: "manual" })).status).toBe(302);
  });

  it("ask for the key of an open chat every time", async () => {
    const s = await server();
    let key: string | undefined = "made-up";
    const b = new OllamaBackend({ api: "openai", host: s.origin, model: "m1", apiKey: () => key, historyDir: dir, connectToolClients: async () => ({}) });
    const chat = async () => {
      const stream = (b as unknown as { chatStream: (...a: unknown[]) => AsyncGenerator }).chatStream([{ role: "user", content: "hi" }], [], new AbortController().signal);
      try { for await (const _ of stream); } catch { /* the stand-in sends no chat */ }
      return s.seen.at(-1)!.headers.authorization;
    };
    expect(await chat()).toBe("Bearer made-up");
    key = undefined;
    expect(await chat()).toBeUndefined();
  });

  it("with a chat follow from http to https on the same host only without a key", async () => {
    const real = globalThis.fetch;
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      seen.push(String(url));
      return String(url).startsWith("http://") ? new Response(null, { status: 308, headers: { location: String(url).replace("http://box.example", to) } }) : new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    let to = "https://box.example";
    const chat = async (apiKey?: string) => {
      const b = new OllamaBackend({ api: "openai", host: "http://box.example", model: "m1", apiKey, historyDir: dir, connectToolClients: async () => ({}) });
      const stream = (b as unknown as { chatStream: (...a: unknown[]) => AsyncGenerator }).chatStream([{ role: "user", content: "hi" }], [], new AbortController().signal);
      for await (const _ of stream);
    };
    try {
      await chat();
      expect(seen).toEqual(["http://box.example/chat/completions", "https://box.example/chat/completions"]);
      await expect(chat("made-up")).rejects.toThrow("forwards the chat to another address, https://box.example.");
      to = "https://other.example";
      await expect(chat()).rejects.toThrow("forwards the chat to another address, https://other.example.");
      expect(seen).toHaveLength(4);
    } finally {
      vi.stubGlobal("fetch", real);
      vi.unstubAllGlobals();
    }
  });

  it("with a chat don't follow to another origin, and the error names it", async () => {
    const chat = async (api: "openai" | "ollama", address: string) => {
      const b = new OllamaBackend({ api, host: address, model: "m1", apiKey: "made-up", historyDir: dir, connectToolClients: async () => ({}) });
      const stream = (b as unknown as { chatStream: (...a: unknown[]) => AsyncGenerator }).chatStream([{ role: "user", content: "hi" }], [], new AbortController().signal);
      for await (const _ of stream);
    };
    const other = await server();
    const across = await server({ status: 307, to: () => `${other.origin}/moved` });
    for (const api of ["openai", "ollama"] as const) {
      await expect(chat(api, across.origin)).rejects.toThrow(`forwards the chat to another address, ${other.origin}`);
    }
    expect(across.seen).toHaveLength(2);
    expect(other.seen).toHaveLength(0);
    const page = await server({ status: 302, to: () => `${other.origin}/login` });
    await expect(chat("openai", page.origin)).rejects.toThrow(`${page.origin} asks for a sign-in`);
    expect(other.seen).toHaveLength(0);
    const within = await server({ status: 307, to: () => "/moved" });
    await chat("openai", within.origin).catch(() => {});
    expect(within.seen.map((r) => [r.method, r.url, r.headers.authorization, r.body.includes("hi")])).toEqual([
      ["POST", "/chat/completions", "Bearer made-up", true],
      ["POST", "/moved", "Bearer made-up", true],
    ]);
  });

  it("that check a new ComfyUI address before it is accepted carry no login unless it is allowed", async () => {
    const calls: Array<[string, boolean]> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push([String(url), new Headers(init?.headers).has("x-api-key")]);
      return new Response('{"system":{}}');
    });
    await probeOk("https://first.example/system_stats", 1000);
    confirmAddress(COMFYUI_LOGIN, "https://first.example");
    await probeOk("https://first.example/system_stats", 1000);
    expect(calls).toEqual([
      ["https://first.example/system_stats", false],
      ["https://first.example/system_stats", true],
    ]);
  });

  it("with a Comfy API key in the job don't follow to another origin", async () => {
    const other = await server();
    const across = await server({ status: 307, to: () => `${other.origin}/prompt` });
    const post = (body: object) => comfyuiFetch(`${across.origin}/prompt`, { method: "POST", body: JSON.stringify(body) });
    await expect(post({ extra_data: { api_key_comfy_org: "made-up" } })).rejects.toThrow(`If ${other.origin} is the right address`);
    expect(other.seen).toHaveLength(0);
    await post({ prompt: {} });
    expect(other.seen).toHaveLength(1);
  });

  it("that end at a sign-in page say that the login wasn't accepted, and don't suggest that address", async () => {
    const page = "https://team.cloudflareaccess.com/cdn-cgi/access/login/comfy.example?kid=1";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).startsWith("http://127") ? new Response(null, { status: 302, headers: { location: page } }) : new Response("<html>"),
    );
    const heard: Array<[string, string, boolean]> = [];
    const off = onLoginHeldAtRedirect((...e) => heard.push(e));
    await comfyuiFetch("http://127.0.0.1:8188/system_stats");
    off();
    expect(heard).toEqual([["http://127.0.0.1:8188", "https://team.cloudflareaccess.com", true]]);
    const late: unknown[][] = [];
    onLoginHeldAtRedirect((...e) => late.push(e))();
    expect(late).toEqual(heard);
    const said = heldAtRedirectSay(["COMFYUI_AUTH_TOKEN"], ...heard[0]!);
    expect(said).toContain("wasn't accepted");
    expect(said).not.toContain("cloudflareaccess");
    expect(isSignInPage("https://comfy.example/api/system_stats")).toBe(false);
  });

  it("without a panel say in one tool result what is held back, and why", () => {
    setComfyuiSecret("COMFYUI_AUTH_TOKEN", "made-up-t");
    setComfyuiTarget("https://held.example/comfy");
    const hint = loginHint("otherwise");
    expect(hint).toContain("COMFYUI_AUTH_TOKEN");
    expect(hint).toContain("isn't sent to https://held.example");
    const refused = classifyNonJson({ url: "https://held.example/comfy/queue", status: 401, contentType: "text/plain", body: "no" });
    const texts = () => [
      refused.message,
      explainManagerAuthenticationRequired(401),
      objectInfoAuthError(new NonJsonResponseError(refused)).message,
    ];
    for (const text of texts()) {
      expect(text).toContain(hint);
      expect(text).not.toMatch(/configure (them|COMFYUI_AUTH_TOKEN)/i);
    }
    const result = () => withHeldLoginNote({ content: [{ type: "text", text: "done" }] }).content.map((c) => c.text);
    process.env.COMFYUI_MCP_START_COMFYUI_ORIGIN = "- ";
    expect(result()).toEqual(["done"]); // the chat says it
    delete process.env.COMFYUI_MCP_START_COMFYUI_ORIGIN;
    const said = result();
    expect(said[0]).toBe("done");
    expect(said.at(-1)).toContain("comfyui-mcp connect https://held.example/comfy");
    expect(said.join()).not.toContain("made-up-t");
    expect(result()).toEqual(["done"]);
    confirmAddress(COMFYUI_LOGIN, "https://held.example");
    expect(loginHint("otherwise")).toBe("otherwise");
  });

  it("to a ComfyUI that isn't confirmed carry no login", async () => {
    const calls: Headers[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      calls.push(new Headers(init?.headers));
      return new Response("{}");
    });
    await comfyuiFetch("https://first.example/system_stats");
    confirmAddress(COMFYUI_LOGIN, "https://first.example");
    await comfyuiFetch("https://first.example/system_stats");
    expect(calls.map((h) => h.has("x-api-key"))).toEqual([false, true]);
  });
});

/** Lines of code that read one of these credentials or put one into a request. A new one
 *  has to ask mayCarry() for the address, and is then added here. */
it("nothing else reads or sends these credentials", () => {
  const NAMES = [...CHANGEABLE, "OPENROUTER_API_KEY"].join("|");
  const USE = new RegExp(
    `(?:env\\.|["'\`])(?:${NAMES})\\b(?!.*(?:envKeys|mayCarry\\())|\\b(?:comfyApiKey|comfyuiAuthToken|cfAccessClient\\w+|getComfyUIAuthHeaders|resolveComfyApiKey)\\b|\\bKEY_NAME\\b`,
  );
  const src = join(REPO, "src");
  const found: Record<string, number> = {};
  for (const file of readdirSync(src, { recursive: true, encoding: "utf-8" })) {
    const name = file.replaceAll("\\", "/");
    if (!name.endsWith(".ts") || name.startsWith("__tests__/")) continue;
    const lines = readFileSync(join(src, file), "utf-8")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*|import )/.test(l) && USE.test(l));
    if (lines.length) found[name] = lines.length;
  }
  expect(found).toEqual({
    "comfyui/fetch.ts": 1,
    "comfyui/json-guard.ts": 1, // keeps the values out of texts
    "config.ts": 19,
    "orchestrator/index.ts": 7,
    "orchestrator/pi-credentials.ts": 1, // OpenRouter only
    "services/api-nodes.ts": 4,
    "services/credential-addresses.ts": 13,
    "services/held-login.ts": 1, // leaves it out of a text
    "services/instance-witness.ts": 1,
    "services/panel-secrets.ts": 9, // saves them
    "services/provider-keys.ts": 12,
    "services/queue-monitor.ts": 1,
  });
});
