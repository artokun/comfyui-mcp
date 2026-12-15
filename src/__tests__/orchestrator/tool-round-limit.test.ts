import { describe, expect, it } from "vitest";
import {
  LOCAL_MAX_TOOL_ROUNDS,
  maxToolRoundsFor,
  maxToolRoundsNote,
  parseMaxToolRoundsEnv,
} from "../../orchestrator/tool-round-limit.js";

describe("tool-round limit", () => {
  it("leaves cloud lanes unlimited and caps local runtimes by default", () => {
    for (const lane of ["chatgpt", "grok", "openrouter", "custom", "glm", "moonshot"]) {
      expect(maxToolRoundsFor(lane, {})).toBe(Infinity);
    }
    for (const lane of ["ollama", "lmstudio", "llamacpp"]) {
      expect(maxToolRoundsFor(lane, {})).toBe(LOCAL_MAX_TOOL_ROUNDS);
    }
  });

  it("COMFYUI_MCP_MAX_TOOL_ROUNDS overrides every lane; 0 means unlimited", () => {
    expect(maxToolRoundsFor("chatgpt", { COMFYUI_MCP_MAX_TOOL_ROUNDS: "50" })).toBe(50);
    expect(maxToolRoundsFor("ollama", { COMFYUI_MCP_MAX_TOOL_ROUNDS: "0" })).toBe(Infinity);
    expect(maxToolRoundsFor("ollama", { COMFYUI_MCP_MAX_TOOL_ROUNDS: " 8 " })).toBe(8);
  });

  it("ignores invalid overrides", () => {
    for (const bad of ["", "  ", "-1", "1.5", "lots", "1e3"]) {
      expect(parseMaxToolRoundsEnv(bad)).toBeUndefined();
      expect(maxToolRoundsFor("ollama", { COMFYUI_MCP_MAX_TOOL_ROUNDS: bad })).toBe(LOCAL_MAX_TOOL_ROUNDS);
    }
    expect(parseMaxToolRoundsEnv(undefined)).toBeUndefined();
  });

  it("names the limit and the way to lift it", () => {
    const note = maxToolRoundsNote(32);
    expect(note).toContain("32-tool-round limit");
    expect(note).toContain("COMFYUI_MCP_MAX_TOOL_ROUNDS=0");
  });
});
