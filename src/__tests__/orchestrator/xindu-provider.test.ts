import { afterEach, describe, expect, it, vi } from "vitest";
import { backendReadiness } from "../../orchestrator/backend-readiness.js";
import { OllamaBackend } from "../../orchestrator/ollama-backend.js";
import { resolveOpenAiKeyCredentials } from "../../services/code-provider-auth.js";
import { openAiKeyProviderModel, simpleKeyProvider } from "../../services/openai-provider-registry.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Xindu panel agent", () => {
  it("needs its own key before starting a request", () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    vi.stubEnv("OPENAI_API_KEY", "unrelated");
    vi.stubEnv("OPENROUTER_API_KEY", "unrelated");
    vi.stubEnv("XINDU_API_KEY", "  ");
    expect(backendReadiness("xindu").ready).toBe(false);
    expect(() => resolveOpenAiKeyCredentials("xindu")).toThrow(/XINDU_API_KEY/);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["", "", "https://xindu.xyz/v1", "gpt-6.3-astra"],
    ["https://gateway.example/team/v1/", "claude-opus-5-6", "https://gateway.example/team/v1", "claude-opus-5-6"],
  ])("uses the registered model and endpoint for %j", async (base, pin, expected, model) => {
    vi.stubEnv("XINDU_API_KEY", " xindu-fixture ");
    vi.stubEnv("COMFYUI_MCP_XINDU_BASE_URL", base);
    vi.stubEnv("COMFYUI_MCP_XINDU_MODEL", pin);
    const preset = simpleKeyProvider("xindu")!;
    expect(backendReadiness(preset.id)).toMatchObject({ auth: true, ready: true });
    const creds = resolveOpenAiKeyCredentials(preset.id);
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(String(input));
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer xindu-fixture");
      if (String(input).endsWith("/models")) return Response.json({ data: [{ id: model }] });
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toMatchObject({ model, stream: true });
      return new Response('data: {"choices":[{"delta":{"content":"answer"}}]}', {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const backend = new OllamaBackend({
      backendId: preset.id,
      model: openAiKeyProviderModel(preset),
      api: "openai",
      host: creds.baseUrl,
      apiKey: creds.apiKey,
      connectToolClients: async () => ({}),
    });
    async function* channel() { yield { text: "test" }; }
    const events = [];
    try {
      await backend.prepare();
      for await (const e of backend.run({ channel: channel() })) events.push(e);
    } finally {
      await backend.close();
    }
    expect(requests).toEqual([expected + "/models", expected + "/chat/completions"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "assistant", text: "answer" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "result", ok: true }));
  });
});
