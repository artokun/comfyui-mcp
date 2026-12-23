import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadFetch } from "../../services/download-proxy.js";
import { calliopeEnv, calliopeStatus, openCalliope, writeCalliopeConfig } from "../../services/calliope.js";

vi.mock("../../services/download-proxy.js", () => ({ downloadFetch: vi.fn() }));

const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "calliope-"));
  vi.stubEnv("COMFYUI_MCP_DATA_DIR", dir);
  // Nothing answers, whatever runs on this computer.
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("Calliope's settings file", () => {
  const first = { comfyui_base_url: "http://127.0.0.1:8188", comfy_api_base_url: "http://127.0.0.1:8189" };
  const second = { comfyui_base_url: "http://127.0.0.1:8000", comfy_api_base_url: "http://127.0.0.1:8190" };

  it("follows ComfyUI to a new address and keeps the user's other settings", () => {
    writeCalliopeConfig(dir, first);
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ ...json(file), queue_concurrency: 2 }));
    writeCalliopeConfig(dir, second);
    expect(json(file)).toEqual({ ...second, queue_concurrency: 2, data_dir: join(dir, "data") });
  });

  it("leaves an address the user chose alone", () => {
    writeCalliopeConfig(dir, first);
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ ...json(file), comfyui_base_url: "http://render-box:8188" }));
    writeCalliopeConfig(dir, second);
    expect(json(file)).toMatchObject({ ...second, comfyui_base_url: "http://render-box:8188" });
  });
});

describe("the environment Calliope runs in", () => {
  it("holds none of our secrets, nor another Python's settings", () => {
    const kept = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "COMFYUI_MCP_CONSOLE_TOKEN", "HF_TOKEN", "A_KEY_ADDED_LATER", "PYTHONPATH", "VIRTUAL_ENV"];
    for (const name of kept) vi.stubEnv(name, "private");
    const env = calliopeEnv({ CALLIOPE_CONFIG_FILE: "config.json" });
    expect(Object.values(env)).not.toContain("private");
    expect(env.CALLIOPE_CONFIG_FILE).toBe("config.json");
  });

  it("keeps the search path and the network settings, however they are written", () => {
    vi.stubEnv("https_proxy", "http://proxy.example:3128");
    vi.stubEnv("SSL_CERT_FILE", "/certs/office.pem");
    vi.stubEnv("LC_ALL", "en_US.UTF-8");
    const env = calliopeEnv();
    const get = (name: string) => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
    expect(get("PATH")).toBe(process.env.PATH);
    expect(get("HTTPS_PROXY")).toBe("http://proxy.example:3128");
    expect(env).toMatchObject({ SSL_CERT_FILE: "/certs/office.pem", LC_ALL: "en_US.UTF-8" });
  });
});

describe("installing Calliope", () => {
  it("downloads nothing until the user asks for the install", async () => {
    expect(await openCalliope({ install: false })).toMatchObject({ installed: false, running: false, step: null });
    expect(downloadFetch).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a download that isn't the expected file, and says which step failed", async () => {
    vi.mocked(downloadFetch).mockImplementation(async () => new Response("not uv"));
    mkdirSync(join(dir, "calliope", "data"), { recursive: true });
    expect((await openCalliope({ install: true })).step).toBe("download");
    await vi.waitFor(async () => expect((await calliopeStatus()).error).toMatch(/isn't the file it should be/));
    expect(await calliopeStatus()).toMatchObject({ installed: false, step: "download" });
    expect(readdirSync(join(dir, "calliope"))).toContain("data");
  });
});
