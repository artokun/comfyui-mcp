import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #3203: unloadAllLmstudio returned (and logged as "unloaded") every candidate
// model even when no `lms` command ran or the command failed. These drive the
// real service with a mocked /api/v0/models listing, a mocked CLI lookup and a
// mocked execFile — no LM Studio, model or GPU is involved.
//
// Port 11234 on loopback is never contacted (fetch is mocked).

const { execFileMock, cliPathMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  cliPathMock: vi.fn<() => string | null>(),
}));

vi.mock("node:child_process", () => ({ execFile: execFileMock }));
vi.mock("../../orchestrator/backend-readiness.js", () => ({ lmstudioCliPath: cliPathMock }));

import { unloadAllLmstudio } from "../../services/lmstudio-lifecycle.js";
import { logger } from "../../utils/logger.js";

const HOST = "http://127.0.0.1:11234/v1";
const MODELS_URL = "http://127.0.0.1:11234/api/v0/models";

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

/** Make execFile succeed, except for arg lists `fails` returns true for. */
function cliResults(fails: (args: string[]) => boolean = () => false): void {
  execFileMock.mockImplementation(
    (_cli: string, args: string[], _opts: unknown, cb: ExecCallback) => {
      if (fails(args)) cb(new Error("exit 1"), "", "Error: model not found");
      else cb(null, "ok", "");
    },
  );
}

const cliArgs = (): string[][] => execFileMock.mock.calls.map((c) => c[1] as string[]);

describe("unloadAllLmstudio reports only what was unloaded (#3203)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let info: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    execFileMock.mockReset();
    cliPathMock.mockReset();
    cliPathMock.mockReturnValue("lms");
    fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "incoming", state: "loaded", type: "llm" },
              { id: "old", state: "loaded", type: "llm" },
              { id: "other", state: "loaded", type: "llm" },
              { id: "embedder", state: "loaded", type: "embeddings" },
              { id: "idle", state: "not-loaded", type: "llm" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    info = vi.spyOn(logger, "info").mockImplementation(() => {});
    vi.spyOn(logger, "debug").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const unloadedLogs = (): string[] =>
    info.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("unloaded"));

  it("returns nothing and logs no unload when the lms CLI is missing", async () => {
    cliPathMock.mockReturnValue(null);
    cliResults();

    expect(await unloadAllLmstudio(HOST)).toEqual([]);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(unloadedLogs()).toEqual([]);
  });

  it("returns nothing and logs no unload when `unload --all` fails", async () => {
    cliResults(() => true);

    expect(await unloadAllLmstudio(HOST)).toEqual([]);
    expect(cliArgs()).toEqual([["unload", "--all"]]);
    expect(unloadedLogs()).toEqual([]);
  });

  it("returns and logs only the models whose own unload succeeded", async () => {
    cliResults((args) => args[1] === "other");

    expect(await unloadAllLmstudio(HOST, "incoming")).toEqual(["old"]);
    // The failure does not stop the loop, and the spared model is never touched.
    expect(cliArgs()).toEqual([
      ["unload", "old"],
      ["unload", "other"],
    ]);
    expect(unloadedLogs()).toEqual(["[lmstudio] unloaded 1 model(s) to free VRAM: old"]);
  });

  it("control: a successful bulk unload returns and logs every loaded LLM", async () => {
    cliResults();

    expect(await unloadAllLmstudio(HOST)).toEqual(["incoming", "old", "other"]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(MODELS_URL);
    expect(cliArgs()).toEqual([["unload", "--all"]]);
    expect(unloadedLogs()).toEqual([
      "[lmstudio] unloaded 3 model(s) to free VRAM: incoming, old, other",
    ]);
  });

  it("control: a successful per-model unload spares the incoming model", async () => {
    cliResults();

    expect(await unloadAllLmstudio(HOST, "incoming")).toEqual(["old", "other"]);
    expect(cliArgs()).toEqual([
      ["unload", "old"],
      ["unload", "other"],
    ]);
  });

  it("control: a remote host is never listed or unloaded", async () => {
    cliResults();

    expect(await unloadAllLmstudio("http://203.0.113.7:1234/v1")).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
