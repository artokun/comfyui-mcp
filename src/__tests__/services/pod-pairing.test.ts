// For which ComfyUI there is a tunnel, a pairing key and a pairing link.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyConnectUrl } from "../../config.js";
import {
  COMFYUI_LOGIN,
  COMFYUI_PAIRING,
  confirmAddress,
  credentialEntered,
  noteComfyuiStart,
  noteOwnPods,
  resetCredentialAddressesForTests,
} from "../../services/credential-addresses.js";
import { addressForApp, createPodPairing, mayPair } from "../../services/pod-pairing.js";
import { heldLoginSay } from "../../services/provider-keys.js";
import * as runpod from "../../services/runpod-client.js";
import { advertiseBridge } from "../../services/secure-bridge.js";
import { logger } from "../../utils/logger.js";

const ELSEWHERE = "https://comfy.example";
const OLD = "old-key-of-a-paired-browser-0123456789abcd";
const file = () => JSON.parse(readFileSync(pairing, "utf8"));
const WSS = "wss://stand-in.example/?token=t";
const VARS = ["COMFYUI_URL", "COMFYUI_AUTH_TOKEN", "COMFYUI_MCP_START_COMFYUI_ORIGIN", "COMFYUI_MCP_RESTART_GEN", "COMFYUI_MCP_ENV_FILE", "COMFYUI_MCP_PANEL_SECRETS", "COMFYUI_MCP_BRIDGE_PAIRING_FILE", "COMFYUI_MCP_QUIET_PAIRING"];
let before: Record<string, string | undefined>;
let dir: string;
let pairing: string;
let posts: string[];
let podNumber = 0;
/** checkOwnPod() remembers its answers, so each test has its own pod. */
let POD: string;
let POD_ID: string;
beforeEach(() => {
  before = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
  for (const v of VARS) delete process.env[v];
  dir = mkdtempSync(join(tmpdir(), "pod-pairing-"));
  process.env.COMFYUI_MCP_ENV_FILE = join(dir, ".env");
  process.env.COMFYUI_MCP_PANEL_SECRETS = join(dir, "panel-secrets.json");
  process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE = pairing = join(dir, "bridge-pairing.json");
  process.env.COMFYUI_MCP_QUIET_PAIRING = "1";
  resetCredentialAddressesForTests();
  noteComfyuiStart("http://127.0.0.1:8188", false);
  POD_ID = `podpairing${++podNumber}`;
  POD = `https://${POD_ID}-3000.proxy.runpod.net`;
  posts = [];
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    posts.push(`${input instanceof Request ? input.url : String(input)} ${String(init?.body ?? "")}`);
    return new Response("{}", { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  resetCredentialAddressesForTests();
  rmSync(dir, { recursive: true, force: true });
});

function watch(target: string, insecure = false) {
  const state = { target, opened: 0 };
  const tick = createPodPairing({
    target: () => state.target,
    insecure,
    open: async () => void (state.opened ||= 1),
    advertise: (address) => advertiseBridge(address, WSS),
  });
  return { state, tick };
}

describe("the connection to the page of a ComfyUI elsewhere", () => {
  it("isn't opened for an address that nobody confirmed, and starts once it is confirmed", async () => {
    const { state, tick } = watch(ELSEWHERE);
    await tick();
    expect(await advertiseBridge(ELSEWHERE, WSS)).toBe(false);
    expect([state.opened, posts, existsSync(pairing)]).toEqual([0, [], false]);
    expect(addressForApp(ELSEWHERE)).toBeUndefined();

    confirmAddress([...COMFYUI_LOGIN, COMFYUI_PAIRING], ELSEWHERE);
    await tick();
    expect(state.opened).toBe(1);
    expect(posts).toHaveLength(1);
    expect(Object.keys(JSON.parse(readFileSync(pairing, "utf8")).keys)).toEqual([ELSEWHERE]);
    expect(addressForApp(ELSEWHERE)).toBe(ELSEWHERE);
  });

  it("doesn't depend on a login", () => {
    process.env.COMFYUI_AUTH_TOKEN = "made-up";
    credentialEntered("COMFYUI_AUTH_TOKEN", ELSEWHERE);
    expect(mayPair(ELSEWHERE)).toBe(false);
  });

  it("is opened for `connect <address>` and for the choice in the desktop app, which starts it that way", async () => {
    applyConnectUrl(`${ELSEWHERE}/`);
    const { state, tick } = watch(ELSEWHERE);
    await tick();
    expect(state.opened).toBe(1);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(readFileSync(pairing, "utf8")).keys[ELSEWHERE]).toBeTruthy();
  });

  it("is opened for a confirmed address when no login for ComfyUI is set", async () => {
    expect(Object.keys(process.env).filter((name) => /^(COMFYUI_AUTH_TOKEN|CF_ACCESS_|COMFY_API_KEY)/.test(name) && process.env[name])).toEqual([]);
    const { state, tick } = watch(ELSEWHERE);
    await tick();
    expect(state.opened).toBe(0);
    confirmAddress([...COMFYUI_LOGIN, COMFYUI_PAIRING], ELSEWHERE); // what a hello with address_confirmed does
    await tick();
    expect(state.opened).toBe(1);
    expect(posts).toHaveLength(1);
  });

  it("is opened for the person's own pod when RunPod answers late", async () => {
    const list = vi.spyOn(runpod, "listPods").mockRejectedValue(new Error("RunPod can't be reached"));
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    writeFileSync(pairing, JSON.stringify({ version: 1, keys: { [POD]: OLD } }));
    const { state, tick } = watch(POD);
    await tick();
    expect(file()).toEqual({ version: 1, keys: { [POD]: OLD } });
    expect(warn.mock.calls.join()).toContain("RunPod hasn't answered yet");
    await tick(); // too soon to ask again
    expect(list).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(start + 15_000);
    await tick();
    expect(list).toHaveBeenCalledTimes(2);
    expect([state.opened, posts]).toEqual([0, []]);

    list.mockResolvedValue([{ id: POD_ID }] as never);
    clock.mockReturnValue(start + 30_000);
    await tick();
    expect(state.opened).toBe(1);
    expect(posts).toHaveLength(1);
    expect(file()).toEqual({ version: 1, keys: { [POD]: OLD } });
  });

  it("stays closed for a pod that isn't the person's own", async () => {
    vi.spyOn(runpod, "listPods").mockResolvedValue([{ id: "another" }] as never);
    const { state, tick } = watch(POD);
    await tick();
    expect([state.opened, posts, existsSync(pairing)]).toEqual([0, [], false]);
  });

  it("looks up the pod with --insecure-bridge too, for the login, and opens nothing", async () => {
    vi.spyOn(runpod, "listPods").mockResolvedValue([{ id: POD_ID }] as never);
    const { state, tick } = watch(POD, true);
    await tick();
    expect(mayPair(POD)).toBe(true);
    expect(state.opened).toBe(0);
  });

  it("keeps the key of a browser that is already paired", async () => {
    const saved = JSON.stringify({ version: 1, keys: { [ELSEWHERE]: "old-key-of-a-paired-browser-0123456789abcd", [POD]: "another-old-key-0123456789abcdef0123456789" } });
    writeFileSync(pairing, saved, { mode: 0o600 });
    // A saved key is no confirmation.
    expect(await advertiseBridge(POD, WSS)).toBe(false);
    expect(addressForApp(POD)).toBeUndefined();
    expect(readFileSync(pairing, "utf8")).toBe(saved);

    applyConnectUrl(ELSEWHERE);
    expect(await advertiseBridge(ELSEWHERE, WSS)).toBe(true);
    expect(readFileSync(pairing, "utf8")).toBe(saved);
    const { sig } = JSON.parse(posts[0].slice(posts[0].indexOf("{")));
    const want = createHmac("sha256", "old-key-of-a-paired-browser-0123456789abcd").update(`cmcp-bridge-v1\n${WSS}`).digest();
    expect([want.toString("base64url"), want.toString("hex")]).toContain(sig);
  });

  it("leaves ComfyUI on this computer or over http alone", async () => {
    const { state, tick } = watch("http://127.0.0.1:8188");
    await tick();
    state.target = "http://192.168.1.20:8188";
    await tick();
    expect([state.opened, posts]).toEqual([0, []]);
    expect(addressForApp("http://192.168.1.20:8188")).toBe("http://192.168.1.20:8188");
  });
});

describe("what the person is told", () => {
  it("names every way in the chat, once, together with the login", () => {
    process.env.COMFYUI_AUTH_TOKEN = "made-up";
    const said = heldLoginSay(["COMFYUI_AUTH_TOKEN", COMFYUI_PAIRING], ELSEWHERE)!;
    for (const part of ["COMFYUI_AUTH_TOKEN", "opens no secure connection", "confirm the address in the panel", "in the ComfyUI MCP app", `comfyui-mcp connect ${ELSEWHERE}`, "COMFYUI_URL"]) {
      expect(said).toContain(part);
    }
    expect(heldLoginSay(["COMFYUI_AUTH_TOKEN", COMFYUI_PAIRING], ELSEWHERE)).toBeUndefined();
  });

  it("speaks only of the connection when no login is set", () => {
    const said = heldLoginSay([COMFYUI_PAIRING], ELSEWHERE)!;
    expect(said).toContain("opens no secure connection");
    expect(said).not.toMatch(/Not sent|enter the login/);
  });

  it("doesn't claim to know the start when it is unknown", () => {
    process.env.COMFYUI_AUTH_TOKEN = "made-up";
    process.env.COMFYUI_URL = ELSEWHERE;
    process.env.COMFYUI_MCP_RESTART_GEN = "1";
    noteComfyuiStart(ELSEWHERE, false);
    const said = heldLoginSay(["COMFYUI_AUTH_TOKEN", COMFYUI_PAIRING], ELSEWHERE)!;
    expect(said).toContain("restart ComfyUI-MCP once");
    expect(said).not.toMatch(/wasn't started|comfyui-mcp connect/);
  });

  it("asks in the terminal for one restart when the start is unknown", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    process.env.COMFYUI_URL = ELSEWHERE;
    process.env.COMFYUI_MCP_RESTART_GEN = "1"; // restarted by a version that didn't pass its start on
    noteComfyuiStart(ELSEWHERE, false);
    const { state, tick } = watch(ELSEWHERE);
    await tick();
    await tick();
    const said = warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes(ELSEWHERE));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Restart ComfyUI-MCP once.");
    expect(state.opened).toBe(0);
  });
});

