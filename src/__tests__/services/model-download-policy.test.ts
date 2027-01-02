import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertModelDownloadAllowed, resolveModelDownloadUrl } from "../../services/model-download-policy.js";
import { startDownloadJob } from "../../services/download-jobs.js";
import { downloadModelViaPack } from "../../services/pack-model-download.js";
import { probeRemoteModelPayload } from "../../services/download-cache.js";
import { downloadCivitaiModelAction } from "../../tools/model-extras.js";

let dir: string;
let policy: string;
const configure = (deny: string[]) => writeFileSync(policy, JSON.stringify({ version: 1, deny }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-policy-"));
  policy = join(dir, "sources.json");
  vi.stubEnv("COMFYUI_MCP_MODEL_POLICY_FILE", policy);
  vi.stubEnv("HF_ENDPOINT", "https://mirror.example/hub/");
  configure(["hf:Org/Example", "civitai:91", "url:files.example/one file.bin",
    "url:huggingface.co/org/other/resolve/abc/file.gguf"]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("source policy", () => {
  it.each([
    "https://huggingface.co/org/example/blob/main/model.gguf",
    "https://mirror.example/hub/org/example/resolve/main/model.gguf",
    "https://hf-mirror.com/ORG/%65xample/resolve/main/a",
    "https://hf.co/datasets/org/example/resolve/main/a",
    "https://hf.co/org/other/blob/abc/file.gguf?sig=secret",
    "https://civitai.com/api/download/models/91?token=secret",
    "https://www.civitai.red/models/1?modelVersionId=91",
    "https://files.example/one%20file.bin?token=secret",
  ])("rejects an identified source at %s", (source) => {
    expect(() => assertModelDownloadAllowed(source)).toThrow(/^MODEL_DOWNLOAD_BLOCKED: [^?]+review\.$/);
  });

  it("allows other revisions, lookalike paths, signed URLs and other sites", () => {
    for (const url of [
      "https://huggingface.co/org/example2/resolve/main/a",
      "https://huggingface.co/org/other/resolve/def/file.gguf",
      "https://civitai.com/api/download/models/910",
      "https://other.example/org/example/blob/main/a?sig=a%2Bb",
      "https://files.example/one%20file.bin.mod",
      "s3://test/path/foo.safetensors",
    ]) {
      expect(resolveModelDownloadUrl(url)).toBe(url);
      assertModelDownloadAllowed(url);
    }
  });

  it("resolves only upstream file pages on demand, preserving the commit, folder and query", () => {
    const page = "https://huggingface.co/datasets/org/files/blob/8abef/sub/model%20name.bin?x=%2B";
    expect(resolveModelDownloadUrl(page)).toBe(page.replace("/blob/", "/resolve/"));
  });

  it("refuses missing or malformed policy files and picks up corrections without restart", () => {
    for (const content of ["bad", '{"version":2,"deny":[]}', '{"version":1,"deny":["*"]}', '{"deny":[]}']) {
      writeFileSync(policy, content);
      expect(() => assertModelDownloadAllowed("https://files.example/model")).toThrow(/MODEL_DOWNLOAD_BLOCKED/);
    }
    rmSync(policy);
    expect(() => assertModelDownloadAllowed("https://files.example/model")).toThrow(/MODEL_DOWNLOAD_BLOCKED/);
    configure([]);
    assertModelDownloadAllowed("https://civitai.com/api/download/models/91");
  });

  it("stops Civitai, background jobs and host transfers before network or dispatch", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const url = "https://huggingface.co/org/example/blob/main/model.gguf?token=secret";
    await expect(startDownloadJob(url, "checkpoints")).rejects.toThrow(/MODEL_DOWNLOAD_BLOCKED/);
    await expect(downloadModelViaPack({
      base: "https://host.example", requestUrl: url, headers: {}, targetSubfolder: "checkpoints",
      filename: "model.gguf", progress: { id: "test", name: "model.gguf" },
    })).rejects.toThrow(/MODEL_DOWNLOAD_BLOCKED/);
    const result = await downloadCivitaiModelAction({ model_version_id: 91, target_subfolder: "loras" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("MODEL_DOWNLOAD_BLOCKED");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a denied hop is terminal even when a remote Manager probe normally fails open", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: "https://civitai.com/api/download/models/91" },
    }));
    await expect(probeRemoteModelPayload("https://start.example/a.gguf", ".gguf", undefined, { fetchImpl }))
      .rejects.toThrow(/MODEL_DOWNLOAD_BLOCKED/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
