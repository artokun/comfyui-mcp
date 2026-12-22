import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import sharp from "sharp";
import { describe, expect, it, beforeEach, vi } from "vitest";

vi.mock("../../services/image-management.js", () => ({
  getOutputImage: vi.fn(),
}));

import { AssetRegistry } from "../../services/asset-registry.js";
import { DEFAULT_ASSET_PREVIEW_BYTES, MAX_ASSET_BATCH_BYTES, viewAssetBatch, viewAssetImage } from "../../services/view-image.js";
import { getOutputImage } from "../../services/image-management.js";
import type { WorkflowJSON } from "../../comfyui/types.js";

const mockedGetOutputImage = vi.mocked(getOutputImage);

function register(filename: string, type = "output", subfolder = ""): string {
  const wf: WorkflowJSON = {
    "9": { class_type: "SaveImage", inputs: { filename_prefix: "x" } },
  };
  const [rec] = AssetRegistry.register({
    promptId: "p1",
    workflow: wf,
    outputs: [
      {
        node_id: "9",
        images: [{ filename, subfolder, type, url: "u" }],
      },
    ],
  });
  return rec.assetId;
}

describe("viewAssetImage", () => {
  beforeEach(() => {
    AssetRegistry.configure({ ttlMs: 60_000, now: Date.now });
    AssetRegistry.clear();
    mockedGetOutputImage.mockReset();
  });

  it("returns an image content block for a registered PNG asset", async () => {
    const assetId = register("hero.png");
    mockedGetOutputImage.mockResolvedValueOnce({
      base64: "aGVsbG8=",
      mimeType: "image/png",
      filename: "hero.png",
    });

    const result = await viewAssetImage(assetId);
    expect(mockedGetOutputImage).toHaveBeenCalledWith("hero.png", "output", "", { forInlinePreview: true });
    const image = result.content.find((c) => c.type === "image");
    expect(image).toBeDefined();
    expect(image).toMatchObject({ type: "image", data: "aGVsbG8=", mimeType: "image/png" });
  });

  it("throws when asset_id is unknown or expired", async () => {
    await expect(viewAssetImage("a_deadbeef")).rejects.toThrow(/No asset found/);
    expect(mockedGetOutputImage).not.toHaveBeenCalled();
  });

  it("rejects unsupported mime types (e.g. audio/video)", async () => {
    const assetId = register("song.flac");
    mockedGetOutputImage.mockResolvedValueOnce({
      base64: "x",
      mimeType: "audio/flac",
      filename: "song.flac",
    });
    await expect(viewAssetImage(assetId)).rejects.toThrow(/not an image/i);
  });

  it("passes through subfolder and type to the fetcher", async () => {
    const assetId = register("a.png", "temp", "preview");
    mockedGetOutputImage.mockResolvedValueOnce({
      base64: "x",
      mimeType: "image/png",
      filename: "a.png",
    });
    await viewAssetImage(assetId);
    expect(mockedGetOutputImage).toHaveBeenCalledWith("a.png", "temp", "preview", { forInlinePreview: true });
  });

  it("includes a text summary alongside the image block", async () => {
    const assetId = register("b.jpg");
    mockedGetOutputImage.mockResolvedValueOnce({
      base64: "x",
      mimeType: "image/jpeg",
      filename: "b.jpg",
    });
    const result = await viewAssetImage(assetId);
    const text = result.content.find((c) => c.type === "text");
    expect(text).toBeDefined();
    expect((text as { text: string }).text).toContain(assetId);
    expect((text as { text: string }).text).toContain("b.jpg");
  });

  it("shrinks only the preview and names the original location and dimensions", async () => {
    const id = register("frame.webp", "temp", "test outputs");
    const img = await sharp({ create: { width: 320, height: 160, channels: 3, background: "red" } })
      .webp().toBuffer();
    mockedGetOutputImage.mockResolvedValueOnce({
      filename: "frame.webp", base64: img.toString("base64"), mimeType: "image/webp",
    });
    const { content } = await viewAssetImage(id, { maxDimension: 64, budgetBytes: 1024 });
    expect(content[0]).toMatchObject({ text: expect.stringContaining("64×32 from 320×160") });
    expect(content[0]).toMatchObject({ text: expect.stringContaining("first frame") });
    expect(content[0]).toMatchObject({ text: expect.stringContaining('"type":"temp","subfolder":"test outputs"') });
    const block = content[1];
    if (block.type !== "image") throw new Error("Expected preview");
    expect(block.data.length).toBeLessThanOrEqual(1024);
    expect(block.mimeType).toBe("image/png");
    expect(await sharp(Buffer.from(block.data, "base64")).metadata()).toMatchObject({ width: 64, height: 32 });
  });

  it("never forwards a refused source or lets a large error cost the other images", async () => {
    const id = register("render.png");
    const pixels = "x".repeat(DEFAULT_ASSET_PREVIEW_BYTES + 4);
    const input = { base64: pixels, filename: "render.png", mimeType: "image/png" };
    mockedGetOutputImage.mockResolvedValueOnce(input).mockResolvedValueOnce(input)
      .mockResolvedValue({ ...input, base64: "cGl4" });
    await expect(viewAssetImage(id)).rejects.toThrow("No inline preview");
    const batch = await viewAssetBatch([id, "bad".repeat(10000), id]);
    expect(batch.isError).toBeUndefined();
    expect(batch.content.map((c) => c.type)).toEqual(["text", "text", "text", "image"]);
    expect(batch.content[0]).toMatchObject({ text: expect.stringContaining("Item 1") });
    expect(batch.content[1]).toMatchObject({ text: expect.stringContaining("Item 2") });
    expect(batch.content[3]).toMatchObject({ data: "cGl4" });
    expect(JSON.stringify(batch).length).toBeLessThan(4096);
    expect((await viewAssetBatch(["expired"])).isError).toBe(true);
  });

  it("delivers nine ordered previews through one default SDK read buffer", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => register(`조각-${i}.png`));
    const base64 = (await sharp({ create: { width: 600, height: 550, channels: 3, background: "tan" } })
      .png({ compressionLevel: 0 }).toBuffer()).toString("base64");
    expect(base64.length * ids.length).toBeGreaterThan(STDIO_DEFAULT_MAX_BUFFER_SIZE);
    mockedGetOutputImage.mockResolvedValue({ base64, filename: "tile.png", mimeType: "image/png" });
    const result = await viewAssetBatch(ids);
    const message = JSON.stringify({ jsonrpc: "2.0", id: 1, result });
    expect(Buffer.byteLength(message)).toBeLessThan(MAX_ASSET_BATCH_BYTES);
    expect(result.content).toHaveLength(18);
    ids.forEach((id, index) => {
      expect(result.content[index * 2]).toMatchObject({ text: expect.stringContaining(id) });
      expect(result.content[index * 2 + 1]).toMatchObject({ type: "image", mimeType: "image/png" });
    });
  });

  it("checks the serialized batch budget even when a caller requests larger previews", async () => {
    const id = register("x.png");
    // A non-decodable source below 5 MiB would normally pass through unchanged.
    const source = "x".repeat(512 * 1024);
    mockedGetOutputImage.mockResolvedValue({ filename: "x.png", base64: source, mimeType: "image/png" });
    const batch = await viewAssetBatch(Array(32).fill(id), { budgetBytes: 100 * 1024 * 1024 });
    expect(batch.content).toHaveLength(32);
    expect(batch.isError).toBe(true);
    expect(batch.content.every((b) => b.type === "text" && b.text.includes("No inline preview"))).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThan(MAX_ASSET_BATCH_BYTES);
    expect(MAX_ASSET_BATCH_BYTES).toBeLessThan(STDIO_DEFAULT_MAX_BUFFER_SIZE);
    expect(9 * DEFAULT_ASSET_PREVIEW_BYTES).toBeLessThan(64 * 1024 * 1024);
  });

  it("validates batch input even when called outside the schema", async () => {
    for (const ids of [[], [" "], Array(33).fill("x")]) {
      await expect(viewAssetBatch(ids)).rejects.toThrow("asset_ids");
    }
    expect(mockedGetOutputImage).not.toHaveBeenCalled();
  });
});