it("nothing else makes a pairing key or link, or opens the tunnel for a page", () => {
  const src = join(import.meta.dirname, "..", "..");
  const found: Record<string, string[]> = {};
  for (const file of readdirSync(src, { recursive: true, encoding: "utf-8" })) {
    const name = file.replaceAll("\\", "/");
    if (!name.endsWith(".ts") || name.startsWith("__tests__/")) continue;
    const code = readFileSync(join(src, file), "utf-8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*|import )/.test(l)).join("\n");
    const calls = [...code.matchAll(/(?<!function )\b(pairingKeyFor|pairingLink|announcePairingOnce|noteAdvertisedTo|advertiseBridge|setupSecureBridge)\(/g)].map((m) => m[1]);
    if (calls.length) found[name] = calls.sort();
  }
  expect(found).toEqual({
    "orchestrator/index.ts": ["setupSecureBridge", "setupSecureBridge"], // both after mayPair()
    "services/bridge-pairing.ts": ["pairingLink"], // in announcePairingOnce()
    "services/secure-bridge.ts": found["services/secure-bridge.ts"],
    "services/local-advertise.ts": ["advertiseBridge"], // loopback only
  });
  const calls = found["services/secure-bridge.ts"];
  for (const once of ["pairingKeyFor", "announcePairingOnce", "noteAdvertisedTo"]) {
    expect(calls.filter((c) => c === once)).toHaveLength(1);
  }
});
