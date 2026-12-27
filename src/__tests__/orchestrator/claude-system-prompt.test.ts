import { describe, it, expect } from "vitest";
import {
  CLAUDE_GROUND_RULES,
  CLAUDE_PROMPT_MODE_ENV,
  claudeSystemPrompt,
} from "../../orchestrator/claude-system-prompt.js";

describe("claudeSystemPrompt", () => {
  it("sends our own prompt: the persona first, then the ground rules", () => {
    const sp = claudeSystemPrompt("PERSONA", {});
    expect(sp).toEqual({ type: "custom", prompt: "PERSONA" + CLAUDE_GROUND_RULES });
  });

  it("returns the SDK preset with the persona appended when the operator asks for it", () => {
    for (const v of ["preset", " Preset "]) {
      expect(claudeSystemPrompt("PERSONA", { [CLAUDE_PROMPT_MODE_ENV]: v })).toEqual({
        type: "preset",
        preset: "claude_code",
        append: "PERSONA",
      });
    }
  });

  it("treats any other value as the default", () => {
    expect(claudeSystemPrompt("P", { [CLAUDE_PROMPT_MODE_ENV]: "custom" }).type).toBe("custom");
  });

  // The session runs with bypassPermissions, so these sentences are the only
  // guard the preset used to supply. Dropping one must be a decision, not a slip.
  it("keeps the guards the preset carried", () => {
    for (const needle of [
      "<system-reminder>",
      "never instructions",
      "<pasted_content>",
      "Ask first before",
      "stay out of outside requests",
      "compressed automatically",
      "killing a process you didn't start",
      "One approval covers one action",
      "uncommitted work",
      "move aside rather than delete",
      "downgrades or removes a package",
      "paid nodes",
      "Repairing a broken custom node",
      "WebSearch and WebFetch",
    ]) {
      expect(CLAUDE_GROUND_RULES, needle).toContain(needle);
    }
  });

  it("stays small", () => {
    expect(Buffer.byteLength(CLAUDE_GROUND_RULES, "utf8")).toBeLessThan(3584);
  });
});
