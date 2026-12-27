import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OllamaBackend } from "../../orchestrator/ollama-backend.js";
import { OPENAI_KEY_PROVIDERS, openAiKeyProvider, openAiKeyProviderModel } from "../../services/openai-provider-registry.js";
import { resolveOpenAiKeyCredentials } from "../../services/code-provider-auth.js";

// Trimmed rows from https://api.trustedrouter.com/v1/models.
const row = (id: string, supports_chat: boolean) => ({
  id,
  name: id,
  context_length: 1048576,
  trustedrouter: { route_kind: "model", supports_chat },
});

let requested: string[];
let titles: Array<string | null>;

beforeEach(() => {
  requested = [];
  titles = [];
  vi.stubEnv("TRUSTEDROUTER_API_KEY", "fixture-trustedrouter-key");
  vi.stubEnv("COMFYUI_MCP_TRUSTEDROUTER_MODEL", undefined);
  vi.stubEnv("COMFYUI_MCP_TRUSTEDROUTER_BASE_URL", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function backendWithCatalog(data: Array<ReturnType<typeof row>>) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requested.push(String(input));
    titles.push(new Headers(init?.headers).get("x-title"));
    return new Response(JSON.stringify({ data }), { status: 200 });
  }));
  // Same registry → credentials → shared backend path as makeOpenAiKeyBackend.
  const reg = openAiKeyProvider("trustedrouter")!;
  const creds = resolveOpenAiKeyCredentials(reg.id);
  return new OllamaBackend({
    backendId: reg.id,
    model: openAiKeyProviderModel(reg),
    api: "openai",
    host: creds.baseUrl,
    apiKey: creds.apiKey,
    headers: reg.headers,
    connectToolClients: async () => ({}),
  });
}

describe("TrustedRouter model choices", () => {
  it("is the only registry provider that sends extra headers", () => {
    expect(OPENAI_KEY_PROVIDERS.filter((p) => p.headers).map((p) => p.id)).toEqual(["trustedrouter"]);
  });

  it("lists the live chat models and leaves out the others", async () => {
    const backend = backendWithCatalog([
      row("z-ai/glm-5.3", true),
      row("deepseek/deepseek-v4-flash", true),
      row("openai/text-embedding-3-small", false),
      row("anthropic/claude-sonnet-5.5", true),
    ]);
    const ids = (await backend.listModels()).map((m) => m.id);
    expect(requested).toEqual(["https://api.trustedrouter.com/v1/models"]);
    expect(titles).toEqual(["comfyui-mcp"]);
    expect([...ids].sort()).toEqual(["anthropic/claude-sonnet-5.5", "deepseek/deepseek-v4-flash", "z-ai/glm-5.3"]);
  });

  it("non-chat models don't push late-alphabet chat models past the list cap", async () => {
    const backend = backendWithCatalog([
      ...Array.from({ length: 1000 }, (_, i) => row(`a-vendor/embedding-${i}`, false)),
      row("z-ai/glm-5.3", true),
    ]);
    expect((await backend.listModels()).map((m) => m.id)).toContain("z-ai/glm-5.3");
  });
});
