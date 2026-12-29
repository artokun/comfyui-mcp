import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import WebSocket from "ws";
import { resetClient } from "../../comfyui/client.js";
import { getComfyUIBaseUrl, setComfyuiTarget } from "../../config.js";
import { UiBridge } from "../../services/ui-bridge.js";
import {
  answerRecoverSaveFrame,
  handleRecoverSaveFrame,
  recoverSaveAck,
  type RecoverSaveFrame,
} from "../../services/workflow-recover-save.js";

const target = { url: "" };
const before = getComfyUIBaseUrl();
const pointAt = (url: string) => {
  target.url = url;
  setComfyuiTarget(url);
  resetClient();
};

const PATH = "workflows/편집 중.json";
const graph = (id: string, nodes: number) =>
  JSON.stringify({ nodes: Array(nodes).fill({ id: 1 }), links: [], extra: { comfyui_mcp: { workflow_uuid: id } } });
const OLD = graph("a", 1);
const NEW = graph("a", 2);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const frame = (over = {}) => ({ cid: "c1", path: PATH, baseline_sha256: sha(OLD), graph_json: NEW, ...over });

/** ComfyUI's userdata routes over one Map, as far as a save uses them. */
let files: Map<string, string>;
let gets: string[];
let posts: Array<{ url: string; user: string | undefined }>;
let onPost: (() => number | undefined | Promise<number | undefined>) | undefined;
let afterRead: (() => void) | undefined;
/** What answers at /system_stats, as a ComfyUI does. */
const STATS = '{"system":{},"devices":[]}';
let stats: string;
let server: Server;

beforeEach(async () => {
  files = new Map([[PATH, OLD]]);
  posts = [];
  gets = [];
  stats = STATS;
  onPost = afterRead = undefined;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/system_stats") return void res.end(stats);
    // A proxy may forward only `/api/*`, so nothing else is answered here.
    if (!url.pathname.startsWith("/api/userdata/")) return void res.writeHead(404).end();
    const name = decodeURIComponent(url.pathname.slice("/api/userdata/".length));
    if (req.method === "GET") {
      gets.push(String(req.url));
      const content = files.get(name);
      afterRead?.();
      res.writeHead(content === undefined ? 404 : 200).end(content);
      return;
    }
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk as Buffer);
    posts.push({ url: String(req.url), user: req.headers["comfy-user"] as string | undefined });
    const status = await onPost?.();
    if (!status) files.set(name, Buffer.concat(body).toString("utf8"));
    res.writeHead(status ?? 200).end("{}");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  pointAt(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});

afterAll(() => pointAt(before));

const ask = (over = {}, deps = {}) => answerRecoverSaveFrame(frame(over), { tabOrigin: target.url, ...deps });

