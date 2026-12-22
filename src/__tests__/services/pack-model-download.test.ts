// THE PANEL-PACK DOWNLOAD ROUTE, from the orchestrator's side.
//
// A download that cannot be streamed to a local disk used to have one route:
// ComfyUI-Manager's install-model task, which fetches only what is in Manager's
// own model list. The pack's `/comfyui_mcp_panel/models/*` routes take any https
// URL. These tests pin the three things that make that route safe to prefer:
//
//   1. it is taken ONLY on a clear "yes" from the host — every other answer
//      (absent, too old, switched off, could not ask, cannot take this request)
//      falls back to Manager, with a note that says which it was;
//   2. the end state is the HOST's, never inferred: a refusal, a failed transfer,
//      a restart and a lost connection are four different sentences;
//   3. a credential travels in the request body to the connected ComfyUI and
//      nowhere else — not into a URL, not into a log line.

import { describe, it, expect, vi, beforeEach } from "vitest";

const hoisted = vi.hoisted(() => ({
  /** Every request the code under test made, in order. */
  calls: [] as Array<{ url: string; method: string; headers: Record<string, string>; body?: string }>,
  /** The host. Set per test. */
  respond: (async () => new Response("{}", { status: 404 })) as (
    url: string,
    init?: RequestInit,
  ) => Promise<Response>,
  rows: [] as Array<Record<string, unknown>>,
  logged: [] as string[],
}));

vi.mock("../../comfyui/fetch.js", async () => {
  const actual = await vi.importActual<typeof import("../../comfyui/fetch.js")>(
    "../../comfyui/fetch.js",
  );
  return {
    ...actual,
    comfyuiFetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      hoisted.calls.push({
        url,
        method: init?.method ?? "GET",
        headers: { ...((init?.headers as Record<string, string>) ?? {}) },
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return hoisted.respond(url, init);
    }),
  };
});

vi.mock("../../services/download-progress.js", async () => {
  const actual = await vi.importActual<typeof import("../../services/download-progress.js")>(
    "../../services/download-progress.js",
  );
  return {
    ...actual,
    reportDownloadProgress: vi.fn((row: Record<string, unknown>) => {
      hoisted.rows.push(row);
    }),
  };
});

vi.mock("../../utils/logger.js", () => {
  const record = (...args: unknown[]): void => {
    hoisted.logged.push(JSON.stringify(args));
  };
  return { logger: { debug: record, info: record, warn: record, error: record } };
});

import {
  chooseServerSideRoute,
  downloadModelViaPack,
  probePackModelDownload,
} from "../../services/pack-model-download.js";

const BASE = "https://gpu.example:8443";
const VERSION = `${BASE}/comfyui_mcp_panel/version`;
const START = `${BASE}/comfyui_mcp_panel/models/download`;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const CAPABILITY = {
  api: 1,
  enabled: true,
  extensions: [".safetensors", ".sft", ".gguf"],
  schemes: ["https"],
  auth_headers: ["authorization", "x-api-key"],
  max_bytes: 100 * 1024 ** 3,
  resume: true,
};

const versionBody = (model_download?: unknown): unknown => ({
  version: "9.9.9",
  ...(model_download === undefined ? {} : { model_download }),
});

const REQUEST = {
  requestUrl: "https://huggingface.co/org/repo/resolve/main/lora.safetensors",
  filename: "lora.safetensors",
  headers: {} as Record<string, string>,
  cloudAuth: false,
};

/** A host view of one download. */
const view = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "dl-1",
  status: "downloading",
  path: "/workspace/ComfyUI/models/loras/lora.safetensors",
  registered: true,
  downloaded: 0,
  total: 1000,
  bytes_per_sec: 0,
  resumed_from: 0,
  error: null,
  code: null,
  ...over,
});

const OPTS = {
  base: BASE,
  requestUrl: REQUEST.requestUrl,
  headers: {} as Record<string, string>,
  targetSubfolder: "loras/style",
  filename: "lora.safetensors",
  progress: { id: "tray-1", name: "lora.safetensors", destinationId: "a".repeat(64), attempt: 123 },
  pollMs: 1,
};

beforeEach(() => {
  hoisted.calls.length = 0;
  hoisted.rows.length = 0;
  hoisted.logged.length = 0;
  hoisted.respond = async () => new Response("{}", { status: 404 });
});

