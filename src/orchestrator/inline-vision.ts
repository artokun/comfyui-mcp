// The local chat driver accepts two sources of pixels, ComfyUI /view and
// MCP image blocks. Neither the response Content-Type nor the MCP mimeType
// proves the payload is an image (panel #2377).
import { tryLoadSharp } from "../services/sharp-loader.js";

export const INLINE_IMAGE_LIMIT = 12 * 1024 * 1024;
export const INLINE_IMAGE_COUNT = 4;

export interface InlineImage {
  b64: string;
  mime: string;
}

export function rasterMime(bytes: Buffer): string | null {
  if (bytes.length < 16 || bytes.length > INLINE_IMAGE_LIMIT) return null;
  const latin = (start: number, end: number) => bytes.toString("latin1", start, end);
  if (latin(0, 8) === "\x89PNG\r\n\x1a\n" && latin(12, 16) === "IHDR" && bytes.length >= 45) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes.includes(Buffer.from([0xff, 0xd9]))) {
    return "image/jpeg";
  }
  if (latin(0, 6) === "GIF87a" || latin(0, 6) === "GIF89a") return "image/gif";
  if (latin(0, 4) === "RIFF" && latin(8, 12) === "WEBP" && bytes.readUInt32LE(4) + 8 <= bytes.length &&
      ["VP8 ", "VP8L", "VP8X"].includes(latin(12, 16))) return "image/webp";
  return null;
}

export async function inlineImage(bytes: Buffer): Promise<InlineImage | null> {
  const mime = rasterMime(bytes);
  if (!mime) return null;
  // When sharp is available also reject truncated/corrupt pixel data. Avoid
  // requiring native modules just to forward an existing PNG on a light install.
  const decoder = await tryLoadSharp();
  if (decoder.ok) {
    try {
      await decoder.sharp(bytes, { limitInputPixels: 64 * 1024 * 1024, failOn: "warning" })
        .resize({ width: 1, height: 1, fit: "inside", withoutEnlargement: true }).raw().toBuffer();
    } catch {
      return null;
    }
  }
  return { b64: bytes.toString("base64"), mime };
}

/** One ordered image batch per tool round. Limit both accepted images and
 *  attempted decodes. Never put image data into tool text, events or logs. */
export class ToolImageBatch {
  private attempts = 0;
  private used = 0;
  readonly images: InlineImage[] = [];
  readonly sources: number[] = [];

  constructor(private readonly budget: number) {}

  async add(call: number, data: string): Promise<boolean> {
    if (this.attempts++ >= INLINE_IMAGE_COUNT || !data ||
        data.length > Math.min(this.budget - this.used, INLINE_IMAGE_LIMIT * 4 / 3)) return false;
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) return false;
    const image = await inlineImage(bytes);
    if (!image) return false;
    this.images.push(image);
    this.sources.push(call);
    this.used += image.b64.length;
    return true;
  }
}