describe("workflow_recover_save", () => {
  it("saves the exact graph through ComfyUI's own route", async () => {
    expect(await ask()).toEqual({ type: "workflow_recover_save_result", cid: "c1", ok: true });
    expect(files.get(PATH)).toBe(NEW);
    const url = `/api/userdata/${encodeURIComponent(PATH)}`;
    expect(gets.map((sent) => sent.split("?")[0])).toEqual([url, url]);
    expect(posts).toHaveLength(1);
    expect(posts[0].url.split("?")[0]).toBe(url);
    expect(new URL(posts[0].url, target.url).searchParams.get("overwrite")).toBe("true");
  });

  it("saves as the user of the page", async () => {
    await ask({ comfy_user: "art_1" });
    expect(posts[0].user).toBe("art_1");
  });

  it("writes nothing when the graph is already there", async () => {
    files.set(PATH, NEW);
    expect((await ask()).ok).toBe(true);
    expect(posts).toEqual([]);
  });

  it.each([
    ["the file changed", graph("a", 9), "changed"],
    ["another workflow is there", OLD.replace('"a"', '"b"'), "changed"],
    ["the answer isn't a workflow", "<html>sign in</html>", "refused"],
  ])("replaces nothing when %s", async (_, content, code) => {
    files.set(PATH, content);
    expect(await ask({ baseline_sha256: code === "refused" ? sha(content) : sha(OLD) })).toMatchObject({ ok: false, code });
    expect(posts).toEqual([]);
    expect(files.get(PATH)).toBe(content);
  });

  it("refuses another workflow's graph for an unchanged file", async () => {
    expect(await ask({ graph_json: graph("b", 2) })).toMatchObject({ ok: false, code: "changed" });
    expect(files.get(PATH)).toBe(OLD);
  });

  it("creates no file", async () => {
    files.clear();
    expect(await ask()).toMatchObject({ ok: false, code: "not_found", status: 404 });
    expect(files.size).toBe(0);
  });

  it.each([
    "x.json", "other/x.json", "workflows/../x.json", "workflows//x.json", "workflows/x.txt",
    "workflows/a\\b.json", "workflows/a:b.json", "workflows/%2e.json", "workflows/a /b.json", 7, undefined,
  ])("refuses the path %s", async (path) => {
    expect(await ask({ path })).toMatchObject({ ok: false, code: "bad_request" });
    expect(posts).toEqual([]);
  });

  it.each([
    { graph_json: "{" }, { graph_json: '{"nodes":[]}' }, { graph_json: "null" }, { graph_json: 1 },
    { baseline_sha256: "x" }, { baseline_sha256: undefined }, { comfy_user: "a\r\nX: 1" }, { comfy_user: 1 },
  ])("refuses the request %j", async (over) => {
    expect(await ask(over)).toMatchObject({ ok: false, code: "bad_request" });
    expect(posts).toEqual([]);
  });

  it("refuses more than 16 MB", async () => {
    const big = JSON.stringify({ nodes: [], links: [], x: "a".repeat(16 * 1024 * 1024) });
    expect(await ask({ graph_json: big })).toMatchObject({ ok: false, code: "too_large" });
  });

  it.each([
    ["the same page under localhost", (url: string) => url.replace("127.0.0.1", "localhost"), true],
    ["a page opened through a tunnel", () => "https://comfy.example", true],
    ["a page of another local ComfyUI", () => "http://127.0.0.1:1", false],
    ["no page", () => undefined, false],
  ])("%s: may save %#", async (_, origin, allowed) => {
    const reply = await ask({}, { tabOrigin: origin(target.url) });
    expect(reply.ok).toBe(allowed);
    if (!allowed) expect(reply.code).toBe("other_comfyui");
    expect(files.get(PATH)).toBe(allowed ? NEW : OLD);
  });

  it("doesn't save a local tab's workflow on a pod the user connected to", async () => {
    const tabOrigin = target.url;
    pointAt("https://pod.example");
    expect(await ask({}, { tabOrigin })).toMatchObject({ ok: false, code: "other_comfyui" });
  });

  it("stops when the user connects to another ComfyUI during the read", async () => {
    afterRead = () => pointAt("http://127.0.0.1:1");
    expect(await ask({}, { tabOrigin: target.url })).toMatchObject({ ok: false, code: "other_comfyui" });
    expect(posts).toEqual([]);
  });

  it("says so when ComfyUI refuses, or doesn't keep the file", async () => {
    onPost = () => 400;
    expect(await ask()).toMatchObject({ ok: false, code: "refused", status: 400 });
    onPost = () => 200;
    expect(await ask()).toMatchObject({ ok: false, code: "not_confirmed" });
  });

  it("gives up in time, and the next save still runs", async () => {
    let release = (): void => undefined;
    onPost = () => new Promise((ok) => { release = () => ok(400); });
    expect(await ask({}, { deadlineMs: 100 })).toMatchObject({ ok: false, code: "unreachable" });
    release();
    onPost = undefined;
    expect((await ask()).ok).toBe(true);
  });

  it("lets only one of two saves from the same old file through", async () => {
    const other = graph("a", 3);
    const replies = await Promise.all([ask(), ask({ graph_json: other })]);
    expect(replies.map((reply) => reply.code)).toEqual([undefined, "changed"]);
    expect(files.get(PATH)).toBe(NEW);
  });

  it("confirms the receipt with the request's id only", () => {
    expect(recoverSaveAck({ cid: "c1" })).toEqual({ type: "workflow_recover_save_ack", cid: "c1" });
    expect(recoverSaveAck({ cid: 1 })).toEqual({ type: "workflow_recover_save_ack" });
  });
});