describe("probePackModelDownload — what asking the host established", () => {
  it("reports the route as available when the pack advertises it enabled", async () => {
    hoisted.respond = async () => json(versionBody(CAPABILITY));
    const probe = await probePackModelDownload(BASE);
    expect(probe.state).toBe("available");
    expect(hoisted.calls).toEqual([expect.objectContaining({ url: VERSION, method: "GET" })]);
    if (probe.state === "available") {
      expect(probe.capability.authHeaders).toEqual(["authorization", "x-api-key"]);
    }
  });

  it("keeps 'installed but switched off' apart from 'not there'", async () => {
    hoisted.respond = async () =>
      json(
        versionBody({
          ...CAPABILITY,
          enabled: false,
          reason: "opt_in_required",
          message: "Set COMFYUI_MCP_MODEL_DOWNLOAD=1 and restart ComfyUI.",
        }),
      );
    const probe = await probePackModelDownload(BASE);
    expect(probe.state).toBe("disabled");
    if (probe.state === "disabled") expect(probe.capability.reason).toBe("opt_in_required");
  });

  it("treats no version route, an older pack, and an unknown contract as absent", async () => {
    hoisted.respond = async () => new Response("not found", { status: 404 });
    expect((await probePackModelDownload(BASE)).state).toBe("absent");

    hoisted.respond = async () => json(versionBody());
    expect((await probePackModelDownload(BASE)).state).toBe("absent");

    // A contract this build does not speak is never guessed at.
    hoisted.respond = async () => json(versionBody({ ...CAPABILITY, api: 2 }));
    expect((await probePackModelDownload(BASE)).state).toBe("absent");
  });

  it("says 'unknown', not 'absent', when the host could not be asked", async () => {
    hoisted.respond = async () => {
      throw new TypeError("fetch failed");
    };
    expect((await probePackModelDownload(BASE)).state).toBe("unknown");

    hoisted.respond = async () => new Response("bad gateway", { status: 502 });
    expect((await probePackModelDownload(BASE)).state).toBe("unknown");

    hoisted.respond = async () => new Response("<html>", { status: 200 });
    expect((await probePackModelDownload(BASE)).state).toBe("unknown");
  });
});

describe("chooseServerSideRoute — pack on a clear yes, Manager otherwise", () => {
  it("takes the pack route for an https weight file the pack accepts", async () => {
    hoisted.respond = async () => json(versionBody(CAPABILITY));
    expect(await chooseServerSideRoute(REQUEST, BASE)).toEqual({ via: "pack", base: BASE });
  });

  it("takes it with a HuggingFace/CivitAI bearer header, which the pack forwards", async () => {
    hoisted.respond = async () => json(versionBody(CAPABILITY));
    const route = await chooseServerSideRoute(
      { ...REQUEST, headers: { Authorization: "Bearer hf_secretsecretsecret" } },
      BASE,
    );
    expect(route.via).toBe("pack");
  });

  it.each([
    ["a pickle checkpoint", { ...REQUEST, filename: "model.ckpt" }, /only saves .*\.safetensors.*pickle/s],
    ["a non-https URL", { ...REQUEST, requestUrl: "http://example.com/lora.safetensors" }, /only fetches https/],
    ["a header it will not forward", { ...REQUEST, headers: { Cookie: "a=b" } }, /does not forward a "Cookie"/],
    ["cloud-storage credentials", { ...REQUEST, cloudAuth: true }, /cloud-storage credentials/],
  ])("falls back to Manager for %s, and says why", async (_label, request, why) => {
    hoisted.respond = async () => json(versionBody(CAPABILITY));
    const route = await chooseServerSideRoute(request, BASE);
    expect(route.via).toBe("manager");
    if (route.via === "manager") expect(route.packNote).toMatch(why);
  });

  it("falls back when the route is switched off, relaying the host's own remedy", async () => {
    hoisted.respond = async () =>
      json(
        versionBody({
          ...CAPABILITY,
          enabled: false,
          reason: "opt_in_required",
          message: "Set COMFYUI_MCP_MODEL_DOWNLOAD=1 and restart ComfyUI.",
        }),
      );
    const route = await chooseServerSideRoute(REQUEST, BASE);
    expect(route).toEqual({
      via: "manager",
      packNote: expect.stringContaining("Set COMFYUI_MCP_MODEL_DOWNLOAD=1 and restart ComfyUI."),
    });
  });

  it("falls back when the pack is absent or too old, and says to install or update it", async () => {
    hoisted.respond = async () => json(versionBody());
    const route = await chooseServerSideRoute(REQUEST, BASE);
    expect(route.via).toBe("manager");
    if (route.via === "manager") expect(route.packNote).toMatch(/Install or update comfyui-mcp-panel/);
  });

  it("says NOTHING about the pack when the host could not be asked", async () => {
    hoisted.respond = async () => {
      throw new TypeError("fetch failed");
    };
    // Recommending an install to someone who may already have it would be a guess.
    expect(await chooseServerSideRoute(REQUEST, BASE)).toEqual({ via: "manager", packNote: "" });
  });
});

