// A TOKEN SAVED ON THIS MACHINE, AND A DOWNLOAD THE COMFYUI HOST PERFORMS.
//
// The CivitAI and HuggingFace tokens a user saves are stored where comfyui-mcp
// runs. With a remote ComfyUI the file is fetched by the HOST, through the panel
// pack's downloader — so the token is only worth anything if it travels with that
// one request. These tests drive the real resolver against a stand-in host and
// read what the host was actually sent:
//
//   - the saved token arrives as an Authorization header in the request body;
//   - it is attached for BOTH of CivitAI's domains and for HuggingFace, and for
//     nothing else;
//   - it is never part of the URL the host is told to fetch, and never logged.
//
// Every token here is fake.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const FAKE_CIVITAI = "fake-civitai-token-aaaaaaaaaaaaaaaa";
const FAKE_HF = "hf_fakeFAKEfakeFAKEfakeFAKEfakeFAKE00";

const hoisted = vi.hoisted(() => ({
  posts: [] as Array<{ url: string; body: Record<string, unknown> }>,
  logged: [] as string[],
}));

vi.mock("../../config.js", async () => {
  const actual = await vi.importActual<typeof import("../../config.js")>("../../config.js");
  return {
    ...actual,
    isRemoteMode: () => true,
    getComfyUIBaseUrl: () => "https://gpu.example:8443",
  };
});

vi.mock("../../comfyui/fetch.js", async () => {
  const actual = await vi.importActual<typeof import("../../comfyui/fetch.js")>(
    "../../comfyui/fetch.js",
  );
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  return {
    ...actual,
    // The ComfyUI host: a panel pack that offers server-side downloads, and
    // reports each one finished straight away.
    comfyuiFetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/comfyui_mcp_panel/version")) {
        return json({
          version: "9.9.9",
          model_download: {
            api: 1,
            enabled: true,
            extensions: [".safetensors", ".sft", ".gguf"],
            schemes: ["https"],
            auth_headers: ["authorization", "x-api-key"],
          },
        });
      }
      if (url.endsWith("/comfyui_mcp_panel/models/download") && init?.method === "POST") {
        hoisted.posts.push({ url, body: JSON.parse(String(init.body)) });
        return json({
          id: "job-1",
          status: "done",
          path: "/models/loras/x.safetensors",
          registered: true,
          downloaded: 10,
          total: 10,
        });
      }
      return json({}, 404);
    }),
  };
});

vi.mock("../../services/download-progress.js", async () => {
  const actual = await vi.importActual<typeof import("../../services/download-progress.js")>(
    "../../services/download-progress.js",
  );
  return { ...actual, reportDownloadProgress: vi.fn() };
});

vi.mock("../../utils/logger.js", () => {
  const record = (...args: unknown[]): void => {
    hoisted.logged.push(JSON.stringify(args));
  };
  return { logger: { info: record, warn: record, error: record, debug: record } };
});

import { config } from "../../config.js";
import { downloadModel, resolveServerSideRoute } from "../../services/model-resolver.js";

/** Route a download the way a job does, then run it; return what the host was sent. */
async function downloadOnHost(url: string, filename: string) {
  const route = await resolveServerSideRoute(url, "loras", filename);
  expect(route.via, "the stand-in host offers the pack route").toBe("pack");
  await downloadModel(
    url,
    "loras",
    filename,
    undefined,
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { route },
  );
  expect(hoisted.posts).toHaveLength(1);
  return hoisted.posts[0].body as { url: string; headers?: Record<string, string> };
}

let savedHfEndpoint: string | undefined;

beforeEach(() => {
  hoisted.posts.length = 0;
  hoisted.logged.length = 0;
  savedHfEndpoint = process.env.HF_ENDPOINT;
  delete process.env.HF_ENDPOINT;
  config.civitaiApiToken = FAKE_CIVITAI;
  config.huggingfaceToken = FAKE_HF;
});

afterEach(() => {
  config.civitaiApiToken = undefined;
  config.huggingfaceToken = undefined;
  if (savedHfEndpoint === undefined) delete process.env.HF_ENDPOINT;
  else process.env.HF_ENDPOINT = savedHfEndpoint;
});

describe("a saved token and a download the ComfyUI host performs", () => {
  it("sends the saved CivitAI token to the host with the request, as a header", async () => {
    const url = "https://civitai.com/api/download/models/4242";
    const sent = await downloadOnHost(url, "x.safetensors");
    expect(sent.headers).toEqual({ Authorization: `Bearer ${FAKE_CIVITAI}` });
    expect(sent.url).toBe(url);
  });

  it("does the same for CivitAI's second domain", async () => {
    // Every host check knew only civitai.com, so a civitai.red link was fetched
    // with no token however valid the saved one was.
    const url = "https://civitai.red/api/download/models/4242";
    const sent = await downloadOnHost(url, "x.safetensors");
    expect(sent.headers).toEqual({ Authorization: `Bearer ${FAKE_CIVITAI}` });
    expect(sent.url).toBe(url);
  });

  it("sends the saved HuggingFace token for a HuggingFace file", async () => {
    const url = "https://huggingface.co/acme/gated/resolve/main/x.safetensors";
    const sent = await downloadOnHost(url, "x.safetensors");
    expect(sent.headers).toEqual({ Authorization: `Bearer ${FAKE_HF}` });
  });

  it("sends neither token to any other site, lookalikes included", async () => {
    for (const url of [
      "https://example.org/models/x.safetensors",
      "https://civitai.com.evil.example/api/download/models/4242",
      "https://huggingface.co.evil.example/acme/x.safetensors",
      "https://example.org/x.safetensors?ref=civitai.red",
    ]) {
      hoisted.posts.length = 0;
      const sent = await downloadOnHost(url, "x.safetensors");
      expect(sent.headers, url).toBeUndefined();
    }
  });

  it("never puts a token in the URL the host fetches, and never logs one", async () => {
    await downloadOnHost("https://civitai.com/api/download/models/4242", "x.safetensors");
    hoisted.posts.length = 0;
    await downloadOnHost("https://huggingface.co/acme/gated/resolve/main/y.safetensors", "y.safetensors");
    const everythingLogged = hoisted.logged.join("\n");
    for (const token of [FAKE_CIVITAI, FAKE_HF]) {
      expect(hoisted.posts[0].body.url).not.toContain(token);
      expect(hoisted.posts[0].url).not.toContain(token);
      expect(everythingLogged).not.toContain(token);
    }
    // It did log the download — so "nothing leaked" is not "nothing was logged".
    expect(everythingLogged).toContain("credentialed");
  });
});
