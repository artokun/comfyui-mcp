// get_image action:"trash_outputs" / "restore_outputs" / "list_trash" — cleaning
// up bad renders through the comfyui-mcp-panel Media Manager routes.
//
// Pinned here:
//   1. trash_outputs is a DRY RUN unless `confirm: true` — the request the pack
//      receives says dry_run:true, and the reply says nothing moved;
//   2. with confirm:true the pack is asked to move, and each moved file comes
//      back with the trash_id restore_outputs takes;
//   3. a bare call (no filenames, no filter) is refused before any request;
//   4. an older panel (no Media routes) yields "update the panel to 0.15.189+",
//      not a raw 404;
//   5. nothing in this tool can reach the pack's empty-trash route.

import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; method: string; body?: unknown; headers: Record<string, string> }>,
  respond: (async () => new Response("{}", { status: 404 })) as (url: string, init?: RequestInit) => Promise<Response>,
}));

vi.mock("../../comfyui/fetch.js", async () => {
  const actual = await vi.importActual<typeof import("../../comfyui/fetch.js")>("../../comfyui/fetch.js");
  return {
    ...actual,
    comfyuiFetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      hoisted.calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        headers: { ...((init?.headers as Record<string, string>) ?? {}) },
      });
      return hoisted.respond(url, init);
    }),
  };
});

import { registerImageManagementTools } from "../../tools/image-management.js";
import * as config from "../../config.js";

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

function getImage(): ToolHandler {
  let handler: ToolHandler | undefined;
  const server = {
    tool: (n: string, _d: string, _s: unknown, ...rest: unknown[]) => {
      if (n === "get_image") handler = rest[rest.length - 1] as ToolHandler;
    },
  };
  registerImageManagementTools(server as never);
  if (!handler) throw new Error("get_image not registered");
  return handler;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A pack that implements the Media routes, moving nothing for real. */
function mediaPack() {
  hoisted.respond = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/media/trash")) {
      const body = JSON.parse(String(init?.body)) as { items: Array<{ root: string; path: string }>; dry_run: boolean };
      return json({
        ok: true,
        dry_run: body.dry_run,
        results: body.items.map((i) =>
          i.path.includes("missing")
            ? { root: i.root, path: i.path, status: "missing", code: "missing", reason: "no such file" }
            : body.dry_run
              ? { root: i.root, path: i.path, status: "would_move", size: 10 }
              : {
                  root: i.root,
                  path: i.path,
                  status: "moved",
                  size: 10,
                  stamp: "20261214-180000-abcdef",
                  trash_id: `${i.root}:20261214-180000-abcdef/${i.path}`,
                },
        ),
        assets: body.dry_run ? { status: "dry_run" } : { status: "disabled" },
      });
    }
    if (u.pathname.endsWith("/media/list")) {
      const dir = u.searchParams.get("dir");
      const items =
        dir === "trash"
          ? [{ id: "output:20261214-180000-abcdef/a.png", root: "output", path: "a.png", name: "a.png", subfolder: "", size: 10, mtime: 1, kind: "image", trashed_at: 1765735200 }]
          : [
              { id: "output:bad_001.png", root: "output", path: "bad_001.png", name: "bad_001.png", subfolder: "", size: 10, mtime: 2, kind: "image" },
              { id: "temp:bad_vid.mp4", root: "temp", path: "bad_vid.mp4", name: "bad_vid.mp4", subfolder: "", size: 99, mtime: 3, kind: "video" },
            ];
      return json({ ok: true, total: items.length, items });
    }
    if (u.pathname.endsWith("/media/restore")) {
      const body = JSON.parse(String(init?.body)) as { items: string[] };
      return json({ ok: true, results: body.items.map((id) => ({ root: "output", stamp: "s", path: id.split("/").pop(), status: "restored" })) });
    }
    return json({ error: "nope" }, 404);
  };
}

function parse(r: ToolResult): Record<string, unknown> {
  expect(r.isError, r.content[0]?.text).toBeFalsy();
  return JSON.parse(r.content[0].text!) as Record<string, unknown>;
}

