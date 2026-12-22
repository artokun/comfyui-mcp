import { randomUUID } from "node:crypto";
import { openAsBlob, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { extname } from "node:path";
import { serializePerTargetUpload, uploadInputBlobOnce } from "../comfyui/client.js";
import { getComfyUIBaseUrl, isCloudMode, isRemoteMode } from "../config.js";
import { resolveToolSurfacePolicy, toolActionAllowed, toolAllowed } from "../tools/tool-surface-filter.js";
import {
  STAGED_SUBFOLDER, STAGE_MAX_DIR_BYTES, STAGE_MAX_FILE_BYTES,
  type ComfyServableRef, type ShownMediaKind,
} from "./comfy-view-ref.js";
import { maxUploadSizeFlagFor, MULTIPART_OVERHEAD_BYTES, readComfyUploadLimit } from "./image-management.js";
import { inputSubfolderBytes } from "./media-trash.js";

export interface RemoteStageItem {
  index: number;
  path: string;
  stat: Stats;
  kind: ShownMediaKind;
  mime: string;
}

interface RemoteStageResult {
  uploaded: Array<{ index: number; ref: ComfyServableRef }>;
  note: string;
  error?: string;
}

/**
 * A remote path is never resolved against local ComfyUI roots. The only
 * bytes leaving this machine here are the explicitly staged media files.
 * Keep quota lookup and all uploads in the same per-server critical section.
 */
export async function stageRemoteMedia(
  items: RemoteStageItem[],
  base: string,
  stillBound: () => boolean,
): Promise<RemoteStageResult> {
  const uploaded: RemoteStageResult["uploaded"] = [];
  const receipt = () => uploaded.length
    ? "stage:true uploaded persistent copies to the remote ComfyUI. " +
      "These input files remain even if display failed. Pass each ref as source to panel_show_media to reuse it without uploading again.\n" +
      JSON.stringify(uploaded)
    : "";
  function checkTarget(): void {
    if (isCloudMode() || !isRemoteMode() || base !== getComfyUIBaseUrl() || !stillBound()) {
      throw new Error("Remote staging needs a live browser panel on the configured ComfyUI origin. Check the connection and tab.");
    }
  }
  return serializePerTargetUpload(base, async () => {
    let pending = "";
    try {
      checkTarget();
      const policy = resolveToolSurfacePolicy();
      let bytes = 0;
      for (const item of items) {
        if (!toolAllowed("upload_image", policy) || !toolActionAllowed("upload_image", { action: item.kind }, policy)) {
          throw new Error(`Remote staging requires upload_image:${item.kind}, withheld by the tool policy.`);
        }
        if (item.stat.size > STAGE_MAX_FILE_BYTES) throw new Error("File exceeds the 512 MB per-file staging cap.");
        bytes += item.stat.size;
      }
      if (bytes > STAGE_MAX_DIR_BYTES) throw new Error("Batch exceeds the 2 GB staging cap.");
      const limit = await readComfyUploadLimit();
      if (limit.known) {
        const biggest = Math.max(...items.map(item => item.stat.size));
        if (biggest + MULTIPART_OVERHEAD_BYTES > limit.bytes) {
          throw new Error(`ComfyUI's ${limit.mb} MB upload limit is too small. Compress the media or use --max-upload-size ${maxUploadSizeFlagFor(biggest)} or larger on the server.`);
        }
      }
      checkTarget();
      const used = await inputSubfolderBytes(STAGED_SUBFOLDER, base);
      if (used + bytes > STAGE_MAX_DIR_BYTES) {
        throw new Error("Remote input/_panel_staged would exceed the 2 GB total cap. Clear old staged files first.");
      }

      // Prepare every source before writing the first. File-backed Blobs
      // check for subsequent modifications as their contents are streamed.
      const sources = await Promise.all(items.map(async item => {
        const now = await lstat(item.path);
        if (!now.isFile() || now.ino !== item.stat.ino || now.dev !== item.stat.dev ||
            now.mtimeMs !== item.stat.mtimeMs || now.size !== item.stat.size) {
          throw new Error("The source is a link or changed before upload. Check the original media file.");
        }
        const file = await openAsBlob(item.path, { type: item.mime });
        if (file.size !== item.stat.size) throw new Error("The file size changed before upload.");
        return { item, file };
      }));
      for (const { item, file } of sources) {
        // The caller checked the media extension. Keep only that suffix.
        // A local basename may contain private information or separators.
        const filename = randomUUID() + extname(item.path).toLowerCase();
        checkTarget();
        pending = STAGED_SUBFOLDER + "/" + filename;
        const reply = await uploadInputBlobOnce(pending, file);
        if (reply.type !== "input" || reply.subfolder !== STAGED_SUBFOLDER || reply.name !== filename) {
          throw new Error("ComfyUI did not confirm the requested staged file.");
        }
        uploaded.push({ index: item.index, ref: { type: "input", subfolder: STAGED_SUBFOLDER, filename } });
        pending = "";
      }
      checkTarget();
      return { uploaded, note: receipt() };
    } catch (err) {
      let error = err instanceof Error ? err.message : String(err);
      if (pending && (err as { code?: string })?.code !== "UPLOAD_TOO_LARGE") {
        error += ` The upload may have landed. Check input/${pending} before retrying.`;
      }
      return { uploaded, note: receipt(), error };
    }
  });
}
