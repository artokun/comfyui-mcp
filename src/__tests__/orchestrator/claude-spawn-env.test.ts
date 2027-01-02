// SECURITY regression (PR #270): the Claude Agent SDK spawns a Claude Code
// subprocess. When `options.env` is omitted the subprocess INHERITS process.env
// (sdk.d.ts: "When omitted, the subprocess inherits process.env"), so the user's
// TOOL secrets (RunPod/CivitAI/HF…) would leak into the LLM subprocess. Both the
// panel Claude backend AND the one-shot ai-proposer must pass
// `env: buildAgentSpawnEnv()` (a full env MINUS tool-only secrets — the SDK
// REPLACES the env, so it must be a complete copy).

import { describe, expect, it, beforeEach, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the durable turn registry (#886) hermetic — the run() turn test drives
// a submission, which persists the registry.
process.env.COMFYUI_MCP_TURN_REGISTRY_DIR = mkdtempSync(join(tmpdir(), "claude-spawn-env-registry-"));

// A Claude settings file of our own, so these tests never read the developer's:
// its env block must reach the child, minus any tool secret placed in it.
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "claude-spawn-env-settings-"));
writeFileSync(
  join(process.env.CLAUDE_CONFIG_DIR, "settings.json"),
  JSON.stringify({ env: { HTTPS_PROXY: "http://settings-proxy:8080", HF_TOKEN: "hf-from-settings" } }),
);

const hoisted = vi.hoisted(() => ({
  optionsSeen: [] as Array<Record<string, unknown>>,
  close: vi.fn(),
}));

vi.mock("../../orchestrator/claude-executable.js", () => ({ newerNativeClaude: () => "/native/claude" }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (arg: { options?: Record<string, unknown> }) => {
    hoisted.optionsSeen.push(arg.options ?? {});
    const iter = (async function* () {
      yield { type: "result", subtype: "success", result: "{}" };
    })();
    return Object.assign(iter, {
      supportedModels: async () => [],
      supportedCommands: async () => [],
      interrupt: async () => {},
      close: hoisted.close,
      setModel: async () => {},
    });
  },
}));

beforeEach(() => {
  hoisted.optionsSeen.length = 0;
  hoisted.close.mockClear();
});

function withToolSecrets<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {
    RUNPOD_API_KEY: process.env.RUNPOD_API_KEY,
    CIVITAI_API_TOKEN: process.env.CIVITAI_API_TOKEN,
    HF_TOKEN: process.env.HF_TOKEN,
  };
  process.env.RUNPOD_API_KEY = "rp-tool-secret";
  process.env.CIVITAI_API_TOKEN = "civ-tool-secret";
  process.env.HF_TOKEN = "hf-tool-secret";
  return fn().finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function assertScrubbed(env: Record<string, string | undefined> | undefined): void {
  expect(env, "options.env must be set (omitting it inherits process.env)").toBeDefined();
  expect(env!.RUNPOD_API_KEY).toBeUndefined();
  expect(env!.CIVITAI_API_TOKEN).toBeUndefined();
  expect(env!.HF_TOKEN).toBeUndefined();
  // The user's Claude settings env block is carried over.
  expect(env!.HTTPS_PROXY).toBe("http://settings-proxy:8080");
  // Non-secret env still passes through (the subprocess needs PATH etc.).
  expect(env!.PATH ?? env!.Path).toBeDefined();
}

describe("Claude backend spawn env (tool-secret scoping)", () => {
  it("uses the same executable and scrubbed env for both disposable probes", async () => {
    const { fetchSupportedModels, fetchSupportedCommands } = await import("../../orchestrator/claude-backend.js");
    await withToolSecrets(() => fetchSupportedModels("opus"));
    await withToolSecrets(() => fetchSupportedCommands("opus"));
    expect(hoisted.close).toHaveBeenCalledTimes(2);
    expect(hoisted.optionsSeen).toHaveLength(2);
    for (const options of hoisted.optionsSeen) {
      expect(options.pathToClaudeCodeExecutable).toBe("/native/claude");
      expect(options.settingSources).toEqual([]);
      assertScrubbed(options.env as Record<string, string | undefined> | undefined);
    }
  });

  it("a run() turn passes an env WITHOUT tool-only secrets", async () => {
    const { ClaudeBackend } = await import("../../orchestrator/claude-backend.js");
    const backend = new ClaudeBackend({ mcpServers: {}, systemAppend: "PERSONA-MARK" });
    async function* channel() {
      yield { text: "hi" };
    }
    await withToolSecrets(async () => {
      try {
        for await (const _ of backend.run({ channel: channel() as never })) void _;
      } catch {
        // The mock's minimal result shape may not fully route — the query()
        // call (and thus the options.env we assert on) has already happened.
      }
    });
    const runOpts = hoisted.optionsSeen.find((o) => "systemPrompt" in o) ?? hoisted.optionsSeen[0];
    expect(runOpts.pathToClaudeCodeExecutable).toBe("/native/claude");
    // No personal Claude Code settings, instruction files or skills in a panel agent.
    expect(runOpts.settingSources).toEqual([]);
    // Our own prompt, persona first, not the SDK's coding preset.
    const sp = runOpts.systemPrompt as { type: string; prompt: string };
    expect(sp.type).toBe("custom");
    expect(sp.prompt.startsWith("PERSONA-MARK")).toBe(true);
    expect(sp.prompt).toContain("GROUND RULES");
    assertScrubbed(runOpts.env as Record<string, string | undefined> | undefined);
  });
});

describe("the keys of the model servers", () => {
  it("are in the environment of no Claude process", async () => {
    const { ClaudeBackend, fetchSupportedModels } = await import("../../orchestrator/claude-backend.js");
    const { resetModelServerKeysForTests, saveModelServerKey } = await import("../../services/model-server-keys.js");
    vi.stubEnv("COMFYUI_MCP_ENV_FILE", join(mkdtempSync(join(tmpdir(), "claude-spawn-env-keys-")), ".env"));
    try {
      expect(saveModelServerKey("http://gpu-box:11434", "made-up-server-key")).toBe(true);
      await fetchSupportedModels("opus");
      async function* channel() {
        yield { text: "hi" };
      }
      try {
        for await (const _ of new ClaudeBackend({ mcpServers: {} }).run({ channel: channel() as never })) void _;
      } catch {
        // As above: the call, and its env, came before.
      }
      expect(hoisted.optionsSeen).toHaveLength(2);
      for (const { env } of hoisted.optionsSeen) {
        expect(env).toBeDefined();
        expect(JSON.stringify(env)).not.toContain("made-up-server-key");
      }
    } finally {
      resetModelServerKeysForTests();
      vi.unstubAllEnvs();
    }
  });
});

describe("ai-proposer spawn env (tool-secret scoping)", () => {
  it("proposeModelCard passes an env WITHOUT tool-only secrets", async () => {
    const { proposeModelCard } = await import("../../orchestrator/ai-proposer.js");
    await withToolSecrets(() => proposeModelCard({ filename: "x.safetensors" }));
    expect(hoisted.optionsSeen.length).toBeGreaterThanOrEqual(1);
    assertScrubbed(hoisted.optionsSeen[0].env as Record<string, string | undefined> | undefined);
  });
});
