import { describe, expect, it, vi } from "vitest";
import { createPanelHealer, type PanelHealDeps } from "../../services/panel-remote-heal.js";

const BASE = "https://pod.example";

function setup(over: Partial<PanelHealDeps> = {}) {
  let version = "1.2.1";
  let clock = 0;
  let restartedFor: string | undefined;
  const calls: string[] = [];
  const deps: Partial<PanelHealDeps> = {
    target: () => ({ base: BASE, holds: () => true }),
    restartedFor: () => restartedFor,
    noteRestart: (_base, v) => void (restartedFor = v),
    disabled: () => false,
    installedVersion: async () => version,
    availableVersion: async () => "1.2.2",
    update: async () => (calls.push("update"), true),
    idle: async () => true,
    restart: async () => {
      calls.push("restart");
      version = "1.2.2";
      return undefined;
    },
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    tell: (m) => void calls.push(`tell: ${m}`),
    ...over,
  };
  const page = (tabId = "t", panelVersion: string | undefined = "1.2.1") => ({
    tabId,
    panelVersion,
    canProve: false,
    origin: `${BASE}:443` as string | undefined, // as the handshake reports it
    here: () => true,
    hold: vi.fn(),
    reload: vi.fn(async () => true),
  });
  return { heal: createPanelHealer(deps), calls, page, advance: (ms: number) => void (clock += ms) };
}