describe('get_image action:"trash_outputs"', () => {
  beforeEach(() => {
    hoisted.calls.length = 0;
    mediaPack();
  });

  it("is a dry run by default — the pack is asked to validate, not move", async () => {
    const out = parse(await getImage()({ action: "trash_outputs", filenames: ["bad_001.png", "missing.png"], subfolder: "run7" }));
    expect(out.dry_run).toBe(true);
    expect(String(out.note)).toMatch(/nothing moved/i);
    expect(out.would_move).toEqual([{ root: "output", path: "run7/bad_001.png", size: 10 }]);
    expect((out.missing as unknown[]).length).toBe(1);
    expect(out.moved).toBeUndefined();
    const post = hoisted.calls.find((c) => c.method === "POST")!;
    expect(post.url).toMatch(/\/comfyui_mcp_panel\/media\/trash$/);
    expect(post.body).toEqual({
      items: [
        { root: "output", path: "run7/bad_001.png" },
        { root: "output", path: "run7/missing.png" },
      ],
      dry_run: true,
    });
    expect(post.headers["Content-Type"]).toBe("application/json");
  });

  it("moves only with confirm:true and returns restorable trash_ids", async () => {
    const out = parse(await getImage()({ action: "trash_outputs", filenames: ["bad_001.png"], confirm: true }));
    expect(out.dry_run).toBe(false);
    expect(out.moved).toEqual([
      { root: "output", path: "bad_001.png", size: 10, trash_id: "output:20261214-180000-abcdef/bad_001.png" },
    ]);
    expect(hoisted.calls.find((c) => c.method === "POST")!.body).toMatchObject({ dry_run: false });
  });

  it("a filter lists first, then trashes only the asked-for folder (not temp/ videos)", async () => {
    const out = parse(await getImage()({ action: "trash_outputs", pattern: "bad", since: "2026-12-14T00:00:00Z" }));
    const list = hoisted.calls[0];
    expect(list.method).toBe("GET");
    const q = new URL(list.url).searchParams;
    expect(q.get("dir")).toBe("output");
    expect(q.get("q")).toBe("bad");
    expect(Number(q.get("since"))).toBe(Date.parse("2026-12-14T00:00:00Z") / 1000);
    expect(hoisted.calls[1].body).toEqual({ items: [{ root: "output", path: "bad_001.png" }], dry_run: true });
    expect(out.would_move).toHaveLength(1);
  });

  it("refuses a call with neither filenames nor a filter, before any request", async () => {
    const r = await getImage()({ action: "trash_outputs", confirm: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/needs `filenames` or a filter/);
    expect(hoisted.calls).toHaveLength(0);
  });

  it.each([
    { filenames: [], subfolder: "run" },
    { filename: " ", subfolder: "run" },
    { filenames: ["one.png", ""], subfolder: "run" },
    { filenames: ["one.png", " two.png"] },
    { filename: "/run/keep.png" },
    { filename: "C:/run/keep.png" },
    { filename: "run\\keep.png" },
    { filename: "run/../keep.png" },
    { filename: "run//keep.png" },
    { filename: "run/" },
    { filename: "run/keep.png", subfolder: "other" },
    { filename: "run/keep.png", subfolder: "" },
    { filename: "bad.png", subfolder: "/run" },
    { filename: "bad*.png" },
    { filename: "bad?.png" },
    { filename: "frame[1-9].png" },
    { filenames: ["bad.png"], pattern: "other" },
    { filenames: ["one.png"], kind: "video" },
    { subfolder: "*" },
    { pattern: " " },
  ])("refuses ambiguous or unsafe selectors before a confirmed request %j", async args => {
    const r = await getImage()({ action: "trash_outputs", confirm: true, ...args });
    expect(r.isError).toBe(true);
    expect(hoisted.calls).toHaveLength(0);
  });

  it("moves only five named rejects and two named derivatives and accounts for each", async () => {
    const names = ["a.png", "b.png", "c.png", "d.png", "e.png", "a preview.jpg", "thumb.png"];
    const filenames = names.map((n, i) => i % 2 ? "group/run/" + n : n);
    const out = parse(await getImage()({
      action: "trash_outputs", filenames, type: "output", subfolder: "group/run/", confirm: true,
    }));
    expect(hoisted.calls).toHaveLength(1);
    expect(hoisted.calls[0].body).toEqual({
      dry_run: false,
      items: names.map(n => ({ root: "output", path: "group/run/" + n })),
    });
    expect(out.moved).toHaveLength(7);
    expect(out.total_bytes).toBe(70);
    expect(out.missing).toEqual([]);
    expect(out.refused).toEqual([]);
  });

  it("does not post a filter result to a changed target", async () => {
    const generation = vi.spyOn(config, "getComfyuiTargetGeneration")
      .mockReturnValueOnce(1).mockReturnValue(2);
    try {
      const r = await getImage()({ action: "trash_outputs", pattern: "bad", confirm: true });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("target changed");
      expect(hoisted.calls.map(c => c.method)).toEqual(["GET"]);
    } finally {
      generation.mockRestore();
    }
  });

  it.each(["missing", "extra", "wrong path", "wrong mode", "wrong id", "wrong root", "unknown status"])(
    "does not report a successful move or replay an ambiguous receipt (%s)", async problem => {
      const original = hoisted.respond;
      hoisted.respond = async (url, init) => {
        expect(init?.redirect).toBe("error");
        const reply = await (await original(url, init)).json();
        if (problem === "missing") reply.results.pop();
        if (problem === "extra") reply.results.push(reply.results[0]);
        if (problem === "wrong path") reply.results[0].path = "other.png";
        if (problem === "wrong mode") reply.dry_run = true;
        if (problem === "wrong id") reply.results[0].trash_id = "output:other/keep.png";
        if (problem === "wrong root") reply.results[0].root = "input";
        if (problem === "unknown status") reply.results[0].status = "deleted";
        return json(reply);
      };
      const r = await getImage()({ action: "trash_outputs", filenames: ["one.png", "two.png"], confirm: true });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/list_trash/);
      expect(hoisted.calls).toHaveLength(1);
    },
  );

  it("an older panel without the Media routes gets an update instruction", async () => {
    hoisted.respond = async (url) => {
      if (url.endsWith("/comfyui_mcp_panel/version")) return json({ version: "0.15.188" });
      return new Response("404: Not Found", { status: 404 });
    };
    const r = await getImage()({ action: "trash_outputs", filenames: ["a.png"] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/comfyui-mcp-panel 0\.15\.188/);
    expect(r.content[0].text).toMatch(/update the ComfyUI-MCP panel in ComfyUI-Manager.*0\.15\.189 or newer/);
  });

  it("no panel at all is named as such", async () => {
    hoisted.respond = async () => new Response("404: Not Found", { status: 404 });
    const r = await getImage()({ action: "list_trash" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/not installed/);
    expect(r.content[0].text).toMatch(/0\.15\.189 or newer/);
  });
});

describe('get_image action:"list_trash" / "restore_outputs"', () => {
  beforeEach(() => {
    hoisted.calls.length = 0;
    mediaPack();
  });

  it("lists trash items with their trash_id", async () => {
    const out = parse(await getImage()({ action: "list_trash" }));
    expect(out.items).toEqual([
      {
        trash_id: "output:20261214-180000-abcdef/a.png",
        root: "output",
        path: "a.png",
        kind: "image",
        size: 10,
        trashed_at: new Date(1765735200 * 1000).toISOString(),
      },
    ]);
  });

  it("restores by trash_ids and requires them", async () => {
    const out = parse(await getImage()({ action: "restore_outputs", trash_ids: ["output:20261214-180000-abcdef/a.png"] }));
    expect(out.restored).toEqual([{ root: "output", path: "a.png" }]);
    const r = await getImage()({ action: "restore_outputs" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/requires `trash_ids`/);
  });

  it("no get_image action ever reaches the empty-trash route", async () => {
    const h = getImage();
    await h({ action: "trash_outputs", filenames: ["a.png"], confirm: true });
    await h({ action: "list_trash" });
    await h({ action: "restore_outputs", trash_ids: ["output:20261214-180000-abcdef/a.png"] });
    expect(hoisted.calls.some((c) => c.url.includes("empty-trash"))).toBe(false);
  });
});
