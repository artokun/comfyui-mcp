import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { modelServerFrames } from "../../orchestrator/model-server-frames.js";
import { probeOk } from "../../orchestrator/probe-ok.js";
import { comfyuiTargetsSoFar, setComfyuiTarget } from "../../config.js";
import { MODEL_SERVER_FRAMES, NO_ANSWER, ScanQueue } from "../../services/model-server-gate.js";
import { hasKeyEntry, modelServerKey, noteModelServerKey, resetModelServerKeysForTests, saveModelServerKey } from "../../services/model-server-keys.js";
import { judgeHelloRetarget } from "../../services/hello-retarget.js";
import type { ModelServerScan } from "../../services/model-server-scan.js";
import { UiBridge, type PanelEvent } from "../../services/ui-bridge.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home: string;
const bridges: UiBridge[] = [];
const sockets: WebSocket[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "model-server-gate-"));
  vi.stubEnv("COMFYUI_MCP_ENV_FILE", join(home, ".env"));
  vi.stubEnv("COMFYUI_URL", "");
  resetModelServerKeysForTests();
  expect(comfyuiTargetsSoFar()[0]).toBe("http://127.0.0.1:8188");
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await Promise.all(bridges.splice(0).map((b) => b.stop()));
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const freePort = () => new Promise<number>((done) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => done(port));
  });
});

const FOUND: ModelServerScan = { status: "found", address: "http://gpu-box:11434", api: "ollama", models: [{ id: "chat" }] };

async function start(token?: string) {
  const port = await freePort();
  const bridge = new UiBridge(port, token);
  bridges.push(bridge);
  bridge.start();
  await bridge.whenReady();
  const scan = vi.fn(async (_address: string, _signal: AbortSignal) => FOUND);
  const forgotten = vi.fn();
  const autoModelOf = vi.fn(async (): Promise<string | null | undefined> => "chat");
  const frame = modelServerFrames({ autoModelOf, forgotten, scan, originWaitMs: 300 });
  bridge.onPanelMessage = (event: PanelEvent) => {
    const asker = bridge.asker(event);
    if (asker && MODEL_SERVER_FRAMES.has(event.type)) void frame(asker, event);
  };
  return {
    bridge, scan, forgotten, autoModelOf,
    async connect(tabId: string, opts: { origin?: string; headless?: boolean } = {}) {
      const got: Array<Record<string, unknown>> = [];
      const socket = new WebSocket(`ws://127.0.0.1:${port}/${token ? `?token=${token}` : ""}`, { origin: opts.origin });
      sockets.push(socket);
      socket.on("message", (raw) => got.push(JSON.parse(String(raw)) as Record<string, unknown>));
      await new Promise((done, fail) => socket.once("open", done).once("error", fail));
      const send = (f: object) => socket.send(JSON.stringify(f));
      send({ type: "hello", tab_id: tabId, title: "wf", ...(opts.headless ? { headless: true } : {}) });
      await vi.waitFor(() => expect(bridge.tabs().some((t) => t.tab_id === tabId)).toBe(true));
      return {
        send, got,
        async ask(address: string) {
          const cid = Math.random().toString(36);
          send({ type: "scan_model_server", cid, address });
          return vi.waitFor(() => {
            const answer = got.find((f) => f.type === "model_server_scan" && f.cid === cid);
            expect(answer).toBeDefined();
            const { type: _, cid: __, ...scan } = answer!;
            return scan;
          });
        },
      };
    },
  };
}

it("the panel's page gets the answer, also under this computer's other name", async () => {
  const at = await start();
  expect(await (await at.connect("a", { origin: "http://127.0.0.1:8188" })).ask("gpu-box")).toEqual({ ...FOUND, auto: "chat" });
  expect(await (await at.connect("b", { origin: "http://localhost:8188" })).ask("gpu-box")).toEqual({ ...FOUND, auto: "chat" });
});

it("another page and a program get one and the same answer, and nothing is asked", async () => {
  const at = await start();
  const page = await at.connect("page", { origin: "http://localhost:3000" });
  const program = await at.connect("program");
  for (const sender of [page, program]) {
    for (const address of ["gpu-box", "127.0.0.1:22", "169.254.169.254", "nonsense here"]) expect(await sender.ask(address)).toEqual(NO_ANSWER);
  }
  expect(at.scan).not.toHaveBeenCalled();
});

it("the answer goes to the page that asked, and to no other on the same tab", async () => {
  const at = await start();
  const desk = await at.connect("desk", { origin: "http://127.0.0.1:8188" });
  const phone = await at.connect("phone", { origin: "http://127.0.0.1:8188", headless: true });
  phone.send({ type: "attach_tab", tab_id: "desk" });
  await desk.ask("gpu-box");
  expect(phone.got.some((f) => f.type === "model_server_scan")).toBe(false);
});

