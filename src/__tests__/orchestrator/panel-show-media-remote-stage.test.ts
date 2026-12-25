import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PanelToolCtx, ToolResult } from "../../orchestrator/panel-tools.js";

const target = vi.hoisted(() => ({
  base: "https://comfy.example/render",
  generation: 1,
  cloud: false,
}));
vi.mock("../../config.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../config.js")>(),
  getComfyUIBaseUrl: () => target.base,
  getComfyuiTargetGeneration: () => target.generation,
  getComfyUIAuthHeaders: () => ({ "x-test-token": "configured" }),
  isCloudMode: () => target.cloud,
  isRemoteMode: () => true,
}));

const { buildPanelToolDefs } = await import("../../orchestrator/panel-tools.js");
const { stageRemoteMedia } = await import("../../services/remote-media-stage.js");
const show = buildPanelToolDefs().find(def => def.name === "panel_show_media")!;
const MB = 1024 * 1024;
const folder = "_panel_staged";
const size = 21 * MB;
let dir: string;
let path: string;
let audio: string;
let image: string;
let small: string;
let origin: string | undefined;
let tab: string;
let used: number;
let limit: number;
let headless: boolean;
let sent: Array<Record<string, unknown>>;
let requests: { url: string; init: RequestInit }[];
let posts: FormData[];
let onPost: (file: File) => Response | Promise<Response>;
let onQuota: () => Response;
let onHead: () => Response;
let callError: boolean;
const input = () => ({ path, stage: true });
const text = (res: ToolResult) => res.content.map(v => "text" in v ? v.text : "").join("\n");
function send(...items: unknown[]) {
  const ctx = {
    tabId: "scope",
    bridge: {
      liveTabIdFor: () => tab,
      isHeadless: () => headless,
      tabServerOrigin: () => origin,
      advertisedPanelVersion: () => ({}),
    },
    call: async (cmd: { items: Record<string, unknown>[] }) => {
      if (callError) throw new Error("panel disconnected");
      sent.push(...cmd.items);
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, painted: cmd.items.length }) }] };
    },
  } as unknown as PanelToolCtx;
  return show.handler({ items }, ctx) as Promise<ToolResult>;
}
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "stage-remote-"));
  [path, audio, image, small] = ["local name % 1906.MP4", "voice.ogg", "landscape.png", "tiny.jpg"].map(f => join(dir, f));
  for (const file of [path, audio, image, small]) {
    writeFileSync(file, "sample");
    if (file !== small) truncateSync(file, size);
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  target.cloud = false;
  target.generation = 1;
  origin = new URL(target.base).origin;
  tab = "real-tab";
  used = 0;
  limit = 100;
  headless = false;
  callError = false;
  sent = [];
  posts = [];
  requests = [];
  onPost = file => Response.json({ name: file.name, subfolder: folder, type: "input" });
  onQuota = () => Response.json({ ok: true, dir: "input", api: 1, total_bytes: used });
  onHead = () => new Response(null, { headers: { "content-type": "video/mp4" } });
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    requests.push({ url, init });
    if (url === target.base + "/system_stats") {
      return Response.json({ system: { argv: ["--max-upload-size", String(limit)] }, devices: [] });
    }
    if (url.startsWith(target.base + "/comfyui_mcp_panel/media/list?")) return onQuota();
    if (url === target.base + "/upload/image") {
      const form = init.body as FormData;
      posts.push(form);
      return onPost(form.get("image") as File);
    }
    if (url.startsWith(target.base + "/view?") && init.method === "HEAD") return onHead();
    throw new Error("Unexpected request " + url);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("panel_show_media remote staging (panel #1906)", () => {
  it("streams through the configured upload endpoint and sends only an input ref in batch order", async () => {
    const res = await send({ path: small }, { source: input(), caption: "cut" }, { path: audio, stage: true }, { path: image, stage: true });
    expect(res.isError, text(res)).toBeFalsy();
    expect(sent[0].kind).toBe("image");
    expect(posts).toHaveLength(3);
    for (const { init } of requests) expect(new Headers(init.headers).get("x-test-token")).toBe("configured");
    const query = new URL(requests[1].url).searchParams;
    expect(query.get("dir")).toBe("input");
    expect(query.get("subfolder")).toBe(folder);
    expect(query.get("limit")).toBe("1");
    expect(query.get("stage_usage")).toBe("1");
    for (const [i, form] of posts.entries()) {
      const file = form.get("image") as File;
      expect(file.name).toMatch(/^[a-f0-9-]{36}\.(mp4|ogg|png)$/);
      expect(file.size).toBe(size);
      expect(file.type).toBe(["video/mp4", "audio/ogg", "image/png"][i]);
      expect(await file.slice(0, 6).text()).toBe("sample");
      expect(form.get("overwrite")).toBe("false");
      expect(form.get("type")).toBe("input");
      expect(form.get("subfolder")).toBe(folder);
      expect(requests[i + 2].init).toMatchObject({ method: "POST", redirect: "error" });
      expect(sent[i + 1]).toMatchObject({
        kind: "viewRef", filename: file.name, viewRef: { filename: file.name, type: "input", subfolder: folder },
      });
    }
    expect(sent[1].caption).toBe("cut");
    expect(JSON.stringify(sent)).not.toContain(dir);
    expect(JSON.stringify(sent).length).toBeLessThan(2048);
    expect(text(res)).toContain("persistent copies");
  });

  it("never uploads without opt-in, on Cloud, for unknown/mismatched origins or a headless tab", async () => {
    expect(text(await send({ path }))).toMatch(/stage:true/);
    expect((await send({ path: small, stage: true })).isError).toBeFalsy();
    target.cloud = true;
    expect((await send(input())).isError).toBe(true);
    target.cloud = false;
    headless = true;
    expect((await send(input())).isError).toBe(true);
    headless = false;
    for (origin of [undefined, "https://other.example"]) expect((await send(input())).isError).toBe(true);
    expect(requests).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });

  it("checks every file and upload policy before any write", async () => {
    expect((await send(input(), { path: "relative.jpg" })).isError).toBe(true);
    vi.stubEnv("COMFYUI_MCP_TOOL_ACTION_ALLOW", "upload_image:video");
    expect(text(await send(input(), { path: audio, stage: true }))).toContain("upload_image:audio");
    vi.stubEnv("COMFYUI_MCP_TOOL_DENY", "upload_image");
    expect(text(await send(input()))).toContain("upload_image:video");
    expect(requests).toHaveLength(0);
  });

  it("respects per-file, whole-batch folder, server and multipart limits", async () => {
    const stat = statSync(path);
    stat.size = 512 * MB + 1;
    const result = await stageRemoteMedia([{ index: 0, path, stat, kind: "video", mime: "video/mp4" }], target.base, () => true);
    expect(result.error).toMatch(/512 MB/);
    expect(requests).toHaveLength(0);
    limit = 21;
    expect(text(await send(input()))).toMatch(/--max-upload-size/);
    limit = 100;
    used = 2048 * MB - 2 * size + 1;
    expect(text(await send(input(), input()))).toContain("2 GB");
    expect(posts).toHaveLength(0);
    used--;
    expect((await send(input(), input())).isError).toBeFalsy();
    expect(posts).toHaveLength(2);
    expect((posts[0].get("image") as File).name).not.toBe((posts[1].get("image") as File).name);
  });

  it("does not race the aggregate folder cap on concurrent calls", async () => {
    used = 2048 * MB - size;
    onPost = file => {
      used += file.size;
      return Response.json({ name: file.name, type: "input", subfolder: folder });
    };
    const results = await Promise.all([send(input()), send(input())]);
    expect(results.filter(r => r.isError)).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });

  it("never treats a missing, invalid or redirected quota reply as free space", async () => {
    for (const bytes of [null, "0", -1, 0.5]) {
      onQuota = () => Response.json({ ok: true, dir: "input", api: 1, total_bytes: bytes });
      expect((await send(input())).isError).toBe(true);
    }
    onQuota = () => new Response("oops", { status: 307 });
    expect((await send(input())).isError).toBe(true);
    expect(requests.at(-1)?.init.redirect).toBe("error");
    expect(posts).toHaveLength(0);
  });

  it("pins the resolved browser and target generation before writing", async () => {
    onQuota = () => {
      tab = "replacement";
      return Response.json({ ok: true, dir: "input", api: 1, total_bytes: 0 });
    };
    expect((await send(input())).isError).toBe(true);
    onQuota = () => {
      target.generation++;
      return Response.json({ ok: true, dir: "input", api: 1, total_bytes: 0 });
    };
    expect((await send(input())).isError).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it("requires Media Manager instead of presuming an older server has room", async () => {
    onQuota = () => new Response(null, { status: 404 });
    expect(text(await send(input()))).toMatch(/update the ComfyUI-MCP panel in ComfyUI-Manager.*0\.15\.189 or newer/);
    expect(posts).toHaveLength(0);
  });

  it("rejects a substituted upload result and preserves a real HTTP 413", async () => {
    onPost = file => Response.json({ name: file.name, subfolder: "../other", type: "input" });
    expect(text(await send(input()))).toMatch(/did not confirm/);
    onPost = () => new Response("too large", { status: 413 });
    const res = await send(input());
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("413");
    expect(text(res)).not.toContain("may have landed");
    expect(posts).toHaveLength(2);
    expect(sent).toHaveLength(0);
  });

  it("returns confirmed refs and flags an uncertain second POST without replay or partial display", async () => {
    onPost = file => {
      if (posts.length > 1) throw new Error("lost after write");
      return Response.json({ name: file.name, type: "input", subfolder: folder });
    };
    const res = await send(input(), input(), input());
    expect(res.isError).toBe(true);
    expect(posts).toHaveLength(2);
    expect(text(res)).toContain("may have landed");
    for (const post of posts) expect(text(res)).toContain((post.get("image") as File).name);
    expect(sent).toHaveLength(0);
  });

  it("keeps a reusable receipt if display disconnects, then checks the staged file without reuploading it", async () => {
    callError = true;
    const first = await send(input());
    expect(first.isError).toBe(true);
    const { ref } = JSON.parse(text(first).split("\n").at(-1)!)[0];
    callError = false;
    expect((await send({ source: ref })).isError).toBeFalsy();
    expect(sent[0].viewRef).toEqual(ref);
    expect(requests.at(-1)?.init.method).toBe("HEAD");
    onHead = () => new Response(null, { headers: { "content-type": "text/html" } });
    expect((await send({ source: ref })).isError).toBe(true);
    expect(sent).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });
});
