// THE PANEL-PACK ROUTE, AS A DOWNLOAD JOB.
//
// A download that cannot be streamed locally now has two server-side routes, and
// the job has to say which one it took — because what "done" MEANS differs:
//
//   - a ComfyUI-Manager dispatch settles when Manager's queue drains, which does
//     not establish that anything was fetched, so it is never "confirmed";
//   - a pack download settles when the HOST reports the file landed, having
//     refused to replace an existing file and checked the payload's format.
//
// The trap this suite exists for: a pack job is NOT a Manager dispatch
// (`viaManager: false`), and before this route existed `viaManager: false` meant
// exactly one thing — a local stream. Any reader that still reads it that way
// would stat a path on another machine and call the result "verified on disk".

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type Route = { via: "pack"; base: string } | { via: "manager"; packNote: string };

const hoisted = vi.hoisted(() => ({
  route: { via: "pack", base: "https://gpu.example:8443" } as Route,
  routeCalls: 0,
  /** What each downloadModel call was handed, and how the test settles it. */
  transfers: [] as Array<{
    server: unknown;
    dispatchToManager: unknown;
    resolve: (path: string) => void;
    reject: (err: unknown) => void;
  }>,
  /** What the host reports about the landed file. */
  result: { path: "", bytes: 1000, registered: true, resumedFrom: 0, replayed: false },
  baseline: false as boolean | undefined,
  after: true as boolean | undefined,
  landedCalls: 0,
  managerVisibilityCalls: 0,
}));

vi.mock("../../config.js", async () => {
  const actual = await vi.importActual<typeof import("../../config.js")>("../../config.js");
  return { ...actual, isRemoteMode: () => true };
});

vi.mock("../../services/model-resolver.js", async () => {
  const actual = await vi.importActual<typeof import("../../services/model-resolver.js")>(
    "../../services/model-resolver.js",
  );
  return {
    shouldDispatchDownloadToManager: vi.fn(async () => true),
    resolveServerSideRoute: vi.fn(async () => {
      hoisted.routeCalls += 1;
      return hoisted.route;
    }),
    downloadModel: vi.fn((...args: unknown[]) => {
      // The 13th parameter: the already-decided server-side route and its sinks.
      const server = args[12] as
        | {
            route?: Route;
            onPackResult?: (r: typeof hoisted.result) => void;
            onPackProgress?: (b: { downloaded: number; total: number }) => void;
          }
        | undefined;
      return new Promise<string>((resolve, reject) => {
        hoisted.transfers.push({
          server,
          dispatchToManager: args[4],
          resolve: (path: string) => {
            if (server?.route?.via === "pack") {
              server.onPackProgress?.({ downloaded: 1000, total: 1000 });
              server.onPackResult?.({ ...hoisted.result, path });
            }
            resolve(path);
          },
          reject,
        });
      });
    }),
    resolveDownloadTarget: vi.fn(async (_u: string, sub: string, filename?: string) => ({
      targetDir: `/M/${sub}`,
      filename: filename ?? "model.safetensors",
      targetPath: `/M/${sub}/${filename ?? "model.safetensors"}`,
    })),
    liveListingHasEntry: vi.fn(async () => hoisted.baseline),
    managerJobFilename: actual.managerJobFilename,
    // The REAL verdict logic, with only the network probe injected.
    verifyPackVisibility: vi.fn(
      async (sub: string, name: string, opts: Parameters<typeof actual.verifyPackVisibility>[2]) =>
        actual.verifyPackVisibility(sub, name, {
          ...opts,
          attempts: 1,
          retryMs: 0,
          probe: async () => hoisted.after,
        }),
    ),
    verifyManagerVisibility: vi.fn(async () => {
      hoisted.managerVisibilityCalls += 1;
      return { visibility: "unknown" as const, note: "manager note" };
    }),
    verifyLandedModel: vi.fn(async (targetPath: string) => {
      hoisted.landedCalls += 1;
      return { verifiedPath: targetPath, liveVisible: "unknown" as const, note: "n/a" };
    }),
  };
});

import {
  startDownloadJob,
  getDownloadJob,
  resetDownloadJobs,
  describePlacement,
  type DownloadJob,
} from "../../services/download-jobs.js";

const URL_ = "https://modelscope.cn/models/org/repo/resolve/master/style.safetensors";
const SUB = "loras";
const NAME = "style.safetensors";
const HOST_PATH = "/workspace/ComfyUI/models/loras/style.safetensors";

async function nextTransfer(index = 0): Promise<(typeof hoisted.transfers)[number]> {
  await vi.waitFor(() => {
    if (hoisted.transfers.length <= index) throw new Error(`transfer ${index} not started yet`);
  });
  return hoisted.transfers[index]!;
}

async function runToDone(
  onComplete?: (path: string, where?: { onHost: boolean }) => Promise<string[]>,
): Promise<DownloadJob> {
  const started = await startDownloadJob(URL_, SUB, NAME, undefined, onComplete);
  (await nextTransfer()).resolve(HOST_PATH);
  await started.settled;
  const job = getDownloadJob(started.job.id);
  if (!job) throw new Error("job vanished");
  return job;
}

