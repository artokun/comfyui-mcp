import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  bridgeProof,
  bridgeProofOk,
  noteAdvertisedTo,
  pairingKeyFor,
  resetPairingAnnouncementsForTests,
} from "../../services/bridge-pairing.js";
import { LOCALES } from "../../i18n/index.js";
import { createPanelHealer } from "../../services/panel-remote-heal.js";
import { advertisedUrl } from "../../services/secure-bridge.js";
import { UiBridge, type WaitingPage } from "../../services/ui-bridge.js";

const TOKEN = "the-real-token";
const TICKET = "the-ticket";
const POD = "https://pod.example";

describe("the pod gets a ticket, and a ticket alone opens nothing", () => {
  let dir: string;
  let bridge: UiBridge;
  let port: number;
  let waiting: WaitingPage[];
  const open: WebSocket[] = [];
  const savedPath = process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "bridge-ticket-"));
    process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE = join(dir, "pairing.json");
    resetPairingAnnouncementsForTests();
    waiting = [];
    port = 20000 + Math.floor(Math.random() * 20000);
    bridge = new UiBridge(port, TOKEN);
    bridge.useTicket({
      value: TICKET,
      proves: (proof) => bridgeProofOk(TICKET, proof),
      onWaiting: (page) => waiting.push(page),
    });
    bridge.start();
    expect(await bridge.whenReady()).toBe(true);
  });

  afterEach(async () => {
    for (const s of open.splice(0)) s.terminate();
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    if (savedPath === undefined) delete process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE;
    else process.env.COMFYUI_MCP_BRIDGE_PAIRING_FILE = savedPath;
  });

  const dial = (token: string): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`);
      open.push(s);
      s.once("open", () => resolve(s));
      s.once("error", reject);
    });
  const hello = (s: WebSocket, extra: object = {}): void =>
    s.send(JSON.stringify({ type: "hello", tab_id: "t1", title: "wf", panel_version: "1.2.1", ...extra }));
  const tabs = (): string[] => bridge.tabs().map((t) => t.tab_id);
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 80));

  it("keeps a connection without a proof out, whatever it sends", async () => {
    noteAdvertisedTo(POD, pairingKeyFor(POD)!);
    const s = await dial(TICKET);
    const replies: string[] = [];
    s.on("message", (m) => replies.push(String(m)));
    hello(s);
    s.send(JSON.stringify({ type: "user_message", text: "hi" }));
    s.send(JSON.stringify({ type: "list_tabs" }));
    hello(s, { bridge_proof: "0".repeat(64) });
    await settle();
    expect(tabs()).toEqual([]);
    expect(replies).toEqual([]);
    expect(waiting).toHaveLength(2);
    expect(waiting[0]?.panelVersion).toBe("1.2.1");
  });

  it("asks a waiting page to reload, and nothing else", async () => {
    const s = await dial(TICKET);
    const got = new Promise<string>((r) => s.once("message", (m) => r(String(m))));
    hello(s);
    await settle();
    void waiting[0]?.reload();
    expect(JSON.parse(await got)).toMatchObject({ cmd: "soft_reload", scope: "frontend" });
  });

  it("can put a line in a waiting page's chat without letting it in", async () => {
    const s = await dial(TICKET);
    const got = new Promise<string>((r) => s.once("message", (m) => r(String(m))));
    hello(s, { locale: "fr" });
    await expect.poll(() => waiting.length).toBe(1);
    expect(waiting[0]?.locale).toBe("fr");
    expect(waiting[0]?.say("update it")).toBe(true);
    expect(JSON.parse(await got)).toEqual({ type: "say", text: "update it" });
    expect(tabs()).toEqual([]);
    s.close();
    await expect.poll(() => waiting[0]?.say("again")).toBe(false);
  });

  it("tells a page that can't reload what to do, in its own language", async () => {
    const heal = createPanelHealer({
      target: () => ({ base: POD, holds: () => true }),
      disabled: () => false,
      installedVersion: async () => "1.3.0",
      availableVersion: async () => "1.3.0",
    });
    const lines = new Map<string, string>();
    for (const locale of LOCALES) {
      const s = await dial(TICKET);
      const got: Array<Record<string, unknown>> = [];
      s.on("message", (m) => got.push(JSON.parse(String(m)) as Record<string, unknown>));
      hello(s, { tab_id: locale, locale });
      await expect.poll(() => waiting.some((w) => w.tabId === locale)).toBe(true);
      const page = waiting.find((w) => w.tabId === locale)!;
      // The page is asked for real, and stays, as one with unsaved changes does.
      await heal({ ...page, origin: POD, reload: async () => (void page.reload(), false) });
      await expect.poll(() => got.length).toBe(2);
      expect(got[0]).toMatchObject({ cmd: "soft_reload", scope: "frontend" });
      expect(got[1]?.type).toBe("say");
      lines.set(locale, String(got[1]?.text));
    }
    expect(lines.get("en")).toBe("The panel is updated. Reload this page; save your workflow first if you changed it.");
    expect(new Set(lines.values()).size).toBe(LOCALES.length); // none falls back to English
    for (const line of lines.values()) expect(line).not.toMatch(/[{}]|say\./);
  });

  it("admits the browser that holds the pairing key", async () => {
    noteAdvertisedTo(POD, pairingKeyFor(POD)!);
    const s = await dial(TICKET);
    hello(s, { bridge_proof: bridgeProof(pairingKeyFor(POD)!, TICKET) });
    await expect.poll(tabs).toEqual(["t1"]);
    expect(waiting).toEqual([]);
  });

  it("does not take a proof made with another pod's key", async () => {
    noteAdvertisedTo(POD, pairingKeyFor(POD)!);
    const s = await dial(TICKET);
    hello(s, { bridge_proof: bridgeProof(pairingKeyFor("https://other.example")!, TICKET) });
    await settle();
    expect(tabs()).toEqual([]);
  });

  it("still admits the token the user pastes by hand, and refuses anything else", async () => {
    hello(await dial(TOKEN));
    await expect.poll(tabs).toEqual(["t1"]);
    await expect(dial("wrong")).rejects.toThrow(/401/);
  });

  it("applies the same rule on the tunnel's own listener, and only when asked", async () => {
    await bridge.addListener("127.0.0.1", port + 1, "tunnel-token", true);
    await bridge.addListener("127.0.0.1", port + 2, "pair-token");
    const s = new WebSocket(`ws://127.0.0.1:${port + 1}/?token=${TICKET}`);
    open.push(s);
    await new Promise((r) => s.once("open", r));
    hello(s);
    await settle();
    expect(tabs()).toEqual([]);
    const phone = new WebSocket(`ws://127.0.0.1:${port + 2}/?token=${TICKET}`);
    open.push(phone);
    await expect(new Promise((_, reject) => phone.once("error", reject))).rejects.toThrow(/401/);
  });

  const closed = (s: WebSocket): Promise<number> => new Promise((r) => s.once("close", (code) => r(code)));

  it.each([
    ["malformed", (s: WebSocket) => (s as unknown as { _socket: { write(b: Buffer): void } })._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]))],
    ["oversized", (s: WebSocket) => s.send("x".repeat(2 * 1024 * 1024))],
  ])("drops a %s frame without taking the process down", async (_name, send) => {
    for (const token of _name === "malformed" ? [TICKET, TOKEN] : [TICKET]) {
      const s = await dial(token);
      s.on("error", () => {});
      const gone = closed(s);
      send(s);
      await gone;
    }
    hello(await dial(TOKEN));
    await expect.poll(tabs).toEqual(["t1"]);
  });

  it.each(["silent", "speaking"])("lets a paired browser in when %s strangers fill the room", async (kind) => {
    noteAdvertisedTo(POD, pairingKeyFor(POD)!);
    const fill = async (n: number): Promise<void> => {
      for (let i = 0; i < n; i += 1) {
        const x = await dial(TICKET);
        if (kind === "speaking") hello(x);
      }
    };
    await fill(130);
    await settle();
    const s = await dial(TICKET); // connected, and silent while more strangers arrive
    await fill(20);
    hello(s, { bridge_proof: bridgeProof(pairingKeyFor(POD)!, TICKET) });
    await expect.poll(tabs).toEqual(["t1"]);
    await settle();
    expect(open.filter((o) => o.readyState === WebSocket.OPEN).length).toBeLessThanOrEqual(129);
  });

  it("keeps only a digest of an oversized tab id, and one page per connection", async () => {
    const s = await dial(TICKET);
    hello(s, { tab_id: "x".repeat(300) });
    hello(s, { tab_id: "second" });
    await expect.poll(() => waiting.length).toBe(2);
    expect(waiting[0].tabId).toMatch(/^[0-9a-f]{64}$/);
    expect(waiting.map((p) => p.here())).toEqual([false, true]);
  });

  it("still takes large frames once a browser has proved itself", async () => {
    noteAdvertisedTo(POD, pairingKeyFor(POD)!);
    const s = await dial(TICKET);
    hello(s, { bridge_proof: bridgeProof(pairingKeyFor(POD)!, TICKET) });
    s.send(JSON.stringify({ type: "noop", pad: "x".repeat(3 * 1024 * 1024) }));
    await settle();
    await settle();
    expect(s.readyState).toBe(WebSocket.OPEN);
    expect(tabs()).toEqual(["t1"]);
  });

  it("cuts off a page that keeps guessing", async () => {
    const s = await dial(TICKET);
    const gone = closed(s);
    for (let i = 0; i < 25; i += 1) hello(s, { bridge_proof: "0".repeat(64) });
    await gone;
    expect(waiting).toHaveLength(20);
  });

  it("tells the updater where the page came from and whether it knows about proofs", async () => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/?token=${TICKET}`, { origin: POD });
    open.push(s);
    await new Promise((r) => s.once("open", r));
    hello(s, { bridge_proof_v: 1 });
    await settle();
    expect(waiting[0]).toMatchObject({ origin: `${POD}:443`, canProve: true });
  });

  it("puts the ticket in the pod's URL, never the token", () => {
    const url = advertisedUrl(`wss://a.example/?token=${TOKEN}`, TICKET);
    expect(url).toBe(`wss://a.example/?token=${TICKET}&proof=1`);
    expect(advertisedUrl("wss://a.example/", TICKET, "ws://127.0.0.1:9199")).toMatch(/&proof=1&local=9199$/);
  });

  it("pins the proof the panel computes", () => {
    expect(bridgeProof("test-pairing-key-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "ticket")).toBe(
      "5842732162316927ccc420b68b3973662485ad789752992a88b457c731a33624",
    );
  });
});
