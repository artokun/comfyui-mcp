import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { link, mkdir, mkdtemp, opendir, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheFootprintNote } from "../../services/download-cache-footprint.js";
import { segmentScratchPath } from "../../services/download-segments.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, opendir: vi.fn(real.opendir) };
});

let dir: string;
const hash = "abcd".repeat(8);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "private-cache-1477-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

it("separates hard-linked payloads, partials and sparse scratch without leaking names or writing", async () => {
  const payload = join(dir, hash + ".safetensors");
  const staged = join(dir, "." + hash + ".partial");
  const scratch = segmentScratchPath(staged);
  await writeFile(payload, Buffer.alloc(1024));
  await link(payload, join(dir, "installed.safetensors"));
  await writeFile(staged, Buffer.alloc(103));
  await writeFile(scratch, "");
  await truncate(scratch, 1024 ** 2);
  await writeFile(join(dir, "." + hash + ".safetensors.ct"), "text");
  await writeFile(join(dir, ".random.partial"), "unrelated");
  await writeFile(join(dir, hash + ".safetensors.bak"), "unrelated");
  await mkdir(join(dir, "0".repeat(32)));
  const before = await readdir(dir);
  const note = await cacheFootprintNote(dir, true, 2 * 1024 ** 3);
  expect(note).toContain("1 KiB retained (1 file)");
  expect(note).toContain("103 B staged partials (1 file)");
  expect(note).toContain("1 MiB segmented scratch (1 file)");
  expect(note).toContain("unwritten ranges");
  expect(note).toContain("hard links share 1 KiB");
  expect(note).toContain("COMFYUI_DOWNLOAD_CACHE_DIR");
  expect(note).toContain("2 GiB");
  expect(note).toContain("unrelated files");
  expect(note).not.toContain(hash);
  expect(note).not.toContain(dir);
  expect(note).not.toContain("installed.safetensors");
  expect(await readdir(dir)).toEqual(before);
});

it("omits missing and empty caches, distinguishing a path that cannot be scanned", async () => {
  const file = join(dir, "not-a-directory");
  expect(await cacheFootprintNote(dir, false, 0)).toBe("");
  expect(await cacheFootprintNote(file, false, 0)).toBe("");
  await writeFile(file, "user content");
  expect(await cacheFootprintNote(file, false, 0)).toContain("size unknown");
  await writeFile(join(dir, hash), Buffer.alloc(316));
  const note = await cacheFootprintNote(dir, false, 0);
  expect(note).toContain("~/.comfyui-mcp/cache");
  expect(note).toContain("316 B retained");
  expect(note).toContain("No LRU limit");
});

it.skipIf(process.platform === "win32")("does not follow symlinks to a payload or a cache root", async () => {
  await writeFile(join(dir, "user-file"), "secret");
  await symlink("user-file", join(dir, hash));
  await symlink(".", join(dir, "alias"));
  expect(await cacheFootprintNote(dir, true, 0)).toBe("");
  expect(await cacheFootprintNote(join(dir, "alias"), true, 0)).toContain("unknown");
});

it("bounds unrelated entries too, closes the directory and marks incomplete totals", async () => {
  await writeFile(join(dir, hash), Buffer.alloc(93));
  let closed = false;
  let visited = 0;
  async function* many() {
    try {
      yield { name: hash, isFile: () => true };
      while (visited++ < 20_000) yield { name: "user.bin", isFile: () => true };
    } finally {
      closed = true;
    }
  }
  vi.mocked(opendir).mockResolvedValueOnce(many() as never);
  const note = await cacheFootprintNote(dir, false, 0);
  expect(note).toContain("93 B retained");
  expect(note).toContain("Scan incomplete");
  expect(visited).toBeLessThan(3000);
  expect(closed).toBe(true);
});

it("does not block status or pile up scans on a stalled filesystem", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  let entered!: () => void;
  let finished!: () => void;
  const stall = new Promise<void>((resolve) => { release = resolve; });
  const reading = new Promise<void>((resolve) => { entered = resolve; });
  const done = new Promise<void>((resolve) => { finished = resolve; });
  async function* slow() {
    try {
      entered();
      await stall;
      yield { name: hash, isFile: () => true };
    } finally {
      finished();
    }
  }
  vi.mocked(opendir).mockResolvedValueOnce(slow() as never);
  const scan = cacheFootprintNote(dir, true, 0);
  await reading;
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(await scan).toContain("size unknown");
    expect(await cacheFootprintNote(dir, true, 0)).toContain("scan is in progress");
  } finally {
    release();
    await done;
  }
});
