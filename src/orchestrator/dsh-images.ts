import type { ContentBlock } from "@agentclientprotocol/sdk";
import { readResponseBodyBounded } from "../comfyui/bounded-response.js";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { tryLoadSharp } from "../services/sharp-loader.js";
import {
  INLINE_IMAGE_COUNT,
  INLINE_IMAGE_LIMIT,
  rasterMime,
} from "./inline-vision.js";
import type { ImageRef } from "./panel-agent.js";

// Only send bounded, disposable previews. The full-resolution original stays in
// ComfyUI and its reference survives even a failed download or absent decoder.
const MAX_PREVIEW_BASE64 = 768 * 1024;
const TIMEOUT_MS = 15_000;

interface Delivery {
  url?: string;
  vision: boolean;
  blind?: () => boolean;
  signal: AbortSignal;
}

async function preview(
  ref: ImageRef,
  url: string,
  budget: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  const decoder = await tryLoadSharp();
  if (!decoder.ok || !ref.filename || signal.aborted) return;
  const view = new URL(url);
  view.pathname = view.pathname.replace(/\/+$/, "") + "/view";
  view.searchParams.set("filename", ref.filename);
  view.searchParams.set("type", ref.type || "input");
  if (ref.subfolder) view.searchParams.set("subfolder", ref.subfolder);
  const res = await comfyuiFetch(view, { signal, redirect: "error" });
  if (!res.ok) {
    await res.body?.cancel();
    return;
  }
  const bytes = await readResponseBodyBounded(
    res,
    TIMEOUT_MS,
    INLINE_IMAGE_LIMIT,
    signal,
  );
  if (!rasterMime(bytes)) return;
  for (const side of [1024, 512]) {
    if (signal.aborted) return;
    const jpeg = await decoder
      .sharp(bytes, { limitInputPixels: 64 * 1024 * 1024, failOn: "warning" })
      .rotate()
      .resize({
        width: side,
        height: side,
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality: side === 1024 ? 80 : 65 })
      .toBuffer();
    if (4 * Math.ceil(jpeg.length / 3) <= budget)
      return jpeg.toString("base64");
  }
}

/** An ACP error may follow an already admitted turn. Decide what to attach
 * before the one prompt call, never resend a generation on a transport error. */
export async function dshPrompt(
  text: string,
  refs: ImageRef[],
  delivery: Delivery,
) {
  const prompt: ContentBlock[] = [{ type: "text", text }];
  if (!refs.length) return { prompt, omitted: 0, automaticBytes: 0 };
  const signal = AbortSignal.any([
    delivery.signal,
    AbortSignal.timeout(TIMEOUT_MS),
  ]);
  const count = Math.min(refs.length, INLINE_IMAGE_COUNT);
  const perImage = Math.floor(MAX_PREVIEW_BASE64 / count);
  const previews = new Map<number, string>();
  if (delivery.url && delivery.vision && !delivery.blind?.()) {
    for (const [index, ref] of refs.slice(0, count).entries()) {
      if (signal.aborted || delivery.blind?.()) break;
      try {
        const pixels = await preview(ref, delivery.url, perImage, signal);
        if (pixels && !signal.aborted) previews.set(index, pixels);
      } catch {
        // A bad attachment must not lose this message or its other attachments.
      }
    }
  }
  delivery.signal.throwIfAborted();
  if (delivery.blind?.()) previews.clear();
  let omitted = 0,
    automaticBytes = 0;
  for (const [index, ref] of refs.entries()) {
    const location = JSON.stringify({
      filename: ref.filename,
      type: ref.type || "input",
      subfolder: ref.subfolder || "",
    });
    const data = previews.get(index);
    const label = data
      ? "preview follows"
      : "file reference only, no pixels attached";
    prompt.push({
      type: "text",
      text: "\n[ComfyUI asset " + location + " (" + label + ")]",
    });
    if (data) {
      prompt.push({ type: "image", mimeType: "image/jpeg", data });
      if (ref.automatic) automaticBytes += Buffer.byteLength(data, "base64");
    } else {
      omitted++;
    }
  }
  return { prompt, omitted, automaticBytes };
}