describe("the bridge's handler", () => {
  let bridge: UiBridge;
  let port: number;
  const sockets: WebSocket[] = [];
  let work: Promise<void> | undefined;

  beforeEach(async () => {
    for (let attempt = 0; ; attempt++) {
      const free = createServer();
      await new Promise<void>((ok) => free.listen(0, "127.0.0.1", ok));
      port = (free.address() as AddressInfo).port;
      await new Promise((ok) => free.close(ok));
      bridge = new UiBridge(port);
      bridge.start();
      if (await bridge.whenReady()) break;
      await bridge.stop();
      if (attempt > 4) throw new Error("no free port");
    }
    bridge.onPanelMessage = (event) => {
      if (event.type === "workflow_recover_save" && event.tab_id) {
        work = handleRecoverSaveFrame(bridge.asker(event)!, event.tab_id, event as RecoverSaveFrame);
      }
    };
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await bridge.stop();
  });

  /** A panel tab whose page came from `origin`, and the save frames it receives. */
  async function tab(id: string, origin: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
    sockets.push(socket);
    const got: Array<Record<string, unknown>> = [];
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (String(message.type).startsWith("workflow_recover_save")) got.push(message);
    });
    await new Promise((ok, no) => socket.once("open", ok).once("error", no));
    socket.send(JSON.stringify({ type: "hello", tab_id: id, title: id }));
    await expect.poll(() => bridge.tabs().some((known) => known.tab_id === id)).toBe(true);
    return { got, send: (sent: object) => socket.send(JSON.stringify(sent)), save: (over = {}) => socket.send(JSON.stringify({ type: "workflow_recover_save", tab_id: id, ...frame(over) })) };
  }

  it("sends the receipt before the work is done, and both only to the tab that asked", async () => {
    let release = (): void => undefined;
    onPost = () => new Promise((ok) => { release = () => ok(undefined); });
    const asking = await tab("tab-a", target.url);
    const other = await tab("tab-b", target.url);
    asking.save();
    await expect.poll(() => posts.length).toBe(1);
    await expect.poll(() => asking.got).toEqual([{ type: "workflow_recover_save_ack", cid: "c1" }]);
    expect(files.get(PATH)).toBe(OLD);
    release();
    await expect.poll(() => asking.got.length).toBe(2);
    expect(asking.got[1]).toEqual({ type: "workflow_recover_save_result", cid: "c1", ok: true });
    expect(files.get(PATH)).toBe(NEW);
    expect(other.got).toEqual([]);
  });

  it("goes by the address the browser stated, not by one in the request", async () => {
    const asking = await tab("tab-a", "http://127.0.0.1:1");
    asking.save({ comfyui_url: target.url, origin: target.url, tabOrigin: target.url });
    await expect.poll(() => asking.got.length).toBe(2);
    expect(asking.got[1]).toMatchObject({ ok: false, code: "other_comfyui" });
    await work;
    expect(gets).toEqual([]);
    expect(posts).toEqual([]);
  });

  it("answers the connection that asked, also when it mirrors another tab", async () => {
    const own = await tab("tab-a", target.url);
    const viewer = await tab("tab-b", "http://localhost:3000");
    viewer.send({ type: "attach_tab", target_tab_id: "tab-a", tab_id: "tab-b" });
    await new Promise((ok) => setTimeout(ok, 100));
    viewer.save();
    await expect.poll(() => viewer.got.length).toBe(2);
    expect(viewer.got[1]).toMatchObject({ ok: false, code: "other_comfyui" });
    expect(own.got).toEqual([]);
    expect([gets, posts]).toEqual([[], []]);
    own.save();
    await expect.poll(() => own.got.length).toBe(2);
    expect(own.got[1]).toMatchObject({ ok: true });
    expect(viewer.got).toHaveLength(2);
  });

  it("saves for a page whose hello set the target only when a ComfyUI answers there", async () => {
    // The orchestrator follows a hello's comfyui_url with setComfyuiTarget, as beforeEach did.
    const asking = await tab("tab-a", target.url);
    for (stats of ["<html>", "{}", '{"system":{}}']) {
      asking.got.length = 0;
      asking.save();
      await expect.poll(() => asking.got.length).toBe(2);
      expect(asking.got[1], stats).toMatchObject({ ok: false, code: "other_comfyui" });
    }
    expect([gets, posts]).toEqual([[], []]);
    stats = STATS;
    asking.save();
    await expect.poll(() => asking.got.length).toBe(4);
    expect(asking.got[3]).toMatchObject({ ok: true });
  });

  it("saves for a folder on another port only in that folder's own server", async () => {
    const asked: string[] = [];
    const folder = createServer((req, res) => {
      asked.push(`${req.method} ${String(req.url).split("?")[0]}`);
      if (req.url === "/system_stats") res.end(STATS); else res.writeHead(404).end();
    });
    await new Promise<void>((ok) => folder.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(folder.address() as AddressInfo).port}`;
    const real = target.url;
    try {
      const asking = await tab("tab-a", url);
      asking.save(); // while the target is still the real ComfyUI
      await expect.poll(() => asking.got.length).toBe(2);
      expect(asking.got[1]).toMatchObject({ ok: false, code: "other_comfyui" });
      pointAt(url); // its hello did that
      asking.save();
      await expect.poll(() => asking.got.length).toBe(4);
      expect(asking.got[3]).toMatchObject({ ok: false, code: "not_found" });
      expect(asked).toEqual(["GET /system_stats", `GET /api/userdata/${encodeURIComponent(PATH)}`]);
      expect([gets, posts, files.get(PATH)]).toEqual([[], [], OLD]);
    } finally {
      pointAt(real);
      folder.closeAllConnections();
      await new Promise((ok) => folder.close(ok));
    }
  });

  it("SOURCE: the orchestrator gives the request to this handler", () => {
    const source = readFileSync(new URL("../../orchestrator/index.ts", import.meta.url), "utf8");
    const start = source.indexOf('if (event.type === "workflow_recover_save" && event.tab_id) {');
    const generic = source.indexOf('if (event.type !== "user_message" || !event.tab_id) {');
    expect(start).toBeGreaterThan(-1);
    expect(generic).toBeGreaterThan(start); // everything after this line is dropped
    expect(source.slice(start, generic)).toContain(
      "trackWork(() => handleRecoverSaveFrame(asker, tabId, event as RecoverSaveFrame))",
    );
  });
});
