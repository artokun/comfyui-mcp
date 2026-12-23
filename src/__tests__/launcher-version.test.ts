// `--version` used to load the whole program first, which looks for a running ComfyUI and
// reports on stderr that there is none. The launcher answers before any of that.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPackageVersion } from "../utils/package-version.js";

const boot = vi.hoisted(() => ({ loaded: 0 }));
vi.mock("../boot.js", () => {
  boot.loaded += 1;
  return {};
});

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  vi.resetModules();
  boot.loaded = 0;
});

async function launch(...args: string[]): Promise<{ out: string; err: string }> {
  const seen = { out: "", err: "" };
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((seen.out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((seen.err += String(s)), true));
  process.argv = ["node", "index.js", ...args];
  await import("../index.js");
  return seen;
}

describe("the launcher", () => {
  it.each(["--version", "-v"])("answers %s with the version alone, without loading the program", async (flag) => {
    expect(await launch(flag)).toEqual({ out: `${readPackageVersion()}\n`, err: "" });
    expect(boot.loaded).toBe(0);
  });

  it("answers --help without loading the program", async () => {
    const { out, err } = await launch("--help");
    expect(out).toMatch(/comfyui-mcp/);
    expect(err).toBe("");
    expect(boot.loaded).toBe(0);
  });

  it("loads the program for everything else", async () => {
    await launch();
    expect(boot.loaded).toBe(1);
  });
});
