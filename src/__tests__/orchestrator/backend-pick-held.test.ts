import { describe, expect, it } from "vitest";
import { mayCallDiscoveryComplete, type BackendReadiness } from "../../orchestrator/backend-readiness.js";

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

  it("keeps a picked Ollama that has no model yet", () => {
    const empty = list.map((b) => (b.backend === "ollama" ? { ...b, available: false, needs: "model" as const } : b));
    expect(mayCallDiscoveryComplete(empty, "ollama")).toBe(false);
  });

  it("calls it complete once the key is in", () => {
    const withKey = list.map((b) => (b.backend === "openrouter" ? { ...b, cli: true, auth: true, ready: true } : b));
    expect(mayCallDiscoveryComplete(withKey, "openrouter")).toBe(true);
  });
});
