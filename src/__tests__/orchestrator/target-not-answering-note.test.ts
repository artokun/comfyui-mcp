import { describe, expect, it } from "vitest";
import { targetNotAnsweringNote } from "../../orchestrator/index.js";

describe("targetNotAnsweringNote", () => {
  it.each(["http://127.0.0.1:8188", "http://localhost:8000"])("only waits for a ComfyUI on this computer: %s", (url) => {
    expect(targetNotAnsweringNote(url)).toBe(`[panel-orchestrator] waiting for ComfyUI to start at ${url}`);
  });

  it.each(["https://abc-8188.proxy.runpod.net", "http://192.0.2.7:8188", "not a url"])("names the stale pod address for %s", (url) => {
    expect(targetNotAnsweringNote(url)).toMatch(/is NOT responding\. If it is a pod/);
  });
});
