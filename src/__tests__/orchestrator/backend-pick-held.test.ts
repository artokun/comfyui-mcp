import { describe, expect, it } from "vitest";
import { mayCallDiscoveryComplete, ollamaHasNoModels, type BackendReadiness } from "../../orchestrator/backend-readiness.js";

const list: BackendReadiness[] = [
  { backend: "openrouter", cli: false, auth: false, ready: false },
  { backend: "ollama", cli: true, auth: true, ready: true, available: true },
  { backend: "codex", cli: true, auth: true, ready: true, available: false },
  { backend: "lmstudio", cli: false, auth: null, ready: false, available: true },
];

describe("a provider picked in the desktop app is not replaced", () => {
  it.each<[string | undefined, boolean]>([
    ["openrouter", false], // no key: the panel would move to Ollama
    ["ollama", true],
    ["codex", true],
    ["lmstudio", true],
    ["unlisted", true],
    [undefined, true],
  ])("with %s picked, discovery may be called complete: %s", (picked, complete) => {
    expect(mayCallDiscoveryComplete(list, picked)).toBe(complete);
  });

  it("calls it complete once the key is in", () => {
    const withKey = list.map((b) => (b.backend === "openrouter" ? { ...b, cli: true, auth: true, ready: true } : b));
    expect(mayCallDiscoveryComplete(withKey, "openrouter")).toBe(true);
  });
});

describe("ollamaHasNoModels", () => {
  const answering = (body: unknown, status = 200): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

  it("is true only for a running Ollama with an empty list", async () => {
    const at = "http://127.0.0.1:11434";
    expect(await ollamaHasNoModels(at, answering({ models: [] }))).toBe(true);
    expect(await ollamaHasNoModels(at, answering({ models: [{ name: "a:b" }] }))).toBe(false);
    expect(await ollamaHasNoModels(at, answering({}))).toBe(false);
    expect(await ollamaHasNoModels(at, answering({ models: [] }, 500))).toBe(false);
    expect(await ollamaHasNoModels(at, (async () => { throw new Error("refused"); }) as typeof fetch)).toBe(false);
  });

  it("asks the server itself, whatever the address ends in", async () => {
    let asked = "";
    await ollamaHasNoModels("http://pc:11434/v1/", (async (u: unknown) => ((asked = String(u)), new Response("{}"))) as typeof fetch);
    expect(asked).toBe("http://pc:11434/api/tags");
  });
});
