import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userClaudeSettingsEnv } from "../../orchestrator/claude-user-settings.js";

function dirWith(content: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "claude-settings-"));
  if (content !== null) writeFileSync(join(dir, "settings.json"), content);
  return dir;
}

describe("userClaudeSettingsEnv", () => {
  it("carries the env block and nothing else", () => {
    const dir = dirWith(
      JSON.stringify({
        env: { HTTPS_PROXY: "http://proxy:8080", CLAUDE_CODE_USE_BEDROCK: 1, FLAG: true, SKIP: { a: 1 } },
        hooks: { PreToolUse: [] },
        apiKeyHelper: "/bin/helper",
      }),
    );
    expect(userClaudeSettingsEnv({ CLAUDE_CONFIG_DIR: dir })).toEqual({
      HTTPS_PROXY: "http://proxy:8080",
      CLAUDE_CODE_USE_BEDROCK: "1",
      FLAG: "true",
    });
  });

  it("returns nothing for a missing, broken or env-less file", () => {
    expect(userClaudeSettingsEnv({ CLAUDE_CONFIG_DIR: dirWith(null) })).toEqual({});
    expect(userClaudeSettingsEnv({ CLAUDE_CONFIG_DIR: dirWith("{not json") })).toEqual({});
    expect(userClaudeSettingsEnv({ CLAUDE_CONFIG_DIR: dirWith(JSON.stringify({ env: ["x"] })) })).toEqual({});
  });
});