describe("downloadModelViaPack — the transfer, as the host reports it", () => {
  it("starts with a JSON POST, follows the host's progress, and returns the host's path", async () => {
    const polls = [view({ downloaded: 400 }), view({ downloaded: 900 }), view({ status: "done", downloaded: 1000 })];
    hoisted.respond = async (url, init) => {
      if (url === START && init?.method === "POST") return json(view(), 202);
      return json(polls.shift() ?? view({ status: "done", downloaded: 1000 }));
    };
    const seen: number[] = [];
    const result = await downloadModelViaPack({
      ...OPTS,
      onProgress: (b) => seen.push(b.downloaded),
    });

    expect(result).toEqual({
      path: "/workspace/ComfyUI/models/loras/lora.safetensors",
      bytes: 1000,
      registered: true,
      resumedFrom: 0,
      replayed: false,
    });
    const start = hoisted.calls[0]!;
    // The pack's CSRF gate refuses a POST that does not declare JSON.
    expect(start.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(start.body!)).toEqual({
      url: REQUEST.requestUrl,
      folder: "loras",
      subfolder: "style",
      filename: "lora.safetensors",
    });
    expect(seen).toEqual([0, 400, 900]);
    // The tray saw real bytes, and a final row that closes it.
    expect(hoisted.rows.map((r) => r.status)).toEqual([
      "downloading",
      "downloading",
      "downloading",
      "done",
    ]);
    for (const row of hoisted.rows) expect(row).toMatchObject(OPTS.progress);
    expect(hoisted.rows.at(-1)).toMatchObject({ id: "tray-1", downloaded: 1000, total: 1000 });
  });

  it("marks a download the host had already finished as replayed", async () => {
    hoisted.respond = async () => json(view({ status: "done", downloaded: 1000 }), 200);
    const result = await downloadModelViaPack(OPTS);
    expect(result.replayed).toBe(true);
    // Nothing to poll: the start reply was already the end state.
    expect(hoisted.calls).toHaveLength(1);
  });

  it.each([
    ["exists", 409, "models/loras/lora.safetensors already exists; it was not replaced."],
    ["private_address", 400, "That address resolves to a private network."],
    ["extension_not_allowed", 400, "Only .safetensors, .sft and .gguf files can be downloaded."],
    ["opt_in_required", 403, "Set COMFYUI_MCP_MODEL_DOWNLOAD=1 and restart ComfyUI."],
  ])("relays a %s refusal in the host's words and says nothing was downloaded", async (code, status, said) => {
    hoisted.respond = async () => json({ error: said, code }, status);
    const err = await downloadModelViaPack(OPTS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(said);
    expect((err as Error).message).toContain("NOTHING was downloaded");
    expect((err as { details?: { code?: string } }).details?.code).toBe(code);
    // A refusal is the end of it: no status polling against a job that never existed.
    expect(hoisted.calls).toHaveLength(1);
  });

  it("ends the host's sentence before adding its own", async () => {
    // The pack's refusals do not all end in a full stop; run together, the reader
    // gets "…no hidden or empty components NOTHING was downloaded".
    hoisted.respond = async () =>
      json({ error: "subfolder must be a relative path inside the folder", code: "path_escape" }, 400);
    const err = (await downloadModelViaPack(OPTS).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("inside the folder. NOTHING was downloaded.");
  });

  it("reports a transfer the host could not finish as a failure, with its reason", async () => {
    hoisted.respond = async (url, init) => {
      if (url === START && init?.method === "POST") return json(view(), 202);
      return json(
        view({ status: "error", code: "not_a_model", error: "The server sent a web page, not a model file." }),
      );
    };
    const err = (await downloadModelViaPack(OPTS).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("could not download");
    expect(err.message).toContain("The server sent a web page, not a model file.");
    expect(hoisted.rows.at(-1)?.status).toBe("error");
  });

  it("cancels ON THE HOST when the caller aborts, then rejects as an abort", async () => {
    const controller = new AbortController();
    let pollCount = 0;
    hoisted.respond = async (url, init) => {
      if (url === START && init?.method === "POST") return json(view(), 202);
      if (url.endsWith("/cancel")) return json(view({ status: "cancelled" }));
      pollCount += 1;
      if (pollCount === 2) controller.abort();
      return json(view({ downloaded: 100 * pollCount }));
    };
    const err = (await downloadModelViaPack({ ...OPTS, signal: controller.signal }).catch(
      (e: unknown) => e,
    )) as Error;
    expect(err.name).toBe("AbortError");
    const cancel = hoisted.calls.find((c) => c.url.endsWith("/cancel"));
    // Without this the "cancelled" download keeps filling the host's disk.
    expect(cancel).toMatchObject({
      url: `${START}/dl-1/cancel`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
  });

  it("says ComfyUI restarted — and that the partial is kept — when the host forgets the download", async () => {
    hoisted.respond = async (url, init) => {
      if (url === START && init?.method === "POST") return json(view(), 202);
      return new Response("{}", { status: 404 });
    };
    const err = (await downloadModelViaPack(OPTS).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/restarted while it was fetching/);
    expect(err.message).toMatch(/re-issuing this same download resumes it/);
  });

  it("keeps watching through unanswered status checks instead of declaring failure", async () => {
    let pollCount = 0;
    hoisted.respond = async (url, init) => {
      if (url === START && init?.method === "POST") return json(view(), 202);
      pollCount += 1;
      if (pollCount <= 3) throw new TypeError("fetch failed");
      return json(view({ status: "done", downloaded: 1000 }));
    };
    await expect(downloadModelViaPack(OPTS)).resolves.toMatchObject({ bytes: 1000 });
  });

  it("does not claim a start that could not be delivered either way", async () => {
    hoisted.respond = async () => {
      throw new TypeError("fetch failed");
    };
    const err = (await downloadModelViaPack(OPTS).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/Whether the host began fetching is NOT known/);
  });

  it("sends a credential in the request body only, and never writes it to a log", async () => {
    const TOKEN = "hf_abcdefghijklmnopqrstuvwxyz012345";
    const polls = [view({ downloaded: 500 }), view({ status: "done", downloaded: 1000 })];
    hoisted.respond = async (url, init) => {
      if (url === START && init?.method === "POST") return json(view(), 202);
      if (url.endsWith("/cancel")) throw new TypeError("fetch failed");
      return json(polls.shift() ?? view({ status: "done", downloaded: 1000 }));
    };
    await downloadModelViaPack({ ...OPTS, headers: { Authorization: `Bearer ${TOKEN}` } });

    const start = hoisted.calls[0]!;
    expect(JSON.parse(start.body!).headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    // It is the BODY's job. Not a request header to the ComfyUI host (which would
    // be read as authenticating to ComfyUI itself), and not any URL.
    expect(JSON.stringify(start.headers)).not.toContain(TOKEN);
    for (const call of hoisted.calls) expect(call.url).not.toContain(TOKEN);
    for (const call of hoisted.calls.slice(1)) expect(call.body ?? "").not.toContain(TOKEN);
    expect(hoisted.logged.join("\n")).not.toContain(TOKEN);
    expect(JSON.stringify(hoisted.rows)).not.toContain(TOKEN);

    // The failure paths log too (an undeliverable cancel warns) — same rule there.
    const controller = new AbortController();
    hoisted.calls.length = 0;
    hoisted.respond = async (url, init) => {
      if (url === START && init?.method === "POST") return json(view(), 202);
      if (url.endsWith("/cancel")) throw new TypeError("fetch failed");
      controller.abort();
      return json(view({ downloaded: 100 }));
    };
    await downloadModelViaPack({
      ...OPTS,
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: controller.signal,
    }).catch(() => undefined);
    expect(hoisted.logged.some((l) => l.includes("Could not deliver a download cancel"))).toBe(true);
    expect(hoisted.logged.join("\n")).not.toContain(TOKEN);
  });
});
