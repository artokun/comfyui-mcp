import type { WorkflowJSON } from "../comfyui/types.js";
import { assertSafeFilenamePrefix } from "./input-paths.js";

const SPLIT_PREFIX = "_prefix>";

/**
 * Some tool clients split a SaveImage filename_prefix at the underscore
 * before the server receives the graph (#2912). Repair only that exact JSON
 * shape in direct tool inputs. Preserve other nodes, history and UI graphs.
 */
export function repairSplitSaveImagePrefix(input: WorkflowJSON): {
  workflow: WorkflowJSON;
  repairedNodeIds: string[];
} {
  let workflow = input;
  const repairedNodeIds: string[] = [];
  if (!Array.isArray(input.nodes)) {
    for (const [id, node] of Object.entries(input)) {
      if (node?.class_type !== "SaveImage") continue;
      const inputs = node.inputs;
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
      if (Object.hasOwn(inputs, "filename_prefix") || !Object.hasOwn(inputs, "filename")) continue;
      const { filename, ...rest } = inputs;
      if (typeof filename !== "string" || !filename.startsWith(SPLIT_PREFIX)) continue;
      const prefix = filename.slice(SPLIT_PREFIX.length);
      assertSafeFilenamePrefix(prefix);
      if (workflow === input) workflow = { ...input };
      workflow[id] = { ...node, inputs: { ...rest, filename_prefix: prefix } };
      repairedNodeIds.push(id);
    }
  }
  return { workflow, repairedNodeIds };
}

export function prefixRepairNotice(count: number): string {
  return `Repaired a split filename_prefix on ${count} SaveImage ${count === 1 ? "node" : "nodes"}. Send filename_prefix as a single key.`;
}
