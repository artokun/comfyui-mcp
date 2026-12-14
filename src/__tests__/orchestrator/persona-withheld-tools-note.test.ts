// #2875 — PANEL_SYSTEM_APPEND names headless tools that a tool-surface preset
// withholds. The note listing them is generated from the filter itself.
import { afterEach, describe, expect, it } from "vitest";

import {
  PANEL_SYSTEM_APPEND,
  resolvePanelPersona,
  withheldToolMentions,
  withheldToolsNote,
} from "../../orchestrator/index.js";
import {
  EXECUTION_TOOLS,
  MUTATING_TOOLS,
  READONLY_TOOLS,
  resolveToolSurfacePolicy,
  toolAllowed,
} from "../../tools/tool-surface-filter.js";

const policyFor = (env: NodeJS.ProcessEnv) => resolveToolSurfacePolicy(env);
const ENV_KEYS = ["COMFYUI_MCP_TOOL_PRESET", "COMFYUI_MCP_TOOL_ALLOW", "COMFYUI_MCP_TOOL_DENY"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("withheldToolMentions", () => {
  it("is empty with no policy configured", () => {
    expect(withheldToolMentions(PANEL_SYSTEM_APPEND, policyFor({}))).toEqual([]);
  });

  it("names list_packs and the other safe-withheld tools the persona mentions", () => {
    const withheld = withheldToolMentions(PANEL_SYSTEM_APPEND, policyFor({ COMFYUI_MCP_TOOL_PRESET: "safe" }));
    expect(withheld).toEqual(
      expect.arrayContaining(["list_packs", "download_model", "upload_image", "queue", "apply_manifest"]),
    );
    // safe allows rendering, so execution tools stay off the note.
    expect(withheld).not.toContain("generate_image");
    expect(withheld).not.toContain("get_image");
  });

  it("adds the execution tools under readonly", () => {
    const withheld = withheldToolMentions(PANEL_SYSTEM_APPEND, policyFor({ COMFYUI_MCP_TOOL_PRESET: "readonly" }));
    expect(withheld).toEqual(expect.arrayContaining(["list_packs", "generate_image", "enqueue_workflow", "get_image"]));
  });

  it("drops a tool the operator opted back in by exact name", () => {
    const withheld = withheldToolMentions(
      PANEL_SYSTEM_APPEND,
      policyFor({ COMFYUI_MCP_TOOL_PRESET: "safe", COMFYUI_MCP_TOOL_ALLOW: "list_packs,get_history,panel_*" }),
    );
    expect(withheld).not.toContain("list_packs");
  });

  it("does not count a single-word tool name used as plain English", () => {
    const p = policyFor({ COMFYUI_MCP_TOOL_PRESET: "safe" });
    expect(withheldToolMentions("Renders wait in the queue until a batch is done.", p)).toEqual([]);
    expect(withheldToolMentions('Poll queue (action:"list").', p)).toEqual(["queue"]);
  });

  it("every name it reports is one the filter really withholds and the persona really names", () => {
    // The gate the issue asked for: scan the persona against each preset.
    for (const preset of ["safe", "readonly"]) {
      const p = policyFor({ COMFYUI_MCP_TOOL_PRESET: preset });
      const reported = withheldToolMentions(PANEL_SYSTEM_APPEND, p);
      for (const tool of reported) {
        expect(toolAllowed(tool, p)).toBe(false);
        expect(PANEL_SYSTEM_APPEND).toContain(tool);
      }
      // And no snake_case tool the persona names and the preset withholds is missed.
      const ledger = [...MUTATING_TOOLS, ...EXECUTION_TOOLS, ...READONLY_TOOLS];
      const missed = ledger.filter(
        (t) =>
          t.includes("_") &&
          !toolAllowed(t, p) &&
          new RegExp(`(?<![A-Za-z0-9_])${t}(?![A-Za-z0-9_])`).test(PANEL_SYSTEM_APPEND) &&
          !reported.includes(t),
      );
      expect(missed).toEqual([]);
    }
  });
});

describe("withheldToolsNote", () => {
  it("is empty when nothing named is withheld", () => {
    expect(withheldToolsNote(PANEL_SYSTEM_APPEND, policyFor({}))).toBe("");
  });

  it("lists only the named-and-withheld tools and names the preset", () => {
    const note = withheldToolsNote(PANEL_SYSTEM_APPEND, policyFor({ COMFYUI_MCP_TOOL_PRESET: "safe" }));
    expect(note).toContain("COMFYUI_MCP_TOOL_PRESET=safe");
    expect(note).toContain("list_packs");
    expect(note).toContain("deferred tool catalog");
    expect(note).not.toContain("get_history");
  });

  it("is applied to the persona every lane receives", () => {
    process.env.COMFYUI_MCP_TOOL_PRESET = "safe";
    const persona = resolvePanelPersona();
    expect(persona).toContain("=== TOOLS NOT AVAILABLE IN THIS DEPLOYMENT ===");
    delete process.env.COMFYUI_MCP_TOOL_PRESET;
    expect(resolvePanelPersona()).not.toContain("TOOLS NOT AVAILABLE");
  });
});
