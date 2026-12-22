import { boundInlineImage, MAX_VIEW_ASSETS, type BoundInlineImageOptions } from "./inline-preview.js";
import { AssetRegistry } from "./asset-registry.js";
import { getOutputImage } from "./image-management.js";

export type ViewImageResult = {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
};

const SUPPORTED_IMAGE_MIME_PREFIX = "image/";

// Nine independent default previews fit comfortably in a 64 MiB client response,
// whether the caller fetched them sequentially or in parallel. Separate tool calls
// do not expose the host's final frame, so larger sets need an explicit batch.
export const DEFAULT_ASSET_PREVIEW_BYTES = 5 * 1024 * 1024;
// The SDK stdio client defaults to a 10 MiB ReadBuffer. A larger result can
// close the whole connection even if the host's final 64 MiB frame would fit.
export const MAX_ASSET_BATCH_BYTES = 8 * 1024 * 1024;

export type AssetPreviewOptions = Pick<BoundInlineImageOptions, "budgetBytes" | "maxDimension">;

/**
 * Fetch a registered asset's bytes and return them as an MCP image content
 * block so the agent can see the actual image. Throws on missing/expired
 * assets and on non-image mime types (audio/video are not viewable inline).
 */
export async function viewAssetImage(
  assetId: string,
  options: AssetPreviewOptions = {},
): Promise<ViewImageResult> {
  const record = AssetRegistry.get(assetId);
  if (!record) {
    throw new Error(
      `No asset found for id "${assetId}". It may have expired or never been registered.`,
    );
  }

  const validType = record.type === "output" || record.type === "input" || record.type === "temp";
  const fetchType: "output" | "input" | "temp" = validType
    ? (record.type as "output" | "input" | "temp")
    : "output";

  const { base64, mimeType } = await getOutputImage(
    record.filename,
    fetchType,
    record.subfolder,
    { forInlinePreview: true },
  );

  if (!mimeType.startsWith(SUPPORTED_IMAGE_MIME_PREFIX)) {
    throw new Error(
      `Asset "${assetId}" is not an image (mime: ${mimeType}). get_image (action:"view") only supports PNG/JPEG/WebP.`,
    );
  }

  const image = await boundInlineImage(base64, mimeType, {
    budgetBytes: Math.min(options.budgetBytes ?? DEFAULT_ASSET_PREVIEW_BYTES, MAX_ASSET_BATCH_BYTES),
    maxDimension: options.maxDimension,
  });
  const summary = `Asset ${assetId} — ${record.filename} (${mimeType})`;
  const get = JSON.stringify({
    action: "get",
    filename: record.filename,
    type: fetchType,
    subfolder: record.subfolder,
    max_preview_bytes: DEFAULT_ASSET_PREVIEW_BYTES,
  });
  if (image.refused) {
    // A refusal still carries the original bytes internally. Never forward them.
    throw new Error(
      `${summary}. No inline preview. ${image.refused.reason}. Save the original with get_image(${get}).`,
    );
  }
  const preview = image.preview;
  const note = preview
    ? ` Preview ${preview.width}×${preview.height} from ${preview.originalWidth}×${preview.originalHeight}.` +
      (preview.sourceMayBeAnimated ? " Only the first frame is shown." : "") +
      (preview.recoded ? " The preview was converted to 8-bit RGB PNG." : "") +
      ` Save the original with get_image(${get}).`
    : "";
  return {
    content: [
      { type: "text", text: summary + note },
      { type: "image", data: image.base64, mimeType: image.mimeType },
    ],
  };
}

/**
 * Only an explicit batch tells the server which images share a response. Give
 * each item a fixed share so a large early image cannot starve later results.
 * Fetch one at a time to avoid holding all the full-size originals in memory.
 */
export async function viewAssetBatch(
  ids: readonly string[],
  options: AssetPreviewOptions = {},
): Promise<ViewImageResult & { isError?: boolean }> {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_VIEW_ASSETS ||
      ids.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error(`asset_ids must contain 1 to ${MAX_VIEW_ASSETS} non-empty asset IDs.`);
  }

  const content: ViewImageResult["content"] = [];
  // Leave room for the enclosing object, separators and per-image descriptions.
  const share = Math.floor((MAX_ASSET_BATCH_BYTES - 1024) / ids.length);
  const budgetBytes = Math.min(options.budgetBytes ?? DEFAULT_ASSET_PREVIEW_BYTES, share - 8192);
  let delivered = 0;
  for (const [index, id] of ids.entries()) {
    try {
      const item = await viewAssetImage(id, { ...options, budgetBytes });
      // Include escaped text and UTF-8 filenames, even if the source was small.
      if (Buffer.byteLength(JSON.stringify(item.content)) > share) {
        throw new Error("Preview exceeds its share of the batch. Request this asset separately.");
      }
      content.push(...item.content);
      delivered++;
    } catch (error) {
      // Limit diagnostics too, including asset IDs echoed in service errors.
      const message = error instanceof Error ? error.message : String(error);
      content.push({
        type: "text",
        text: `Item ${index + 1} (${id.slice(0, 128)}) unavailable. ${message.slice(0, 1024)}`,
      });
    }
  }
  return delivered ? { content } : { content, isError: true };
}