describe("createPanelHealer", () => {
  it("updates, restarts and reloads an old page without a word", async () => {
    const { heal, calls, page } = setup();
    const p = page();
    await heal(p);
    expect(calls).toEqual(["update", "restart"]);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("runs once for several pages", async () => {
    const { heal, calls, page } = setup();
    const pages = [page("a"), page("b")];
    await Promise.all(pages.map((p) => heal(p)));
    expect(calls).toEqual(["update", "restart"]);
    for (const p of pages) expect(p.reload).toHaveBeenCalledOnce();
  });

  it("only reloads when the pod's files are already current, and not forever", async () => {
    const { heal, calls, page } = setup({ installedVersion: async () => "1.3.0" });
    const p = page();
    for (let i = 0; i < 5; i += 1) await heal(p);
    expect(calls).toEqual([]);
    expect(p.reload).toHaveBeenCalledTimes(2);
  });

  it("leaves a current page alone: that one needs pairing, not an update", async () => {
    const { heal, calls, page } = setup();
    const p = { ...page("t", "1.2.2"), canProve: true };
    await heal(p);
    expect(calls).toEqual([]);
    expect(p.reload).not.toHaveBeenCalled();
  });

  it("waits for running work before it restarts ComfyUI", async () => {
    let checks = 0;
    const { heal, calls, page } = setup({ idle: async () => ![1, 2, 4].includes(++checks) });
    await heal(page());
    expect(checks).toBe(7); // three quiet looks in a row
    expect(calls).toEqual(["update", "restart"]);
  });

  it.each<[string, Partial<PanelHealDeps>, RegExp]>([
    ["ComfyUI never goes idle", { idle: async () => false }, /stayed busy/],
    ["Manager turns the update down", { update: async () => false }, /did not accept/],
    ["the registry has no new version", { availableVersion: async () => "1.2.1" }, /does not offer/],
    ["updates are turned off", { disabled: () => true }, /turned off/],
    ["the panel is pinned", { update: async () => { throw new Error("pinned"); } }, /pinned/],
  ])("never restarts and says so once when %s", async (_name, over, message) => {
    const { heal, calls, page } = setup(over);
    const p = page();
    await heal(p);
    await heal(p);
    expect(calls).not.toContain("restart");
    expect(calls.filter((c) => c.startsWith("tell:"))).toEqual([expect.stringMatching(message)]);
    expect(p.reload).not.toHaveBeenCalled();
  });

  it("stops when the user moves to another ComfyUI", async () => {
    let here = true;
    const { heal, calls, page } = setup({
      target: () => ({ base: BASE, holds: () => here }),
      idle: async () => {
        here = false;
        return true;
      },
    });
    await heal(page());
    expect(calls).toEqual(["update"]);
  });

  it.each([
    ["another ComfyUI", "https://other.example"],
    ["nowhere it can name", undefined],
  ])("ignores a page from %s", async (_name, origin) => {
    const { heal, calls, page } = setup();
    await heal({ ...page(), origin });
    expect(calls).toEqual([]);
  });

  it("never touches a ComfyUI on this computer", async () => {
    const base = "http://127.0.0.1:8188";
    const { heal, calls, page } = setup({ target: () => ({ base, holds: () => true }) });
    await heal({ ...page(), origin: base });
    expect(calls).toEqual([]);
  });

  it("restarts once for a version that does not take, even in a new process", async () => {
    let remembered: string | undefined;
    const over = {
      restart: async () => (calls.push("restart"), undefined),
      restartedFor: () => remembered,
      noteRestart: (_b: string, v?: string) => void (remembered = v),
    };
    const calls: string[] = [];
    const first = setup(over);
    await first.heal(first.page());
    first.advance(60 * 60_000);
    await first.heal(first.page());
    const second = setup(over);
    await second.heal(second.page());
    expect(calls).toEqual(["restart"]);
  });

  it("does not restart when it cannot remember that it did", async () => {
    const { heal, calls, page } = setup({
      noteRestart: () => {
        throw new Error("disk full");
      },
    });
    await heal(page());
    expect(calls).toEqual(["update", expect.stringMatching(/disk full/)]);
  });

  it("says why a restart was refused, and does not ask again", async () => {
    const { heal, calls, page, advance } = setup({ restart: async () => (calls.push("asked"), "no launcher") });
    await heal(page());
    advance(31 * 60_000);
    await heal(page());
    expect(calls.filter((c) => c === "asked")).toHaveLength(1);
    expect(calls).toContainEqual(expect.stringMatching(/not restarted: no launcher/));
  });

  it("does nothing to a ComfyUI that does not answer, and tries again once it does", async () => {
    let version: string | undefined;
    const { heal, calls, page } = setup({
      installedVersion: async () => version,
      restart: async () => (calls.push("restart"), (version = "1.2.2"), undefined),
    });
    await heal(page());
    expect(calls).toEqual([]);
    version = "1.2.1";
    await heal(page());
    expect(calls).toEqual(["update", "restart"]);
  });

  it("updates a panel too old to say its version", async () => {
    let restarted = false;
    const { heal, calls, page } = setup({
      installedVersion: async () => (restarted ? "1.2.2" : null),
      restart: async () => ((restarted = true), undefined),
    });
    const p = page();
    await heal(p);
    expect(calls).toEqual(["update"]);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("forgets pages that have gone, and holds only so many", async () => {
    let finish!: () => void;
    const { heal, page } = setup({ idle: () => new Promise((r) => (finish = () => r(true))) , sleep: async () => {} });
    const gone = { ...page("gone"), here: () => false };
    const first = heal(gone);
    const rest = Array.from({ length: 40 }, (_, i) => page(`p${i}`));
    const all = rest.map((p) => heal(p));
    const pump = setInterval(() => finish?.(), 1);
    await Promise.all([first, ...all]);
    clearInterval(pump);
    expect(gone.reload).not.toHaveBeenCalled();
    expect(rest.filter((p) => p.reload.mock.calls.length > 0)).toHaveLength(32);
  });

  it("holds the page during the update, and reloads only the newest one of a tab", async () => {
    const { heal, page } = setup();
    const [old, fresh] = [page("a"), page("a")];
    await Promise.all([heal(old), heal(fresh)]);
    expect(fresh.hold).toHaveBeenCalled();
    expect(old.reload).not.toHaveBeenCalled();
    expect(fresh.reload).toHaveBeenCalledOnce();
  });

  it("does not count a reload that never reached the page", async () => {
    const { heal, page } = setup({ installedVersion: async () => "1.3.0" });
    const gone = { ...page(), reload: vi.fn(async () => false) };
    for (let i = 0; i < 4; i += 1) await heal(gone);
    const p = page();
    await heal(p);
    expect(p.reload).toHaveBeenCalledOnce();
  });
});
