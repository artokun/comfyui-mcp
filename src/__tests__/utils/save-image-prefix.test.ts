import { describe, expect, it } from "vitest";
import type { WorkflowJSON } from "../../comfyui/types.js";
import { repairSplitSaveImagePrefix } from "../../utils/save-image-prefix.js";

describe("split SaveImage filename_prefix (#2912)", () => {
  it("copies only the affected records, preserves links and metadata, and is idempotent", () => {
    const original = {
      "8": { class_type: "EmptyImage", inputs: {} },
      "9": { class_type: "SaveImage", _meta: { title: "Output" }, inputs: { images: ["8", 0], filename: "_prefix>test/foo" } },
      "10": { class_type: "SaveImage", inputs: { filename: "_prefix>日本語/%date:yyyy%" } },
    };
    const before = structuredClone(original);
    const { workflow, repairedNodeIds } = repairSplitSaveImagePrefix(original);
    expect(original).toEqual(before);
    expect(repairedNodeIds).toEqual(["9", "10"]);
    expect(workflow["8"]).toBe(original["8"]);
    expect(workflow["9"]).toEqual({
      ...original["9"], inputs: { images: ["8", 0], filename_prefix: "test/foo" },
    });
    expect(workflow["10"].inputs).toEqual({ filename_prefix: "日本語/%date:yyyy%" });
    expect(repairSplitSaveImagePrefix(workflow).workflow).toBe(workflow);
  });

  it("never guesses on unrelated or ambiguous keys, custom types, UI graphs or malformed nodes", () => {
    const filename = "_prefix>test/foo";
    const input = {
      a: { class_type: "SaveImage", inputs: { filename_prefix: "ok" } },
      b: { class_type: "SaveImage", inputs: { filename, filename_prefix: "" } },
      c: { class_type: "SaveImage", inputs: { filename, filename_prefix: ["1", 0] } },
      d: { class_type: "SaveImage", inputs: { filename: "test/foo" } },
      e: { class_type: "OtherSaveImage", inputs: { filename } },
      f: { class_type: "SaveImage", inputs: { filename: ["1", 1] } },
      g: { class_type: "SaveImage", inputs: null },
      h: null,
    } as unknown as WorkflowJSON;
    expect(repairSplitSaveImagePrefix(input).workflow).toBe(input);
    const ui = { nodes: [{ class_type: "SaveImage", inputs: { filename } }] } as unknown as WorkflowJSON;
    expect(repairSplitSaveImagePrefix(ui).workflow).toBe(ui);
  });

  it.each(["", "../bad", "/absolute", "C:/file", "a\\b", "file\0name", "a/../b"])(
    "validates the recovered prefix %j",
    (suffix) => {
      const input = { "9": { class_type: "SaveImage", inputs: { filename: "_prefix>" + suffix } } };
      expect(() => repairSplitSaveImagePrefix(input)).toThrow(/filename_prefix/);
    },
  );
});
