// The `env` block of the user's Claude Code settings.
//
// Panel agents run with `settingSources: []`, so the CLI no longer reads
// `settings.json`. People who reach Claude through a proxy, a gateway, a CA
// bundle, Bedrock or Vertex keep those values in that file's `env` block, and
// without them the Claude lane stops working. We read that one block and hand
// it to the child ourselves. Nothing else from the file is used: no hooks, no
// permissions, no `apiKeyHelper`.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildAgentSpawnEnv } from "./panel-secrets.js";

export function userClaudeSettingsEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  try {
    const dir = base.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
    const parsed = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as { env?: unknown };
    if (!parsed.env || typeof parsed.env !== "object" || Array.isArray(parsed.env)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.env as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value;
      else if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
    }
    return out;
  } catch {
    return {}; // No settings file, or one we can't read: nothing to carry.
  }
}

/**
 * The env every Claude child of the bridge starts with: this process's env with
 * the user's settings `env` block on top (the settings file wins, as it does in
 * Claude Code), then scrubbed of tool-only secrets.
 */
export function claudeSpawnEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildAgentSpawnEnv({ ...base, ...userClaudeSettingsEnv(base) });
}
