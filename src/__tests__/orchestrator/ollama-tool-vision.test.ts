import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OllamaBackend, type McpToolClient } from "../../orchestrator/ollama-backend.js";
import { INLINE_IMAGE_LIMIT, ToolImageBatch, inlineImage } from "../../orchestrator/inline-vision.js";
import { GIF_B64, JPEG_B64, PNG_B64, WEBP_B64, pngFixture } from "./vision-fixtures.js";

type WireMessage = {
  role: string;
  tool_call_id?: string;
  content: string | Array<{ type: string; image_url?: { url: string } }>;
  images?: string[];
};
const movie = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
const plain = (text: string) => ({ type: "text", text });
const capture = { name: "panel_call_tool", args: { name: "panel_look", args: {} } };
const headless = { name: "get_image", args: { action: "view" } };
const shot = { filename: "first.png", type: "input" as const };
const files = { filename: "clip.mp4", type: "input" as const };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cmcp-vision-"));
  vi.stubEnv("COMFYUI_MCP_BLIND", "");
  vi.stubEnv("COMFYUI_MCP_OLLAMA_MAX_IMAGE_BYTES", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function driver(api: "ollama" | "openai", options: {
  calls?: Array<typeof capture | typeof headless>;
  panelImages?: string[];
  afterCapture?: () => void;
  isBlind?: () => boolean;
  rejectRound?: number;
  status?: number;
} = {}) {
  const sent: WireMessage[][] = [];
  const reads: string[] = [];
  const panelTool = vi.fn(async () => {
    options.afterCapture?.();
    return { content: [plain("panel result"), ...(options.panelImages ?? [JPEG_B64]).map(image)] };
  });
  const comfyTool = vi.fn(async () => ({ content: [plain("headless result"), image(WEBP_B64)] }));
  const toolClient = (name: string, callTool: McpToolClient["callTool"]): McpToolClient => ({
    listTools: async () => ({ tools: [{ name }] }),
    callTool,
    close: async () => {},
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "gemma4:e4b" }] });
    if (url.pathname === "/api/version") return Response.json({ version: "0.31.1" });
    if (url.pathname === "/api/show") return Response.json({ model_info: {} });
    if (url.pathname === "/view") {
      const name = url.searchParams.get("filename")!;
      reads.push(name);
      if (name === "huge.png") {
        return new Response(pngFixture(), { headers: { "content-length": String(INLINE_IMAGE_LIMIT + 1) } });
      }
      const bytes = name === "clip.mp4" ? new Uint8Array(movie) : pngFixture();
      // An extension or a MIME label alone cannot be trusted in either direction.
      return new Response(bytes, { headers: { "content-type": name === "clip.mp4" ? "image/png" : "video/mp4" } });
    }
    if (url.pathname !== "/api/chat" && url.pathname !== "/v1/chat/completions") throw new Error("unexpected request");
    sent.push(JSON.parse(String(init?.body)).messages);
    if (sent.length === options.rejectRound) return new Response("request refused", { status: options.status ?? 400 });
    const calls = sent.length === 1 ? options.calls ?? [capture] : [];
    const message = calls.length
      ? {
          content: "",
          tool_calls: calls.map(({ name, args }, index) => ({
            index, id: "req-" + index, type: "function",
            function: { name, arguments: api === "ollama" ? args : JSON.stringify(args) },
          })),
        }
      : { content: "complete" };
    if (api === "ollama") return new Response(JSON.stringify({ message, done: true }) + "\n");
    const chunk = { choices: [{ delta: message, finish_reason: calls.length ? "tool_calls" : "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  const backend = new OllamaBackend({
    api, historyDir: dir, model: "gemma4:e4b", comfyuiUrl: "http://localhost:8188",
    host: "http://localhost" + (api === "openai" ? "/v1" : ""),
    isBlind: options.isBlind,
    connectToolClients: async () => ({
      comfyui: toolClient("get_image", comfyTool),
      panel: toolClient("panel_look", panelTool),
    }),
  });
  async function run(images: Array<typeof shot> = []) {
    const events = [];
    async function* channel() { yield { text: "inspect", images }; }
    for await (const ev of backend.run({ channel: channel() })) events.push(ev);
    return events;
  }
  return { run, sent, panelTool, comfyTool, reads };
}

