import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ToolCatalog } from "../../tools/catalog.js";
import { registerCompactTools } from "../../tools/compact.js";
import { registerGenerateImageTool } from "../../tools/generate-image.js";
import { generateBeatApi } from "../../services/beatapi.js";

vi.mock("node:timers/promises", { spy: true });

const key = randomUUID();
const image = "https://assets.example.org/source.png";
const url = "https://assets.example.org/result";
const input = { action: "beatapi", model: "gpt-image-2", prompt: "A red kite", confirm_paid: true };
const http = vi.fn<typeof fetch>();

function task(status: string, fields = {}) {
  return Response.json({ data: { id: "task_1", status, ...fields } }, { status: status === "queued" ? 201 : 200 });
}

function capture() {
  const catalog = new ToolCatalog();
  registerGenerateImageTool(catalog.asRegistrar());
  return catalog.get("generate_image")!;
}

beforeEach(() => {
  vi.stubEnv("BEATAPI_API_KEY", key);
  vi.stubEnv("BEATAPI_BASE_URL", undefined);
  vi.stubGlobal("fetch", http.mockReset());
  vi.mocked(delay).mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("generate_image BeatAPI opt-in", () => {
  it.each([undefined, "", "   "])("keeps the original surface without a key (%s)", async (value) => {
    vi.stubEnv("BEATAPI_API_KEY", value);
    vi.stubEnv("BEATAPI_BASE_URL", "invalid");
    const tool = capture();
    expect(tool.description).not.toMatch(/beatapi/i);
    expect(JSON.stringify(z.toJSONSchema(z.object(tool.schema!)))).not.toMatch(/beatapi|confirm_paid/i);
    expect(z.object(tool.schema!).safeParse(input).success).toBe(false);
    expect((await tool.handler(input)).isError).toBe(true);
    expect(http).not.toHaveBeenCalled();
  });

  it("honors revocation after registration", async () => {
    const tool = capture();
    vi.stubEnv("BEATAPI_API_KEY", undefined);
    expect((await tool.handler(input)).isError).toBe(true);
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ["gpt-image-2", "images", undefined, undefined],
    ["nano-banana-3", "images", image, "images"],
    ["muse-video-2", "videos", undefined, undefined],
    ["muse-video-2", "videos", image, "reference_images"],
    ["seedance-2.6", "videos", image, "images"],
  ] as const)("submits %s to %s (image %s) and polls to completion", async (model, family, source, field) => {
    http.mockResolvedValueOnce(task("queued"))
      .mockResolvedValueOnce(task("processing"))
      .mockResolvedValueOnce(task("succeeded", { output: { media: [{ url }] } }));
    const tool = capture();
    const seconds = family === "videos" ? 6 : undefined;
    const args = z.object(tool.schema!).parse({ ...input, model, image: source, seconds });
    const result = await tool.handler(args);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({
      task_id: "task_1", status: "succeeded", model, url,
    }) }]);
    const root = "https://api.beatapi.io/v1";
    expect(http.mock.calls.map(([path, options]) => [path, options?.method])).toEqual([
      [`${root}/${family}/tasks`, "POST"],
      [`${root}/tasks/task_1`, "GET"],
      [`${root}/tasks/task_1`, "GET"],
    ]);
    for (const [, options] of http.mock.calls) {
      expect(options?.headers).toMatchObject({ Authorization: `Bearer ${key}` });
      expect(options?.redirect).toBe("error");
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      if (options?.method === "GET") expect(options.body).toBeUndefined();
    }
    expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({
      prompt: input.prompt, model, ...(field && { [field]: [image] }), ...(seconds && { duration: seconds }),
    });
    expect(delay).toHaveBeenCalledTimes(2);
  });

  it.each(["", "   "])("uses the default endpoint for a blank base URL (%#)", async (base) => {
    vi.stubEnv("BEATAPI_BASE_URL", base);
    http.mockResolvedValueOnce(task("succeeded", { output: { url } }));
    await generateBeatApi(input);
    expect(http.mock.calls[0][0]).toBe("https://api.beatapi.io/v1/images/tasks");
  });

  it.each([
    "metadata", "metadata.google.internal", "METADATA.GOOG.", "instance-data", "instance-data.ec2.internal",
    "169.254.169.254", "169.254.170.2", "[::ffff:169.254.169.254]", "[fd00:ec2::254]",
    "168.63.129.16", "[::ffff:168.63.129.16]", "100.100.100.200",
  ])("rejects metadata host %s before sending credentials or image URLs", async (host) => {
    const target = `https://${host}/`;
    vi.stubEnv("BEATAPI_BASE_URL", target);
    await expect(generateBeatApi(input)).rejects.toThrow(/BEATAPI_BASE_URL/);
    vi.stubEnv("BEATAPI_BASE_URL", undefined);
    await expect(generateBeatApi({ ...input, image: target })).rejects.toThrow(/public HTTPS/);
    expect(http).not.toHaveBeenCalled();
  });

  it("does not return a metadata URL as a hosted result", async () => {
    http.mockResolvedValueOnce(task("succeeded", { output: { url: "https://metadata.google.internal/" } }));
    await expect(generateBeatApi(input)).rejects.toThrow(/output URL/);
    expect(http).toHaveBeenCalledOnce();
  });

  it("preserves an HTTPS proxy prefix and handles immediate success", async () => {
    vi.stubEnv("BEATAPI_BASE_URL", "https://proxy.example.org/beat/");
    http.mockResolvedValueOnce(task("succeeded", { output: { url } }));
    expect(await generateBeatApi(input)).toMatchObject({ url });
    expect(http.mock.calls[0][0]).toBe("https://proxy.example.org/beat/v1/images/tasks");
    expect(http).toHaveBeenCalledOnce();
  });

  it.each([
    { confirm_paid: false }, { confirm_paid: undefined }, { prompt: " " }, { prompt: "x".repeat(5001) },
    { resolution: "1K" }, { batch_size: 2 }, { model: "other" }, { seconds: 5 }, { model: "seedance-2.6", seconds: 3 },
    { model: "muse-video-2", seconds: 31 }, { model: "muse-video-2", seconds: 4.5 },
    { image: "../local.png" }, { image: "http://example.org/image" }, { image: "https://127.0.0.1/x" },
  ])("rejects invalid or unconfirmed request %# before submission", async (override) => {
    expect((await capture().handler({ ...input, ...override })).isError).toBe(true);
    expect(http).not.toHaveBeenCalled();
  });

  it.each(["bad", "https://", "http://api.example.org", "file:///tmp", "https://host/#x",
    `https://${key}@host`, `https://host?token=${key}`, "https://[::1]"])(
    "rejects invalid base URL %# without echoing it", async (base) => {
      vi.stubEnv("BEATAPI_BASE_URL", base);
      const result = await capture().handler(input);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(key);
      expect(http).not.toHaveBeenCalled();
    },
  );

  it.each([400, 401, 429, 503])("reports HTTP %i without retrying or echoing credentials", async (status) => {
    if (status === 503) http.mockResolvedValueOnce(task("queued"));
    http.mockResolvedValueOnce(Response.json({ error: { message: key } }, { status, statusText: key }));
    const result = await capture().handler(input);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain(`HTTP ${status}`);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(http).toHaveBeenCalledTimes(status === 503 ? 2 : 1);
  });

  it("reports terminal failure and only returns the safe code", async () => {
    http.mockResolvedValueOnce(task("queued"))
      .mockResolvedValueOnce(task("failed", { error_code: "processing_failed", error_message: key }));
    const result = await capture().handler(input);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("processing_failed");
    expect(JSON.stringify(result)).not.toContain(key);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([
    () => task("queued", { id: "../other" }), () => task("unexpected"),
    () => task("succeeded"), () => task("succeeded", { output: { url: "file:///tmp/result" } }),
    () => task("succeeded", { output: { url: `${url}?${key}` } }),
    () => new Response(key), () => { throw new Error(key); },
  ])("fails closed on malformed or unsafe responses %#", async (reply) => {
    http.mockImplementationOnce(async () => reply());
    const result = await capture().handler(input);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(http).toHaveBeenCalledOnce();
  });

  it("does not switch task IDs mid-poll", async () => {
    http.mockResolvedValueOnce(task("queued"))
      .mockResolvedValueOnce(task("succeeded", { id: "task_2", output: { url } }));
    await expect(generateBeatApi(input)).rejects.toThrow(/task ID/);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it("does not submit a cancelled request", async () => {
    await expect(generateBeatApi(input, AbortSignal.abort())).rejects.toThrow(/cancelled/);
    expect(http).not.toHaveBeenCalled();
  });

  it("bounds polling independently of the deadline", async () => {
    http.mockImplementation(async () => task("processing"));
    await expect(generateBeatApi(input)).rejects.toThrow(/polling limit/);
    expect(http).toHaveBeenCalledTimes(121);
  });

  it("aborts a stalled request at the deadline", async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    http.mockImplementationOnce((_url, opts) => new Promise((_resolve, reject) => {
      opts!.signal!.addEventListener("abort", () => reject(new Error(key)));
    }));
    const pending = generateBeatApi(input);
    controller.abort();
    await expect(pending).rejects.toThrow(/timed out/);
    expect(http).toHaveBeenCalledOnce();
  });

  it.each(["direct", "compact"])("propagates %s MCP cancellation to polling", async (mode) => {
    const server = new McpServer({ name: "test", version: "1" });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const compact = mode === "compact";
    const catalog = new ToolCatalog();
    registerGenerateImageTool(compact ? catalog.asRegistrar() : server);
    if (compact) registerCompactTools(server, catalog);
    const controller = new AbortController();
    const cancelled = Promise.withResolvers<void>();
    http.mockResolvedValueOnce(task("queued"));
    vi.mocked(delay).mockImplementationOnce((_ms, _value, opts) => new Promise((_resolve, reject) => {
      opts!.signal!.addEventListener("abort", () => {
        cancelled.resolve();
        reject(new Error("aborted"));
      });
      controller.abort();
    }));
    try {
      await Promise.all([client.connect(a), server.connect(b)]);
      const call = { name: "generate_image", arguments: input };
      await expect(client.callTool(compact
        ? { name: "call_tool", arguments: { name: call.name, args: input } }
        : call, undefined, { signal: controller.signal })).rejects.toThrow();
      await cancelled.promise;
      expect(http).toHaveBeenCalledOnce();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
