// #2889 — CodexBackend.listModels() hid gpt-6-astra whenever the account
// catalog also contained any gpt-5.6* id. The picker must keep Astra (and
// future catalog models) and must not clamp liveCatalog.

import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "../../orchestrator/agent-backend.js";

vi.mock("../../utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type BackendModule = typeof import("../../orchestrator/codex-backend.js");
type Backend = Pick<InstanceType<BackendModule["CodexBackend"]>, "run" | "listModels" | "setModel"> & {
  liveCatalog: ModelChoice[] | null;
  resolveTurnModel(): string | null;
};

let CodexBackend: BackendModule["CodexBackend"];

beforeAll(async () => {
  vi.resetModules();
  ({ CodexBackend } = await import("../../orchestrator/codex-backend.js"));
});

type CatalogRow = {
  id?: string;
  model?: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  deprecated?: boolean;
  upgrade?: string | { id?: string; model?: string } | null;
  upgradeInfo?: { model?: string } | null;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
};

const MIXED_NO_SIGNAL: CatalogRow[] = [
  { id: "gpt-6-astra", displayName: "GPT-6 Astra", hidden: false },
  { id: "gpt-6.1-sol", hidden: false },
  { id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", hidden: false },
  { id: "gpt-5.6-terra", hidden: false },
  { id: "gpt-5.6-luna", hidden: false },
  { id: "gpt-5.5", hidden: false },
  { id: "gpt-5.4-mini", hidden: false },
  { id: "gpt-5.5-codex", hidden: false },
];

type Page = { data: CatalogRow[]; nextCursor?: string | null };
type ListRequest = (params: { cursor?: string }) => Page | Promise<Page>;

function backendWithList(data: CatalogRow[] | "throw" | ListRequest): Backend {
  const client = {
    request: vi.fn(async (method: string, params: { cursor?: string }) => {
      if (method !== "model/list") throw new Error(`unexpected request: ${method}`);
      if (data === "throw") throw new Error("model/list unavailable");
      if (typeof data === "function") return data(params);
      return { data };
    }),
  };
  const backend = new CodexBackend({ model: "gpt-6-astra" }) as unknown as Backend;
  Object.assign(backend, { client });
  return backend;
}

describe("CodexBackend.listModels picker (#2889)", () => {
  it("follows cursors and puts the account default first without losing pins or duplicating rows", async () => {
    const request = vi.fn<ListRequest>(({ cursor }) => cursor
      ? { data: [
          { id: "current" },
          { model: "gpt-6.3-astra", displayName: "Astra 6.3", isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "ultra" }] },
        ], nextCursor: null }
      : { data: [
          { id: "hidden", hidden: true, isDefault: true },
          { id: "current" },
          { id: "legacy", deprecated: true },
        ], nextCursor: "page two" });
    const backend = backendWithList(request);
    const models = await backend.listModels();
    expect(request.mock.calls).toEqual([[{}], [{ cursor: "page two" }]]);
    expect(models.map((m) => m.id)).toEqual(["gpt-6.3-astra", "current"]);
    expect(models[0]).toMatchObject({ label: "Astra 6.3", supportedEffortLevels: ["ultra"] });
    expect(backend.resolveTurnModel()).toBe("gpt-6.3-astra");
    await backend.setModel("legacy");
    expect(backend.resolveTurnModel()).toBe("legacy");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("uses the first selectable model when the account default is deprecated", async () => {
    const backend = backendWithList([{ id: "old", isDefault: true, deprecated: true }, { id: "current" }]);
    expect((await backend.listModels()).map((m) => m.id)).toEqual(["current"]);
    expect(backend.resolveTurnModel()).toBe("current");
    await backend.setModel("old");
    expect(backend.resolveTurnModel()).toBe("old");
  });

  it("requests a resume when a running CLI still lacks a model selected on the new CLI", async () => {
    const backend = backendWithList([{ id: "current" }]);
    Object.assign(backend, { threadId: "existing-thread" });
    await backend.listModels();
    expect(await backend.setModel("gpt-6.3-astra")).toBe("restart");
    expect(backend.resolveTurnModel()).toBe("current");
  });

  it.each(["repeated cursor", "failed page", "empty catalog", "empty last page", "missing page data"])(
    "retains the last complete picker and live catalog on refresh with %s",
    async (failure) => {
      let calls = 0;
      const backend = backendWithList(() => {
        if (++calls === 1) return { data: [{ id: "available" }, { id: "pin", deprecated: true }] };
        if (failure === "empty catalog") return { data: [] };
        if (calls === 2) return { data: [{ id: "partial" }], nextCursor: "next" };
        if (failure === "empty last page") return { data: [] };
        if (failure === "missing page data") return {} as Page;
        if (failure === "failed page" || calls > 3) throw new Error("failed page");
        return { data: [{ id: "partial2" }], nextCursor: "next" };
      });
      const initial = await backend.listModels();
      expect(initial.map((m) => m.id)).toEqual(["available"]);
      await backend.setModel("pin");
      expect(await backend.listModels()).toEqual(initial);
      expect(backend.liveCatalog?.map((m) => m.id)).toEqual(["available", "pin"]);
      expect(backend.resolveTurnModel()).toBe("pin");
      expect(calls).toBe(failure === "empty catalog" ? 2 : 3);
    },
  );

  it("refreshes a running agent's older catalog when the picker discovers a new model", async () => {
    const data: CatalogRow[] = [{ id: "current" }];
    const backend = backendWithList(data);
    await backend.listModels();
    data.push({ id: "new-account-model" }, { id: "internal", hidden: true });
    await backend.setModel("new-account-model");
    expect(backend.resolveTurnModel()).toBe("new-account-model");
    await backend.setModel("internal");
    expect(backend.resolveTurnModel()).toBe("new-account-model");
  });

  it("does not let a late refresh undo a newer choice from the original catalog", async () => {
    let release!: (page: Page) => void;
    const delayed = new Promise<Page>((resolve) => { release = resolve; });
    const request = vi.fn<ListRequest>()
      .mockReturnValueOnce({ data: [{ id: "initial" }, { id: "last-pick" }] })
      .mockReturnValueOnce(delayed);
    const backend = backendWithList(request);
    await backend.listModels();
    const first = backend.setModel("new-model");
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await backend.setModel("last-pick");
    release({ data: [{ id: "new-model" }] });
    await first;
    expect(backend.resolveTurnModel()).toBe("last-pick");
  });

  it("keeps every visible account model without guessing a current family", async () => {
    const backend = backendWithList(MIXED_NO_SIGNAL);
    const ids = (await backend.listModels()).map((m) => m.id);
    expect(ids).toContain("gpt-6-astra");
    expect(ids).toContain("gpt-6.1-sol");
    expect(ids).toContain("gpt-5.6-sol");
    expect(ids).toContain("gpt-5.6-terra");
    expect(ids).toContain("gpt-5.6-luna");
    expect(ids).toContain("gpt-5.5");
    expect(ids).toContain("gpt-5.4-mini");
    expect(ids).toContain("gpt-5.5-codex");
  });

  it("keeps the full account catalog on liveCatalog so an Astra pin still clamps", async () => {
    const backend = backendWithList(MIXED_NO_SIGNAL);
    await backend.listModels();
    const live = backend.liveCatalog?.map((m) => m.id) ?? [];
    expect(live).toContain("gpt-6-astra");
    expect(live).toContain("gpt-5.6-sol");
    expect(live).toContain("gpt-5.5");
  });

  it("prefers catalog deprecated/upgrade over the gpt-5.6 prefix so a future current model is not dropped", async () => {
    const backend = backendWithList([
      { id: "gpt-6-astra", hidden: false },
      { id: "gpt-5.6-sol", hidden: false },
      { id: "gpt-7-foo", hidden: false },
      { id: "gpt-5.5", hidden: false, upgrade: "gpt-5.6-sol" },
      { id: "gpt-5.4-mini", hidden: false, deprecated: true },
      { id: "gpt-5.2", hidden: false, upgradeInfo: { model: "gpt-5.6-sol" } },
    ]);
    const ids = (await backend.listModels()).map((m) => m.id);
    expect(ids).toEqual(["gpt-6-astra", "gpt-5.6-sol", "gpt-7-foo"]);
  });

  it("returns the full catalog when the account has no current-family entry (older plan)", async () => {
    const backend = backendWithList([
      { id: "gpt-5.5", hidden: false },
      { id: "gpt-5.4-mini", hidden: false },
    ]);
    const ids = (await backend.listModels()).map((m) => m.id);
    expect(ids).toEqual(["gpt-5.5", "gpt-5.4-mini"]);
  });

  it("still omits hidden rows, including a hidden Astra", async () => {
    const backend = backendWithList([
      { id: "gpt-6-astra", hidden: true },
      { id: "gpt-5.6-sol", hidden: false },
      { id: "gpt-5.5", hidden: false },
    ]);
    const ids = (await backend.listModels()).map((m) => m.id);
    expect(ids).toEqual(["gpt-5.6-sol", "gpt-5.5"]);
  });

  it("uses catalog effort choices without inventing another model's levels", async () => {
    const backend = backendWithList([{ id: "gpt-6-astra", supportedReasoningEfforts: [
      { reasoningEffort: "low" }, { reasoningEffort: "ultra" },
    ] }]);
    expect(await backend.listModels()).toEqual([expect.objectContaining({
      id: "gpt-6-astra", supportedEffortLevels: ["low", "ultra"],
    })]);
  });

  it("forwards a selected future catalog ID without a legacy prefix", async () => {
    const backend = backendWithList([{ id: "future-account-model" }]);
    let requestedModel: unknown;
    Object.assign(backend, {
      prepare: async () => {},
      client: { request: async (method: string, args: { model?: unknown }) => {
        if (method === "model/list") return { data: [{ id: "future-account-model" }] };
        if (method === "thread/start") { requestedModel = args.model; throw new Error("stop after model dispatch"); }
        throw new Error(method);
      } },
    });
    const stream = backend.run({ model: "future-account-model", cwd: "/tmp", systemAppend: "" });
    await expect(stream.next()).rejects.toThrow("stop after model dispatch");
    expect(requestedModel).toBe("future-account-model");
  });

  it("falls back to the static family when model/list is unavailable", async () => {
    const backend = backendWithList("throw");
    const ids = (await backend.listModels()).map((m) => m.id);
    expect(ids).toContain("gpt-5.6-sol");
    expect(ids).toContain("gpt-5.5");
    expect(ids).not.toContain("gpt-6-astra");
  });
});
