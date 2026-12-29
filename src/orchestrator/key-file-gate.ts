// Keeps the keys of the model servers (services/model-server-keys.ts) from Claude's native
// tools. It is no wall: a program that runs as the person can open the person's files, so a
// shell command that hides the name still could. It stops a search or a read that would put
// a key into the chat.

import { dirname, resolve, sep } from "node:path";
import { isKeyFile, modelServerKeysPath } from "../services/model-server-keys.js";

function readsKeyFile(tool: string, input: Record<string, unknown>, cwd: string): boolean {
  if (tool.startsWith("mcp__")) return false; // ours refuse it themselves
  if (/model-server-keys(?!-)/i.test(JSON.stringify(input))) return true;
  const given = input.file_path ?? input.path;
  const path = resolve(cwd, typeof given === "string" ? given : ".");
  if (isKeyFile(path)) return true;
  // Grep prints what it finds in every file below its folder.
  return tool === "Grep" && (dirname(modelServerKeysPath()) + sep).startsWith(path.endsWith(sep) ? path : path + sep);
}

/** The SDK PreToolUse hook, like the one in blind-native-gate.ts. */
export async function keyFileHook(event: unknown): Promise<Record<string, unknown>> {
  const call = (event ?? {}) as { hook_event_name?: string; tool_name?: string; tool_input?: unknown; cwd?: string };
  if (call.hook_event_name !== "PreToolUse" || !call.tool_name) return {};
  if (!readsKeyFile(call.tool_name, (call.tool_input ?? {}) as Record<string, unknown>, call.cwd ?? process.cwd())) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        "This would read the file with the user's keys for their model servers. Those never go into the chat. " +
        "The user sees and changes them under API Keys. If you were searching, search a narrower folder.",
    },
  };
}
