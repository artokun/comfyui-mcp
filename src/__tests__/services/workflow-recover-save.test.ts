import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const target = vi.hoisted(() => ({ url: "" }));
vi.mock("../../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config.js")>()),
  getComfyUIBaseUrl: () => target.url,
}));
vi.mock("../../comfyui/client.js", () => ({
  comfyApiFetch: (route: string, init?: RequestInit) => fetch(`${target.url}/api${route}`, init),
}));

import { answerRecoverSaveFrame, recoverSaveAck } from "../../services/workflow-recover-save.js";

const PATH = "workflows/편집 중.json";
const graph = (id: string, nodes: number) =>
  JSON.stringify({ nodes: Array(nodes).fill({ id: 1 }), links: [], extra: { comfyui_mcp: { workflow_uuid: id } } });
const OLD = graph("a", 1);
const NEW = graph("a", 2);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const frame = (over = {}) => ({ cid: "c1", path: PATH, baseline_sha256: sha(OLD), graph_json: NEW, ...over });

/** ComfyUI's userdata routes over one Map, as far as a save uses them. */
let files: Map<string, string>;
let posts: Array<{ url: string; user: string | undefined }>;
let onPost: (() => number | undefined | Promise<number | undefined>) | undefined;
let afterRead: (() => void) | undefined;
let server: Server;

beforeEach(async () => {
  files = new Map([[PATH, OLD]]);
  posts = [];
  onPost = afterRead = undefined;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const name = decodeURIComponent(url.pathname.slice("/api/userdata/".length));
    if (req.method === "GET") {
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
  target.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});

const ask = (over = {}, deps = {}) => answerRecoverSaveFrame(frame(over), { tabOrigin: target.url, ...deps });

describe("workflow_recover_save", () => {
  it("saves the exact graph through ComfyUI's own route", async () => {
    expect(await ask()).toEqual({ type: "workflow_recover_save_result", cid: "c1", ok: true });
    expect(files.get(PATH)).toBe(NEW);
    expect(posts).toEqual([{ url: `/api/userdata/${encodeURIComponent(PATH)}?overwrite=true`, user: undefined }]);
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
    target.url = "https://pod.example";
    expect(await ask({}, { tabOrigin })).toMatchObject({ ok: false, code: "other_comfyui" });
  });

  it("stops when the user connects to another ComfyUI during the read", async () => {
    afterRead = () => { target.url = "http://127.0.0.1:1"; };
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
