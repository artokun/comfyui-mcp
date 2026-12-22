import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  tryLoadSharp,
  SHARP_DISABLE_ENV,
} from "../../services/sharp-loader.js";
import { comfyuiFetch } from "../../comfyui/fetch.js";
import { dshPrompt } from "../../orchestrator/dsh-images.js";
import { INLINE_IMAGE_LIMIT } from "../../orchestrator/inline-vision.js";

vi.mock("../../comfyui/fetch.js", () => ({ comfyuiFetch: vi.fn() }));
const read = vi.mocked(comfyuiFetch);
const decoder = await tryLoadSharp();
const ref = { filename: "a #1.png", type: "input", subfolder: "user/uploads" };
const delivery = () => ({
  url: "https://comfy.invalid/prefix/",
  vision: true,
  signal: new AbortController().signal,
});

afterEach(() => {
  vi.unstubAllEnvs();
  read.mockReset();
});

it("composes one text turn with the original coordinates without attempting pixels on unsupported and blind routes", async () => {
  for (const settings of [
    { vision: false },
    { blind: () => true },
    { url: undefined },
  ]) {
    const { prompt, omitted } = await dshPrompt("keep editing", [ref], {
      ...delivery(),
      ...settings,
    });
    expect(prompt[0]).toEqual({ type: "text", text: "keep editing" });
    expect(prompt[1]).toMatchObject({
      type: "text",
      text: expect.stringContaining(JSON.stringify(ref)),
    });
    expect(omitted).toBe(1);
    expect(prompt.every((b) => b.type === "text")).toBe(true);
  }
  expect(read).not.toHaveBeenCalled();
});

it("keeps references when the optional image decoder is disabled", async () => {
  vi.stubEnv(SHARP_DISABLE_ENV, "1");
  const { omitted, prompt } = await dshPrompt(
    "use this file",
    [ref],
    delivery(),
  );
  expect(omitted).toBe(1);
  expect(JSON.stringify(prompt)).toContain(ref.filename);
  expect(read).not.toHaveBeenCalled();
});

it.skipIf(!decoder.ok)(
  "downsizes the reported 1248x1536 multi-megabyte PNG, preserves the source, and caps a whole turn",
  async () => {
    if (!decoder.ok) return;
    const pixels = randomBytes(1248 * 1536 * 3);
    const input = await decoder
      .sharp(pixels, { raw: { width: 1248, height: 1536, channels: 3 } })
      .png()
      .toBuffer();
    expect(input.length).toBeGreaterThan(4 * 1024 * 1024);
    const original = Buffer.from(input);
    read.mockImplementation(async () => new Response(new Uint8Array(input)));
    const { prompt, automaticBytes } = await dshPrompt(
      "keep editing",
      [ref],
      delivery(),
    );
    const block = prompt.find((b) => b.type === "image");
    expect(block?.mimeType).toBe("image/jpeg");
    expect(
      await decoder.sharp(Buffer.from(block!.data, "base64")).metadata(),
    ).toMatchObject({ width: 832, height: 1024 });
    expect(automaticBytes).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(prompt))).toBeLessThan(1024 * 1024);
    const [url, init] = read.mock.calls[0];
    expect(String(url)).toBe(
      "https://comfy.invalid/prefix/view?filename=a+%231.png&type=input&subfolder=user%2Fuploads",
    );
    expect(init?.redirect).toBe("error");
    const automatic = { ...ref, automatic: true };
    const batch = await dshPrompt(
      "compare",
      Array(9).fill(automatic),
      delivery(),
    );
    expect(batch.prompt.filter((p) => p.type === "image")).toHaveLength(4);
    expect(batch.omitted).toBe(5);
    expect(read).toHaveBeenCalledTimes(5);
    expect(batch.automaticBytes).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(batch.prompt))).toBeLessThan(
      1024 * 1024,
    );
    expect(original.equals(input)).toBe(true);
  },
  20_000,
);

it.skipIf(!decoder.ok)(
  "degrades a rejected, invalid, oversized or unreachable attachment separately",
  async () => {
    const cancel = vi.fn();
    read
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response("<svg onload='not an image'/>"))
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel }), {
          headers: { "content-length": String(INLINE_IMAGE_LIMIT + 1) },
        }),
      )
      .mockRejectedValueOnce(new Error("private proxy details"));
    const { prompt, omitted } = await dshPrompt(
      "keep these",
      [ref, ref, ref, ref],
      delivery(),
    );
    expect(omitted).toBe(4);
    expect(prompt).toHaveLength(5);
    expect(cancel).toHaveBeenCalledOnce();
    expect(JSON.stringify(prompt)).not.toContain("private proxy");
  },
);

it.skipIf(!decoder.ok)(
  "withdraws pixels when blind mode changes mid-fetch and respects cancellation",
  async () => {
    if (!decoder.ok) return;
    const input = await decoder
      .sharp({
        create: { width: 10, height: 10, channels: 3, background: "red" },
      })
      .png()
      .toBuffer();
    let blind = false;
    read.mockImplementationOnce(async () => {
      blind = true;
      return new Response(new Uint8Array(input));
    });
    const { prompt } = await dshPrompt("save this", [ref], {
      ...delivery(),
      blind: () => blind,
    });
    expect(prompt.some((b) => b.type === "image")).toBe(false);
    const abort = new AbortController();
    read.mockImplementationOnce(async () => {
      abort.abort(new Error("cancelled"));
      return new Response(new Uint8Array(input));
    });
    await expect(
      dshPrompt("stop", [ref], { ...delivery(), signal: abort.signal }),
    ).rejects.toThrow("cancelled");
  },
);
