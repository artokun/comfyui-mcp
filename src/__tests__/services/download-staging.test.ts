// #1477. Exercise real transfers into temp directories. Mock only the device
// split and upstream HTTP, so CI does not require mounting two filesystems.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  return fs.mkdtemp(path.join(os.tmpdir(), "cmcp-staging-home-"));
});
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), homedir: () => home,
}));

import { downloadCacheIdentity, downloadWithCache } from "../../services/download-cache.js";
import {
  destinationPartialPath,
  destinationStagingFor,
  stagingVolumes,
  volumeDevice,
} from "../../services/download-staging.js";
import { setDownloadRetryPolicyForTests } from "../../services/download-retry.js";

const fetchMock = vi.fn();
let models: string;
let targetPath: string;
let url: string;
let partial: string;

beforeEach(async () => {
  models = await mkdtemp(join(tmpdir(), "cmcp-staging-models-"));
  targetPath = join(models, "output.safetensors");
  url = "https://example.com/" + crypto.randomUUID() + ".safetensors";
  vi.stubEnv("COMFYUI_DOWNLOAD_CACHE_DIR", undefined);
  vi.stubEnv("COMFYUI_LRU_CACHE_SIZE_GB", undefined);
  vi.stubGlobal("fetch", fetchMock.mockReset());
  vi.spyOn(stagingVolumes, "device").mockImplementation(async path => path === models ? 2 : 1);
  partial = destinationPartialPath(downloadCacheIdentity(url).cacheKey, targetPath);
  setDownloadRetryPolicyForTests({ maxAttempts: 1, stallTimeoutMs: 0 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(models, { recursive: true, force: true });
});
afterAll(async () => { await rm(home, { recursive: true, force: true }); });

describe("#1477 destination-volume staging", () => {
  it("finds the actual device even before the staging folder is created", async () => {
    expect(await volumeDevice(join(models, "future", "folder"))).toBe((await stat(models)).dev);
  });

  it("installs once and does not leave a cache copy in either directory", async () => {
    const cache = downloadCacheIdentity(url);
    expect(cache.cachePath.startsWith(home)).toBe(true);
    const stages: string[] = [];
    const landed: string[] = [];
    const data = new Uint8Array(300).fill(0xbd);
    fetchMock.mockResolvedValueOnce(new Response(data, { headers: { "content-length": "300" } }));
    const result = await downloadWithCache({
      url, targetPath, headers: {}, onStagedPartialPath: path => stages.push(path),
      onLanded: path => landed.push(path),
    });
    expect(result).toEqual({ usedCache: false, targetPath });
    expect(stages).toEqual([partial]);
    expect(landed).toEqual([targetPath]);
    expect(await readFile(targetPath)).toEqual(Buffer.from(data));
    expect(await readdir(dirname(partial))).toEqual([]);
    await expect(stat(cache.cachePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(cache.partialPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resumes the exact writer's partial through the same validator handshake", async () => {
    await mkdir(dirname(partial), { mode: 0o700 });
    await writeFile(partial, "AAAA");
    await writeFile(partial + ".etag", '"resume"');
    fetchMock.mockResolvedValueOnce(new Response("BBBB", {
      status: 206, headers: { "content-range": "bytes 4-7/8", etag: '"resume"' },
    }));
    await downloadWithCache({ url, targetPath, headers: {} });
    const headers = new Headers(fetchMock.mock.calls[0][1].headers);
    expect(headers.get("range")).toBe("bytes=4-");
    expect(headers.get("if-range")).toBe('"resume"');
    expect(await readFile(targetPath, "utf8")).toBe("AAAABBBB");
    expect(await readdir(dirname(partial))).toEqual([]);
  });

  it("does not serve the previous destination or install rejected model bytes", async () => {
    await writeFile(targetPath, "existing model");
    fetchMock.mockResolvedValueOnce(new Response("<html>Bad gateway</html>", {
      headers: { "content-type": "text/html" },
    }));
    const onLanded = vi.fn();
    await expect(downloadWithCache({ url, targetPath, headers: {}, onLanded })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onLanded).not.toHaveBeenCalled();
    expect(await readFile(targetPath, "utf8")).toBe("existing model");
  });

  it("sends a different transfer to each destination and isolates credentials", async () => {
    const second = join(models, "other.safetensors");
    expect(destinationPartialPath(downloadCacheIdentity(url, { Authorization: "test" }).cacheKey, targetPath)).not.toBe(partial);
    const stages = new Set<string>();
    fetchMock.mockImplementation(async () => new Response("model data"));
    await Promise.all([targetPath, second].map(path => downloadWithCache({
      url, headers: {}, targetPath: path, onStagedPartialPath: p => stages.add(p),
    })));
    expect(stages.size).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const path of [targetPath, second]) expect(await readFile(path, "utf8")).toBe("model data");
  });

  it("leaves existing home entries and resumable transfers in place", async () => {
    const cache = downloadCacheIdentity(url);
    await mkdir(dirname(cache.cachePath), { recursive: true });
    await writeFile(cache.cachePath, "previously cached");
    const result = await downloadWithCache({ url, targetPath, headers: {} });
    expect(result.usedCache).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(targetPath, "utf8")).toBe("previously cached");
    await rm(cache.cachePath);
    await writeFile(cache.partialPath, "previous partial");
    expect(await destinationStagingFor(cache, targetPath)).toBeUndefined();
    expect(await readFile(cache.partialPath, "utf8")).toBe("previous partial");
  });

  it("honors an explicit cache and keeps same or unknown devices on the existing path", async () => {
    const cache = downloadCacheIdentity(url);
    const explicit = join(home, "configured");
    vi.stubEnv("COMFYUI_DOWNLOAD_CACHE_DIR", '"' + explicit + '"');
    expect(await destinationStagingFor(cache, targetPath)).toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response("explicit cache"));
    const result = await downloadWithCache({ url, targetPath, headers: {} });
    expect(dirname(result.cachePath!)).toBe(explicit);
    vi.stubEnv("COMFYUI_DOWNLOAD_CACHE_DIR", "   ");
    expect(await destinationStagingFor(cache, targetPath)).toBe(partial);
    vi.mocked(stagingVolumes.device).mockResolvedValue(4);
    expect(await destinationStagingFor(cache, targetPath)).toBeUndefined();
    vi.mocked(stagingVolumes.device).mockResolvedValue(undefined);
    expect(await destinationStagingFor(cache, targetPath)).toBeUndefined();
  });

  it("keeps existing partial bytes and the target on cancellation", async () => {
    await mkdir(dirname(partial), { mode: 0o700 });
    await writeFile(partial, "AAAA");
    await writeFile(partial + ".etag", '"prior"');
    await writeFile(targetPath, "keep");
    const controller = new AbortController();
    controller.abort();
    const onLanded = vi.fn();
    await expect(downloadWithCache({
      url, targetPath, headers: {}, signal: controller.signal, onLanded,
    })).rejects.toThrow();
    expect(await readFile(partial, "utf8")).toBe("AAAA");
    expect(await readFile(targetPath, "utf8")).toBe("keep");
    expect(onLanded).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("will not write through a pre-existing link in a models folder", async () => {
    await mkdir(dirname(partial), { mode: 0o700 });
    await writeFile(targetPath, "keep");
    await link(targetPath, partial);
    await expect(downloadWithCache({ url, targetPath, headers: {} })).rejects.toThrow(/unexpected staged/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(targetPath, "utf8")).toBe("keep");
  });

  it("refuses a staging directory redirected by a symlink or Windows junction", async () => {
    const other = join(models, "unrelated");
    await mkdir(other);
    await symlink(other, dirname(partial), process.platform === "win32" ? "junction" : "dir");
    await expect(downloadWithCache({ url, targetPath, headers: {} })).rejects.toThrow(/redirected/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readdir(other)).toEqual([]);
  });
});