beforeEach(() => {
  resetDownloadJobs();
  hoisted.route = { via: "pack", base: "https://gpu.example:8443" };
  hoisted.routeCalls = 0;
  hoisted.transfers = [];
  hoisted.result = { path: "", bytes: 1000, registered: true, resumedFrom: 0, replayed: false };
  hoisted.baseline = false;
  hoisted.after = true;
  hoisted.landedCalls = 0;
  hoisted.managerVisibilityCalls = 0;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("a download the host's panel pack can take", () => {
  it("records the pack route on the job before the transfer starts, and hands the writer that same route", async () => {
    const started = await startDownloadJob(URL_, SUB, NAME);
    // Decided once, at job creation — the job says its route while still in flight.
    expect(started.job.viaPack).toBe(true);
    expect(started.job.viaManager).toBe(false);
    expect(hoisted.routeCalls).toBe(1);

    const transfer = await nextTransfer();
    // The writer follows the job's record; it must not ask again and get a
    // different answer after a reconnect.
    expect((transfer.server as { route: Route }).route).toEqual(hoisted.route);
    expect(transfer.dispatchToManager).toBe(true);
    transfer.resolve(HOST_PATH);
    await started.settled;
    expect(hoisted.routeCalls).toBe(1);
  });

  it("ends CONFIRMED when the host saved it and the connected ComfyUI lists it", async () => {
    const job = await runToDone();

    expect(job.status).toBe("done");
    expect(job.path).toBe(HOST_PATH);
    expect(job.live_visible).toBe("visible");
    expect(job.hostProgress).toEqual({ downloaded: 1000, total: 1000 });

    const r = describePlacement(job);
    expect(r.confirmed).toBe(true);
    expect(r.wrongPlace).toBe(false);
    // Says WHERE: a reader must not go looking for this path on their own machine.
    expect(r.pathQualifier).toMatch(/on the ComfyUI host/);
    expect(r.pathQualifier).toMatch(/the connected ComfyUI lists it/);
  });

  it("never checks this machine's disk for a file that is on the host", async () => {
    await runToDone();
    // verifyLandedModel stats a local path. The host's path is absolute here too,
    // so running it would test the wrong machine and could even "pass".
    expect(hoisted.landedCalls).toBe(0);
    // Nor Manager's verdicts, which are worded for a dispatch that may have fetched nothing.
    expect(hoisted.managerVisibilityCalls).toBe(0);
  });

  it("is NOT confirmed when the server does not list the file — and says why, without calling it misplaced", async () => {
    hoisted.after = false;
    const job = await runToDone();

    expect(job.status).toBe("done");
    expect(job.live_visible).toBe("not-visible");
    const r = describePlacement(job);
    expect(r.confirmed).toBe(false);
    // The host put it inside a folder its own folder_paths named: not a wrong place.
    expect(r.wrongPlace).toBe(false);
    expect(r.warning).toMatch(/does not list/);
  });

  it("is not confirmed when ComfyUI has no model folder of that name", async () => {
    hoisted.result.registered = false;
    const job = await runToDone();

    const r = describePlacement(job);
    expect(r.confirmed).toBe(false);
    expect(r.warning).toMatch(/no model folder named "loras"/);
  });

  it("does not credit a same-named file that was already listed to this download", async () => {
    // The pack refuses to overwrite, so a file listed BEFORE can only be an older
    // namesake in another of the folder's directories.
    hoisted.baseline = true;
    hoisted.after = true;
    const job = await runToDone();

    const r = describePlacement(job);
    expect(r.confirmed).toBe(false);
    expect(r.warning).toMatch(/already listed .* BEFORE this download/s);
  });

  it("does confirm a download the host had already finished and reported again", async () => {
    // Re-issuing after a lost connection: the listing showed the file beforehand
    // because it IS this file.
    hoisted.baseline = true;
    hoisted.after = true;
    hoisted.result.replayed = true;
    const job = await runToDone();
    expect(describePlacement(job).confirmed).toBe(true);
  });

  it("tells a completion hook the path is on the host, not on this machine", async () => {
    const seen: Array<{ path: string; where?: { onHost: boolean } }> = [];
    const job = await runToDone(async (path, where) => {
      seen.push({ path, where });
      return ["  note"];
    });
    expect(seen).toEqual([{ path: HOST_PATH, where: { onHost: true } }]);
    expect(job.notes).toEqual(["  note"]);
  });

  it("reports the host's refusal as a failure, with nothing claimed as landed", async () => {
    const started = await startDownloadJob(URL_, SUB, NAME);
    (await nextTransfer()).reject(
      new Error(
        'The ComfyUI host refused to download "style.safetensors": models/loras/style.safetensors already exists; it was not replaced. NOTHING was downloaded.',
      ),
    );
    await started.settled;
    const job = getDownloadJob(started.job.id)!;
    expect(job.status).toBe("error");
    expect(job.error).toMatch(/already exists/);
    expect(job.path).toBeUndefined();
  });
});

describe("a download the pack cannot take", () => {
  it("falls back to a ComfyUI-Manager dispatch, recorded as one", async () => {
    hoisted.route = { via: "manager", packNote: "install or update the pack" };
    const started = await startDownloadJob(URL_, SUB, NAME);

    expect(started.job.viaManager).toBe(true);
    expect(started.job.viaPack).toBeUndefined();

    const transfer = await nextTransfer();
    expect((transfer.server as { route: Route }).route).toEqual(hoisted.route);
    transfer.resolve(`${SUB}/${NAME} (dispatched via ComfyUI-Manager)`);
    await started.settled;

    const job = getDownloadJob(started.job.id)!;
    // Manager's verdict path, and Manager's ceiling: never "confirmed".
    expect(hoisted.managerVisibilityCalls).toBe(1);
    expect(describePlacement(job).confirmed).toBe(false);
  });
});
