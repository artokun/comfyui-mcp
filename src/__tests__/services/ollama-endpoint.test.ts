// Ollama's address and its kind of API are decided as a pair. After 1.3.2 a pick could change
// one without the other: requests went to <address>/v1/api/..., which no Ollama answers.
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { askedOllamaEndpoint, nativeAddress, savedOllamaEndpoint, type OllamaEndpoint } from "../../services/ollama-endpoint.js";

const BOX = "http://gpu-box:11434";
const OTHER = "http://other-box:11434";
const HOSTED = "https://models.example.com/api/v1";
const pin = (address = "", api = "") => {
  vi.stubEnv("COMFYUI_MCP_OLLAMA_BASE_URL", address);
  vi.stubEnv("COMFYUI_MCP_OLLAMA_API", api);
};
beforeEach(() => {
  pin();
  vi.stubEnv("OLLAMA_HOST", "");
});
afterEach(() => vi.unstubAllEnvs());

const picked = (now: OllamaEndpoint, api: "ollama" | "openai", baseUrl: string) => askedOllamaEndpoint(now, { api, baseUrl, pick: true });
const settings = (now: OllamaEndpoint, api: "ollama" | "openai", baseUrl: string) => askedOllamaEndpoint(now, { api, baseUrl, pick: false });

it("Ollama's own API is never under /v1", () => {
  expect(nativeAddress(`${BOX}/v1`)).toBe(BOX);
  expect(nativeAddress(`${BOX}/v1/`)).toBe(BOX);
  expect(nativeAddress(`${BOX}/proxy`)).toBe(`${BOX}/proxy`);
});

describe("nothing pinned", () => {
  const openai: OllamaEndpoint = { api: "openai", baseUrl: `${BOX}/v1` };

  it.each([BOX, `${BOX}/v1`])("a native model picked at %s, after an OpenAI-style setup", (address) => {
    expect(picked(openai, "ollama", address)).toEqual({ api: "ollama", baseUrl: BOX });
  });

  it("another server, this computer's, and an OpenAI-style one", () => {
    expect(picked(openai, "ollama", OTHER)).toEqual({ api: "ollama", baseUrl: OTHER });
    expect(picked(openai, "ollama", "")).toEqual({ api: "ollama", baseUrl: undefined });
    expect(picked({ api: "ollama", baseUrl: BOX }, "openai", HOSTED)).toEqual({ api: "openai", baseUrl: HOSTED });
  });

  it("the settings, which the panel repeats, change nothing the second time", () => {
    for (const [api, address] of [["ollama", `${BOX}/v1`], ["openai", HOSTED], ["openai", "https://no-v1.example.com"], ["ollama", ""]] as const) {
      const once = settings(openai, api, address) as OllamaEndpoint;
      expect(settings(once, api, address)).toEqual(once);
    }
    expect(settings(openai, "openai", "https://no-v1.example.com")).toEqual({ api: "openai", baseUrl: "https://no-v1.example.com" });
  });
});

describe("the address comes from the environment", () => {
  const now: OllamaEndpoint = { api: "openai", baseUrl: `${BOX}/v1` };
  beforeEach(() => pin(`${BOX}/v1`));

  it("a model on that server is taken, with its API", () => {
    expect(picked(now, "ollama", BOX)).toEqual({ api: "ollama", baseUrl: `${BOX}/v1` });
  });

  it.each([OTHER, ""])("a pick on another server (%s) changes neither", (address) => {
    expect(picked(now, "ollama", address)).toEqual({ pinnedBy: "COMFYUI_MCP_OLLAMA_BASE_URL" });
    expect("pinnedBy" in settings(now, "ollama", address || OTHER)).toBe(true);
  });

  it("settings without an address don't turn an OpenAI-style one native", () => {
    expect(settings(now, "ollama", "")).toEqual(now);
    expect(askedOllamaEndpoint(now, { api: "ollama", pick: false })).toEqual(now);
    expect(settings({ ...now, api: "ollama" }, "openai", "")).toEqual(now);
  });
});

describe("the API comes from the environment", () => {
  it("OpenAI-style: a native server is used under its /v1, and the settings keep that", () => {
    pin("", "openai");
    const now = picked({ api: "openai", baseUrl: HOSTED }, "ollama", BOX) as OllamaEndpoint;
    expect(now).toEqual({ api: "openai", baseUrl: `${BOX}/v1` });
    expect(settings(now, "ollama", BOX)).toEqual(now);
    expect(picked(now, "ollama", "")).toEqual({ api: "openai", baseUrl: "http://127.0.0.1:11434/v1" });
    // The settings say "ollama" until someone changes them.
    expect(settings(now, "ollama", "https://no-v1.example.com")).toEqual({ api: "openai", baseUrl: "https://no-v1.example.com" });
  });

  it("native: a server that only speaks the other one changes neither", () => {
    pin("", "ollama");
    const now: OllamaEndpoint = { api: "ollama", baseUrl: BOX };
    expect(picked(now, "openai", HOSTED)).toEqual({ pinnedBy: "COMFYUI_MCP_OLLAMA_API" });
    expect(picked(now, "openai", `${BOX}/v1`)).toEqual(now);
    expect(picked(now, "ollama", OTHER)).toEqual({ api: "ollama", baseUrl: OTHER });
  });
});

describe("at the start", () => {
  it("what 1.3.2 saved heals itself", () => {
    expect(savedOllamaEndpoint({ api: "ollama", baseUrl: `${BOX}/v1`, model: "m" })).toEqual({ api: "ollama", baseUrl: BOX, model: "m" });
  });

  it("what was saved for another server isn't used on the one from the environment", () => {
    pin(`${BOX}/v1`);
    expect(savedOllamaEndpoint({ api: "ollama", baseUrl: OTHER, model: "m", modelAt: OTHER })).toEqual({ api: "openai", baseUrl: `${BOX}/v1`, model: undefined });
    expect(savedOllamaEndpoint({ api: "ollama", baseUrl: BOX, model: "m", modelAt: BOX })).toEqual({ api: "ollama", baseUrl: `${BOX}/v1`, model: "m" });
    pin(BOX);
    expect(savedOllamaEndpoint({ api: "openai", baseUrl: HOSTED }).api).toBe("ollama");
  });

  it("an OpenAI-style setup stays as it is", () => {
    expect(savedOllamaEndpoint({ api: "openai", baseUrl: HOSTED, model: "m", modelAt: HOSTED })).toEqual({ api: "openai", baseUrl: HOSTED, model: "m" });
    pin(HOSTED, "openai");
    expect(savedOllamaEndpoint({ api: "ollama" })).toMatchObject({ api: "openai", baseUrl: HOSTED });
    pin(HOSTED);
    expect(savedOllamaEndpoint({ api: "openai" })).toMatchObject({ api: "openai", baseUrl: HOSTED });
    pin();
    expect(savedOllamaEndpoint()).toEqual({ api: "ollama", baseUrl: undefined, model: undefined });
  });
});