it("over a connection with a token, a page with another name of this computer counts", async () => {
  const at = await start("made-up-token");
  expect(await (await at.connect("pod", { origin: "https://pod-8188.proxy.example" })).ask("gpu-box")).toEqual({ ...FOUND, auto: "chat" });
});

it("a page counts once the bridge has gone to its ComfyUI, if one answers there", async () => {
  const comfyui = createHttpServer((_, res) => res.end(JSON.stringify({ system: {}, devices: [] })));
  await new Promise<void>((done) => comfyui.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(comfyui.address() as AddressInfo).port}`;
  const silent = `http://127.0.0.1:${await freePort()}`;
  try {
    const at = await start();
    const [page, other] = [await at.connect("page", { origin }), await at.connect("other", { origin: silent })];
    setTimeout(() => (setComfyuiTarget(origin), setComfyuiTarget(silent)), 50);
    expect(await Promise.all([page.ask("gpu-box"), other.ask("gpu-box")])).toEqual([{ ...FOUND, auto: "chat" }, NO_ANSWER]);
  } finally {
    setComfyuiTarget("http://127.0.0.1:8188");
    comfyui.close();
  }
});

it.each([
  ["ComfyUI is up, and its server answers", true, true, "healthy"],
  ["ComfyUI is up, and its server is silent", true, false, "vetoed-unreachable"],
  ["ComfyUI restarts, and its server answers", false, true, "healthy"],
  ["ComfyUI restarts, and its server is silent", false, false, "current-also-unreachable"],
])("a page on another port that names itself in its hello gets nothing: %s", async (_, comfyuiUp, pageUp, reason) => {
  const answers: Array<import("node:http").Server> = [];
  const serve = async (up: boolean, body: object) => {
    if (!up) return `http://127.0.0.1:${await freePort()}`;
    const server = createHttpServer((_req, res) => res.end(JSON.stringify(body)));
    answers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  try {
    const current = await serve(comfyuiUp, { system: {}, devices: [] });
    const origin = await serve(pageUp, { hello: "from some other program" });
    setComfyuiTarget(current);
    const at = await start();
    const address = "http://gpu-box:11434";
    saveModelServerKey(address, "made-up");
    const page = await at.connect("page", { origin });
    // What the orchestrator does with a hello that names a ComfyUI.
    const verdict = await judgeHelloRetarget({ helloUrl: origin, currentUrl: current, observedOrigin: at.bridge.tabServerOrigin("page"), probe: (url) => probeOk(url, 1_000) });
    expect(verdict).toMatchObject({ reason });
    if (verdict.apply) setComfyuiTarget(origin);
    page.send({ type: "want_model_server_key", address: "http://planted:11434" });
    page.send({ type: "save_model_server_key", address, value: "made-up-planted" });
    page.send({ type: "save_model_server_key", address, clear: true });
    page.send({ type: "forget_model_server", address });
    expect(await page.ask("gpu-box")).toEqual(NO_ANSWER);
    await new Promise((done) => setTimeout(done, 100));
    expect(at.scan).not.toHaveBeenCalled();
    expect([modelServerKey(address), hasKeyEntry("http://planted:11434"), at.forgotten.mock.calls]).toEqual(["made-up", false, []]);
    expect(page.got.some((f) => f.type === "model_server_key_entry")).toBe(false);
  } finally {
    setComfyuiTarget("http://127.0.0.1:8188");
    for (const server of answers) server.close();
  }
});

it("says what Auto would use, unless that takes too long", async () => {
  const at = await start();
  const panel = await at.connect("panel", { origin: "http://127.0.0.1:8188" });
  at.autoModelOf.mockResolvedValueOnce(null);
  expect(await panel.ask("gpu-box")).toEqual({ ...FOUND, auto: null });
  at.autoModelOf.mockRejectedValueOnce(new Error("down"));
  expect(await panel.ask("gpu-box")).toEqual(FOUND);
  at.autoModelOf.mockReturnValueOnce(new Promise(() => {}));
  panel.send({ type: "scan_model_server", cid: "slow", address: "gpu-box" });
  await vi.waitFor(() => expect(panel.got.find((f) => f.cid === "slow")).toEqual({ type: "model_server_scan", cid: "slow", ...FOUND }), 2500);
  at.scan.mockResolvedValueOnce({ ...FOUND, status: "empty", models: [] });
  expect(await panel.ask("gpu-box")).not.toHaveProperty("auto");
});

it("only the panel adds, forgets and restores a key's entry", async () => {
  const at = await start();
  const address = "http://gpu-box:11434";
  const other = await at.connect("page", { origin: "http://localhost:3000" });
  saveModelServerKey(address, "made-up");
  other.send({ type: "forget_model_server", address });
  other.send({ type: "want_model_server_key", address: "http://planted:11434" });
  await other.ask("x");
  expect([modelServerKey(address), hasKeyEntry("http://planted:11434")]).toEqual(["made-up", false]);

  const panel = await at.connect("panel", { origin: "http://127.0.0.1:8188" });
  panel.send({ type: "forget_model_server", address });
  await panel.ask("x");
  expect([modelServerKey(address), at.forgotten.mock.calls]).toEqual([undefined, [[address]]]);
  other.send({ type: "restore_model_server", address });
  await other.ask("x");
  expect(modelServerKey(address)).toBeUndefined();
  panel.send({ type: "restore_model_server", address });
  panel.send({ type: "want_model_server_key", address: "http://new-box:11434" });
  await panel.ask("x");
  expect([modelServerKey(address), hasKeyEntry("http://new-box:11434")]).toEqual(["made-up", true]);
  noteModelServerKey(address, "accepted");
});

it("a key can be saved over the panel's own connection, and only there", async () => {
  vi.stubGlobal("fetch", async (_: string, init?: RequestInit) =>
    new Headers(init?.headers).get("authorization") === "Bearer made-up-right" ? Response.json({ data: [{ id: "chat" }] }) : new Response("{}", { status: 401 }));
  try {
    const at = await start();
    // Not a name: looking one up that doesn't exist takes seconds on Windows.
    const address = "http://192.168.1.20:11434/v1";
    const answers = () => [...other.got, ...panel.got].filter((f) => f.type === "model_server_key_entry");
    const other = await at.connect("page", { origin: "http://localhost:3000" });
    const panel = await at.connect("panel", { origin: "http://127.0.0.1:8188" });
    other.send({ type: "save_model_server_key", cid: "x", address, value: "made-up-planted" });
    await other.ask("x");
    expect([modelServerKey(address), answers()]).toEqual([undefined, []]);
    const steps: Array<[object, object]> = [
      [{ type: "want_model_server_key" }, { entry: { id: "ollama:http://192.168.1.20:11434", label: "Ollama · 192.168.1.20", set: false, masked: null, state: "missing" } }],
      [{ value: "not a key" }, { ok: false }],
      [{ value: "made-up-wrong" }, { ok: true, state: "refused" }],
      [{ value: "made-up-right" }, { ok: true, state: "accepted" }],
      [{ clear: true }, { ok: true, cleared: true }],
    ];
    for (const [i, [frame, answer]] of steps.entries()) {
      panel.send({ type: "save_model_server_key", cid: String(i), address, ...frame });
      await vi.waitFor(() => expect(answers()).toHaveLength(i + 1));
      expect(answers()[i]).toMatchObject({ cid: String(i), ...answer });
    }
    expect(JSON.stringify(answers())).not.toContain("made-up-");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a cancelled scan ends, and nothing comes back for it", async () => {
  const at = await start();
  const ended = vi.fn();
  at.scan.mockImplementationOnce((_address, signal) => new Promise((done) => signal.addEventListener("abort", () => (ended(), done(FOUND)))));
  const panel = await at.connect("panel", { origin: "http://127.0.0.1:8188" });
  panel.send({ type: "scan_model_server", cid: "slow", address: "gpu-box" });
  await vi.waitFor(() => expect(at.scan).toHaveBeenCalled());
  panel.send({ type: "cancel_model_server_scan", cid: "slow" });
  await vi.waitFor(() => expect(ended).toHaveBeenCalled());
  await panel.ask("gpu-box");
  expect(panel.got.filter((f) => f.type === "model_server_scan")).toHaveLength(1);
});

it("8 scans run at once, the newest of the others is next, and 40 wait", async () => {
  const queue = new ScanQueue();
  const ran: number[] = [];
  const finish: Array<() => void> = [];
  const results = Array.from({ length: 50 }, (_, i) => queue.run(() => (ran.push(i), new Promise<number>((done) => finish.push(() => done(i))))));
  await new Promise((done) => setTimeout(done));
  expect(ran).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect([await results[8], await results[9]]).toEqual([undefined, undefined]);
  finish[0]();
  await results[0];
  await new Promise((done) => setTimeout(done));
  expect(ran.slice(8)).toEqual([49]);
});

it("60 in 10 seconds, and then the next ones wait", async () => {
  vi.useFakeTimers();
  try {
    const queue = new ScanQueue();
    let ran = 0;
    for (let i = 0; i < 60; i++) await queue.run(async () => ran++);
    void queue.run(async () => ran++);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(ran).toBe(60);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(ran).toBe(61);
  } finally {
    vi.useRealTimers();
  }
});
