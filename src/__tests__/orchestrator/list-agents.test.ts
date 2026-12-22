import { describe, expect, it } from "vitest";
import { describeAgent } from "../../orchestrator/list-agents.js";

const entry = (backend: string, cli: boolean, auth: boolean | null, ready: boolean, available = ready) =>
  describeAgent({ backend, cli, auth, ready, available });

describe("describeAgent", () => {
  it("does not call Claude ready when no login was found", () => {
    expect(entry("claude", true, true, true, false)).toEqual({ id: "claude", label: "Claude", ready: false, needs: "login" });
    expect(entry("claude", true, true, true, true).ready).toBe(true);
  });

  it("says what each other provider still needs", () => {
    expect(entry("codex", false, false, false).needs).toBe("install");
    expect(entry("codex", true, false, false).needs).toBe("login");
    expect(entry("openrouter", false, false, false).needs).toBe("key");
    expect(entry("glm", true, false, false).needs).toBe("key");
    expect(entry("custom", false, null, false).needs).toBe("address");
  });

  it("separates an installed local server from a running one", () => {
    expect(entry("ollama", true, true, true, false).needs).toBe("start");
    expect(entry("ollama", false, null, false).needs).toBe("install");
    expect(entry("ollama", true, true, true, true)).toMatchObject({ ready: true, needs: null });
  });
});
