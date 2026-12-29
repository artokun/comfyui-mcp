// Keeps the keys of the model servers (services/model-server-keys.ts) from Claude's native
// tools. It is no wall: a program that runs as the person can open the person's files, so a
// shell command that hides the path still could. It stops a search or a read that would put
// a key into the chat, and nothing else: a call that only mentions the file is left alone.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import { isKeyFile, modelServerKeysPath } from "../services/model-server-keys.js";

const fromHome = (path: string): string => path.replace(/^(~|\$HOME|\$\{HOME\})(?=$|[\\/])/, () => homedir());

function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function opensKeyFile(path: string): boolean {
  try {
    return isKeyFile(path);
  } catch {
    return false; // no file can be opened there, for example because the text is too long
  }
}

/** Whether a shell command names the file, also from its folder: `cd ~/.comfyui-mcp && cat …` */
function commandNamesKeyFile(command: string, cwd: string): boolean {
  if (command.includes(modelServerKeysPath())) return true; // its folder can have a space in it
  const words = command.split(/[\s"'`;|&<>()=]+/).filter(Boolean).map(fromHome);
  const folder = real(dirname(modelServerKeysPath()));
  const from = words.some((word) => real(resolve(cwd, word)) === folder) ? [cwd, folder] : [cwd];
  return from.some((base) => words.some((word) => opensKeyFile(resolve(base, word))));
}

/** Grep prints what it finds in every file below its folder, so it leaves this one out. */
function withoutKeyFile(input: Record<string, unknown>, path: string): Record<string, unknown> | undefined {
  const [top, folder] = [real(path), real(dirname(modelServerKeysPath()))];
  if (!(folder + sep).startsWith(top.endsWith(sep) ? top : top + sep)) return undefined;
  const glob = typeof input.glob === "string" && input.glob.trim() ? `${input.glob} ` : "";
  return { ...input, glob: `${glob}!${basename(modelServerKeysPath())}*` };
}

/** The SDK PreToolUse hook, like the one in blind-native-gate.ts. */
export async function keyFileHook(event: unknown): Promise<Record<string, unknown>> {
  const call = (event ?? {}) as { hook_event_name?: string; tool_name?: string; tool_input?: unknown; cwd?: string };
  const tool = call.tool_name;
  if (call.hook_event_name !== "PreToolUse" || !tool || tool.startsWith("mcp__")) return {}; // ours refuse it themselves
  const input = (call.tool_input ?? {}) as Record<string, unknown>;
  const cwd = call.cwd ?? process.cwd();
  const given = input.file_path ?? input.notebook_path ?? input.path;
  const path = resolve(cwd, typeof given === "string" ? fromHome(given) : ".");
  if (opensKeyFile(path) || (typeof input.command === "string" && commandNamesKeyFile(input.command, cwd))) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "This would open the file with the user's keys for their model servers. Those never go into the chat. " +
          "The user sees and changes them under API Keys.",
      },
    };
  }
  const updatedInput = tool === "Grep" ? withoutKeyFile(input, path) : undefined;
  // The session runs without permission questions, so "allow" gives nothing it didn't have.
  return updatedInput ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput } } : {};
}
