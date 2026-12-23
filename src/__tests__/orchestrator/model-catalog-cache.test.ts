import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL_REFRESH_MS, ModelCatalogCache } from "../../orchestrator/model-catalog-cache.js";

describe("panel model discovery", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["codex", "chatgpt"])("refreshes %s in a connected tab and only publishes changes", async (provider) => {
    let tabs = ["first", "second"];
    let models = ["gpt-6.2-sol"];
    const probe = vi.fn(async () => [...models]);
    const push = vi.fn();
    const cache = new ModelCatalogCache(probe, () => tabs, push);
    const initial = cache.get(provider);
    expect(cache.get(provider)).toBe(initial); // hello + readiness share discovery
    await initial;
    await vi.advanceTimersByTimeAsync(MODEL_REFRESH_MS);
    expect(push).not.toHaveBeenCalled();

    tabs = ["second"];
    models.unshift("gpt-6.3-astra");
    await vi.advanceTimersByTimeAsync(MODEL_REFRESH_MS);
    expect(push.mock.calls).toEqual([["second"]]);
    expect(await cache.get(provider)).toEqual(models);
    expect(probe).toHaveBeenCalledTimes(3);

    tabs = [];
    await vi.advanceTimersByTimeAsync(MODEL_REFRESH_MS * 3);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    await cache.get(provider);
    expect(probe).toHaveBeenCalledTimes(4);
    cache.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("publishes a changed Claude resolution even when the picker's value stays opus", async () => {
    let resolvedModel = "claude-opus-5-5";
    const push = vi.fn();
    const cache = new ModelCatalogCache(async () => [{ value: "opus", resolvedModel }], () => ["claude-tab"], push);
    await cache.get("claude");
    resolvedModel = "claude-opus-5-6";
    await vi.advanceTimersByTimeAsync(MODEL_REFRESH_MS * 2);
    expect(push.mock.calls).toEqual([["claude-tab"]]);
    expect(await cache.get("claude")).toEqual([{ value: "opus", resolvedModel }]);
    cache.clear();
  });

  it("retries an empty first probe and preserves a good catalog across transient refresh failures", async () => {
    const probe = vi.fn<() => Promise<string[]>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(["available"])
      .mockRejectedValueOnce(new Error("temporarily offline"))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(["future-model"]);
    const push = vi.fn();
    const cache = new ModelCatalogCache(probe, () => ["tab"], push);
    expect(await cache.get("codex")).toEqual([]);
    expect(await cache.get("codex")).toEqual(["available"]);
    await vi.advanceTimersByTimeAsync(2 * MODEL_REFRESH_MS);
    expect(await cache.get("codex")).toEqual(["available"]);
    expect(push).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MODEL_REFRESH_MS);
    expect(await cache.get("codex")).toEqual(["future-model"]);
    expect(push).toHaveBeenCalledOnce();
  });

  it("serves the last good catalog while a refresh is still running", async () => {
    let finish!: (models: string[]) => void;
    const probe = vi.fn<() => Promise<string[]>>()
      .mockResolvedValueOnce(["available"])
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const push = vi.fn();
    const cache = new ModelCatalogCache(probe, () => ["tab"], push);
    await cache.get("codex");
    await vi.advanceTimersByTimeAsync(MODEL_REFRESH_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(await cache.get("codex")).toEqual(["available"]);
    finish(["available", "new"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await cache.get("codex")).toEqual(["available", "new"]);
    expect(push).toHaveBeenCalledOnce();
    cache.clear();
  });

  it("keeps a live DSH update when the initial discovery finishes late", async () => {
    let finish!: (models: string[]) => void;
    const pending = new Promise<string[]>((resolve) => { finish = resolve; });
    const cache = new ModelCatalogCache(() => pending, () => ["tab"], vi.fn());
    const old = cache.get("dsh");
    cache.replace("dsh", ["live"]);
    finish(["stale"]);
    expect(await old).toEqual(["live"]);
    expect(await cache.get("dsh")).toEqual(["live"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards a late reply from a prior login and leaves unrelated providers alone", async () => {
    let finish!: (models: string[]) => void;
    const pending = new Promise<string[]>((resolve) => { finish = resolve; });
    const probe = vi.fn<() => Promise<string[]>>().mockReturnValueOnce(pending).mockResolvedValue(["new"]);
    const cache = new ModelCatalogCache(probe, () => ["tab"], vi.fn());
    const old = cache.get("codex");
    cache.delete("codex");
    expect(await cache.get("codex")).toEqual(["new"]);
    finish(["previous-account"]);
    expect(await old).toEqual(["new"]);
    expect(await cache.get("codex")).toEqual(["new"]);
    cache.delete("codex");
    await cache.get("gemini");
    await vi.advanceTimersByTimeAsync(10 * MODEL_REFRESH_MS);
    await cache.get("gemini");
    expect(probe).toHaveBeenCalledTimes(3);
  });
});
