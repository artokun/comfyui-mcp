import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";

// The advertise_bridge POST is unauthenticated on the pod side, so the pod's
// browser panel only trusts an advertised wss:// bridge that carries
// sig = HMAC-SHA256(K, "cmcp-bridge-v1\n" + url), where K is a per-pod-origin key
// the user carried to the pod in the pairing link's URL fragment. These tests pin
// the orchestrator half of that contract.

const OLD_ENV = process.env;
let dir: string;

beforeEach(() => {
  vi.resetModules();
  process.env = { ...OLD_ENV };
  process.env.COMFYUI_URL = "http://127.0.0.1:8188";
  dir = mkdtempSync(join(tmpdir(), "bridge-pairing-"));
  process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE = join(dir, "bridge-pairing.json");
});

afterEach(() => {
  process.env = OLD_ENV;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("bridge pairing key store", () => {
  it("creates one key per pod origin, persists it 0600, and reuses it", async () => {
    const { pairingKeyFor } = await import("../../services/bridge-pairing.js");
    const k1 = pairingKeyFor("https://podA-3000.proxy.runpod.net/some/path");
    const again = pairingKeyFor("https://PODA-3000.proxy.runpod.net:443/");
    const other = pairingKeyFor("https://podB-3000.proxy.runpod.net");
    expect(k1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(again).toBe(k1);
    expect(other).not.toBe(k1);

    const file = process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE!;
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.keys["https://poda-3000.proxy.runpod.net"]).toBe(k1);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    // A fresh process (module reload) reads the same key back.
    vi.resetModules();
    const reloaded = await import("../../services/bridge-pairing.js");
    expect(reloaded.pairingKeyFor("https://podA-3000.proxy.runpod.net")).toBe(k1);
  });

  it("signs with the cross-repo contract vector the panel also tests", async () => {
    const { signBridgeUrl } = await import("../../services/bridge-pairing.js");
    expect(
      signBridgeUrl(
        "test-pairing-key-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "wss://shiny-otter.trycloudflare.com/?token=abc",
      ),
    ).toBe("de5f90d11c9c7e38d7334f4ff924b15e1d84c7b953a59186ef2fa5db20f17c1d");
  });

  it("builds the pairing link with K in the fragment (never the query)", async () => {
    const { pairingLink } = await import("../../services/bridge-pairing.js");
    expect(pairingLink("https://pod-3000.proxy.runpod.net/x?y=1", "KEY_abc")).toBe(
      "https://pod-3000.proxy.runpod.net/#cmcp-pair=KEY_abc",
    );
  });
});

describe("pairing banner", () => {
  // The panel moved the pairing field: it is now a card at the top of the menu behind
  // the gear (panel#2362). Panels up to 0.15.189 still have it under
  // Settings → Advanced, so the banner has to work for both.
  it("says where the code goes in the panel, for the current and the older layout", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { announcePairingOnce, pairingKeyFor } = await import("../../services/bridge-pairing.js");
    const pod = "https://podid-3000.proxy.runpod.net";
    const key = pairingKeyFor(pod)!;
    announcePairingOnce(pod, key);

    const printed = stderr.mock.calls.map(([s]) => String(s)).join("");
    const lines = printed.split("\n");
    // The prose is hard-wrapped, so compare with the line breaks folded away.
    const prose = printed.replace(/\s+/g, " ");
    expect(prose).toContain("Press the gear at the top of the panel");
    expect(prose).toContain("pairing card");
    expect(prose).toContain("Panel 0.15.189 and older: Settings → Advanced → Pairing code.");
    // The bare code sits on a line of its own, so it copies without the label.
    expect(lines).toContain(`   ${key}`);
    // Every fixed line of prose fits inside the 68-column rule drawn above and below
    // it (lines carrying the pod's address or the key are as long as those are).
    for (const line of lines) {
      if (line.includes(key) || line.includes(pod)) continue;
      expect(line.length, line).toBeLessThanOrEqual(68);
    }
  });

  it("keeps the code and full remote addresses out of the desktop app's log", async () => {
    vi.stubEnv("COMFYUI_MCP_QUIET_PAIRING", "1");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { announcePairingOnce } = await import("../../services/bridge-pairing.js");
    announcePairingOnce("https://quietpod1234-3000.proxy.runpod.net", "SECRET_KEY");
    announcePairingOnce("https://remote.example", "SECRET_KEY");
    const printed = stderr.mock.calls.map(([s]) => String(s)).join("");
    expect(printed).toContain("https://quie…-3000.proxy.runpod.net");
    expect(printed).toContain("https://remo…");
    expect(printed).not.toMatch(/quietpod1234|remote\.example/);
    expect(printed).not.toContain("SECRET_KEY");
    expect(printed).not.toContain("cmcp-pair");
    vi.unstubAllEnvs();
  });

  it.each([undefined, "", "0"])("still prints the link and the code in a terminal (setting: %o)", async (value) => {
    vi.stubEnv("COMFYUI_MCP_QUIET_PAIRING", value);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { announcePairingOnce } = await import("../../services/bridge-pairing.js");
    announcePairingOnce("https://loud-3000.proxy.runpod.net", "SECRET_KEY");
    const lines = stderr.mock.calls.map(([s]) => String(s)).join("").split("\n");
    expect(lines).toContain("   https://loud-3000.proxy.runpod.net/#cmcp-pair=SECRET_KEY");
    expect(lines).toContain("   SECRET_KEY");
    vi.unstubAllEnvs();
  });
});

describe("advertiseBridge pairing proof", () => {
  function advertiseBody(fetchMock: ReturnType<typeof vi.fn>) {
    const call = fetchMock.mock.calls.find(([u]) => String(u).includes("/comfyui_mcp_panel/advertise_bridge"));
    expect(call).toBeTruthy();
    return JSON.parse(String((call as [string, RequestInit])[1].body));
  }

  it("signs an advertised wss:// URL with the pod origin's pairing key and prints the link once", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { advertiseBridge } = await import("../../services/secure-bridge.js");
    (await import("../../services/credential-addresses.js")).addComfyuiStart("https://podid-3000.proxy.runpod.net");
    const { pairingKeyFor } = await import("../../services/bridge-pairing.js");

    const pod = "https://podid-3000.proxy.runpod.net";
    const wss = "wss://shiny-otter.trycloudflare.com/?token=t0k";
    expect(await advertiseBridge(pod, wss)).toBe(true);
    expect(await advertiseBridge(pod, wss)).toBe(true);

    const key = pairingKeyFor(pod)!;
    const body = advertiseBody(fetchMock);
    expect(body.url).toBe(wss);
    expect(body.sig).toBe(createHmac("sha256", key).update(`cmcp-bridge-v1\n${wss}`).digest("hex"));

    const printed = stderr.mock.calls.map(([s]) => String(s)).join("");
    expect(printed).toContain(`${pod}/#cmcp-pair=${key}`);
    expect(printed.split("#cmcp-pair=").length - 1).toBe(1); // once per origin per process
  });

  it("a signature made for one URL does not verify another (no reuse for a forged URL)", async () => {
    const { signBridgeUrl } = await import("../../services/bridge-pairing.js");
    expect(signBridgeUrl("k".repeat(43), "wss://a.example/?token=1")).not.toBe(
      signBridgeUrl("k".repeat(43), "wss://evil.example/?token=1"),
    );
  });

  it("leaves a loopback ws:// advertisement unsigned (local path unchanged)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    const { advertiseBridge } = await import("../../services/secure-bridge.js");
    (await import("../../services/credential-addresses.js")).addComfyuiStart("https://podid-3000.proxy.runpod.net");
    await advertiseBridge("http://127.0.0.1:8188", "ws://127.0.0.1:9199", undefined, "ws://127.0.0.1:9199");
    const body = advertiseBody(fetchMock);
    expect(body).toEqual({ url: "ws://127.0.0.1:9199", local_url: "ws://127.0.0.1:9199" });
  });
});
