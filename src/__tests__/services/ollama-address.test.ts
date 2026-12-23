import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chosenOllamaBaseUrl, normalizeOllamaAddress, ollamaAddress } from "../../services/ollama-address.js";

beforeEach(() => {
  vi.stubEnv("OLLAMA_HOST", "");
  vi.stubEnv("COMFYUI_MCP_OLLAMA_BASE_URL", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("normalizeOllamaAddress", () => {
  it.each([
    ["192.168.1.5", "http://192.168.1.5:11434"],
    ["192.168.1.5:11500", "http://192.168.1.5:11500"],
    ["gpu-box:80", "http://gpu-box"],
    [":11500", "http://127.0.0.1:11500"],
    ["0.0.0.0", "http://127.0.0.1:11434"],
    ["http://0.0.0.0:11500/", "http://127.0.0.1:11500"],
    ["::", "http://[::1]:11434"],
    ["[::]:11500", "http://[::1]:11500"],
    ["::1", "http://[::1]:11434"],
    // Ollama itself reads a scheme without a port as the scheme's own port.
    ["http://192.168.1.5", "http://192.168.1.5"],
    ["ollama.com", "https://ollama.com"],
    ['"http://pc:11434"', "http://pc:11434"],
    ["https://openrouter.ai/api/v1/", "https://openrouter.ai/api/v1"],
    ["pc:11434/v1", "http://pc:11434/v1"],
    ["http://not a host", "http://not a host"],
  ])("reads %s as %s", (given, address) => {
    expect(normalizeOllamaAddress(given)).toBe(address);
  });
});

describe("ollamaAddress", () => {
  it("takes the explicit address, then our setting, then OLLAMA_HOST, then the default", () => {
    expect(ollamaAddress()).toBe("http://127.0.0.1:11434");
    vi.stubEnv("OLLAMA_HOST", "third:1");
    expect(ollamaAddress()).toBe("http://third:1");
    vi.stubEnv("COMFYUI_MCP_OLLAMA_BASE_URL", "http://second:1");
    expect(ollamaAddress(" ")).toBe("http://second:1");
    expect(ollamaAddress("http://first:1")).toBe("http://first:1");
  });

  it("keeps COMFYUI_MCP_OLLAMA_BASE_URL ahead of the address saved in the panel", () => {
    expect(chosenOllamaBaseUrl("http://saved:1")).toBe("http://saved:1");
    expect(chosenOllamaBaseUrl("")).toBeUndefined();
    vi.stubEnv("COMFYUI_MCP_OLLAMA_BASE_URL", "http://pinned:1");
    expect(chosenOllamaBaseUrl("http://saved:1")).toBe("http://pinned:1");
  });
});