for (const api of ["ollama", "openai"] as const) {
  describe(api + " tool vision", () => {
    it("finishes all tool pairs before a single ordered batch, with no base64 in events or the transcript", async () => {
      const { run, sent, panelTool, comfyTool } = driver(api, { calls: [capture, headless] });
      const events = await run();
      expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
      expect(panelTool).toHaveBeenCalledOnce();
      expect(comfyTool).toHaveBeenCalledOnce();
      expect(sent).toHaveLength(2);
      expect(sent[1].slice(-4).map((m) => m.role)).toEqual(["assistant", "tool", "tool", "user"]);
      const [, a, b, images] = sent[1].slice(-4);
      expect(a.content).toBe("panel result");
      expect(b.content).toBe("headless result");
      if (api === "openai") {
        expect([a.tool_call_id, b.tool_call_id]).toEqual(["req-0", "req-1"]);
        expect(Array.isArray(images.content) && images.content.slice(1).map((p) => p.image_url?.url)).toEqual([
          "data:image/jpeg;base64," + JPEG_B64, "data:image/webp;base64," + WEBP_B64,
        ]);
      } else {
        expect(images.images).toEqual([JPEG_B64, WEBP_B64]);
      }
      const files = readdirSync(dir);
      expect(files.length).toBeGreaterThan(0);
      for (const text of [JSON.stringify(events), ...files.map((file) => readFileSync(join(dir, file), "utf8"))]) {
        expect(text).not.toContain(JPEG_B64);
        expect(text).not.toContain(WEBP_B64);
      }
    });

    it("omits bad and oversized inputs without losing a good attachment or blaming the model", async () => {
      const { run, sent, reads } = driver(api, { calls: [] });
      const events = await run([files, shot, { ...shot, filename: "huge.png" }]);
      expect(reads).toHaveLength(3);
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent)).toContain(PNG_B64);
      expect(JSON.stringify(sent)).not.toContain(movie.toString("base64"));
      expect(JSON.stringify(sent)).toContain("2 attachment(s) unavailable");
      expect(JSON.stringify(events)).not.toContain("rejected");
    });

    it("retries an unsupported screenshot without replaying tools or removing a proven image", async () => {
      const { run, sent, panelTool } = driver(api, { rejectRound: 2 });
      const events = await run([shot]);
      expect(sent).toHaveLength(3);
      expect(JSON.stringify(sent[1])).toContain(JPEG_B64);
      expect(JSON.stringify(sent[2])).not.toContain(JPEG_B64);
      expect(JSON.stringify(sent[2])).toContain(PNG_B64);
      expect(JSON.stringify(sent[2])).toContain("did NOT receive them");
      expect(panelTool).toHaveBeenCalledOnce();
      expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
    });

    it("does not retry an unrelated permission error as a vision failure", async () => {
      const { run, sent } = driver(api, { rejectRound: 2, status: 403 });
      const events = await run();
      expect(sent).toHaveLength(2);
      expect(events.at(-1)).toMatchObject({ type: "result", ok: false });
    });

    it("withholds images at ingress and rechecks Blind when a tool returns", async () => {
      let blind = true;
      const start = driver(api, { isBlind: () => blind });
      await start.run([shot]);
      expect(start.reads).toEqual([]);
      expect(JSON.stringify(start.sent)).not.toContain(JPEG_B64);
      blind = false;
      const late = driver(api, { isBlind: () => blind, afterCapture: () => { blind = true; } });
      await late.run([shot]);
      expect(JSON.stringify(late.sent[0])).toContain(PNG_B64);
      expect(JSON.stringify(late.sent[1])).not.toContain(PNG_B64);
      expect(JSON.stringify(late.sent[1])).not.toContain(JPEG_B64);
    });
  });
}

it("caps each tool round and the combined history before sending", async () => {
  vi.stubEnv("COMFYUI_MCP_OLLAMA_MAX_IMAGE_BYTES", String(PNG_B64.length));
  const { run, sent } = driver("ollama", { panelImages: [PNG_B64, PNG_B64] });
  await run([shot]);
  expect(sent[1].flatMap((m) => m.images ?? [])).toEqual([PNG_B64]);
  expect(JSON.stringify(sent[1])).toContain("1 tool image(s) unavailable");
  expect(JSON.stringify(sent[1])).toContain("You DID receive them earlier");
});

it("limits decode work and validates the actual raster container", async () => {
  const batch = new ToolImageBatch(1024 * 1024);
  expect(await batch.add(1, movie.toString("base64"))).toBe(false);
  expect(await batch.add(1, GIF_B64 + "!!")).toBe(false);
  expect(await batch.add(2, GIF_B64)).toBe(true);
  expect(await batch.add(3, PNG_B64)).toBe(true);
  expect(await batch.add(4, WEBP_B64)).toBe(false);
  expect(batch.images.map((i) => i.mime)).toEqual(["image/gif", "image/png"]);
  expect(batch.sources).toEqual([2, 3]);
  expect(await inlineImage(Buffer.from("<html>sign in</html>"))).toBeNull();
  expect(await inlineImage(Buffer.from(PNG_B64, "base64").subarray(0, 16))).toBeNull();
});
