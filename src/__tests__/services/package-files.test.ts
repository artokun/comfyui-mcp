import { describe, expect, it } from "vitest";
import { PackageFiles, PackageIncompleteError } from "../../services/package-files.js";

/** A package folder as npm leaves it at each step. */
function disk() {
  return { id: "old", aside: [] as string[], problem: undefined as string | undefined, checks: 0 };
}
function files(d: ReturnType<typeof disk>, limitMs = 5000) {
  return new PackageFiles({
    fingerprint: () => d.id,
    movedAside: () => d.aside,
    problem: async () => (d.checks++, d.problem),
    limitMs,
    pollMs: 5,
  });
}
const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const settledState = (p: Promise<void>) => {
  const s = { done: false };
  p.then(() => (s.done = true), () => (s.done = true));
  return s;
};

describe("waiting while npm replaces the package", () => {
  it("doesn't wait when nothing changes", () => {
    const d = disk();
    expect(files(d).wait()).toBeUndefined();
    expect(d.checks).toBe(0);
  });

  it("someone else's npm: waits until the old package's folder is gone, not only until package.json is back", async () => {
    const d = disk();
    const f = files(d);
    d.id = "";
    d.aside = [".comfyui-mcp-hP61Gyi0:7"];
    const wait = f.wait()!;
    const s = settledState(wait);
    expect(f.wait()).toBe(wait); // all agents share one wait
    d.id = "new"; // package.json is there, the Claude program is still being written
    await pause();
    expect(s.done).toBe(false);
    d.aside = [];
    await wait;
    expect(f.wait()).toBeUndefined();
    expect(d.checks).toBe(1);
  });

  it("our own npm: waits already while it downloads", async () => {
    const d = disk();
    const f = files(d);
    let end = () => {};
    const install = f.during(() => new Promise<void>((r) => (end = r)));
    const wait = f.wait()!;
    const s = settledState(wait);
    await pause();
    expect(s.done).toBe(false);
    d.id = "new";
    end();
    await install;
    await wait;
  });

  it("a download that takes longer than the wait: the old files are still there, so the agent starts", async () => {
    const d = disk();
    const f = files(d, 30);
    void f.during(() => new Promise(() => {}));
    await expect(f.wait()).resolves.toBeUndefined();
  });

  it("files that stay incomplete: an error after the limit, and a new wait next time", async () => {
    const d = disk();
    const f = files(d, 30);
    d.id = "new";
    d.problem = "Cannot find module 'x'";
    await expect(f.wait()).rejects.toThrow(PackageIncompleteError);
    d.problem = undefined;
    await expect(f.wait()).resolves.toBeUndefined();
    expect(f.wait()).toBeUndefined();
  });

  it("a folder left behind by an install that was cut off costs at most one wait", async () => {
    const d = disk();
    d.aside = [".comfyui-mcp-hP61Gyi0:7"];
    expect(files(d).wait()).toBeUndefined(); // it was there before the bridge started
    const f = files(d, 30);
    d.aside = [".comfyui-mcp-hP61Gyi0:7", ".comfyui-mcp-hP61Gyi0:8"];
    await f.wait();
    expect(f.wait()).toBeUndefined();
  });
});
