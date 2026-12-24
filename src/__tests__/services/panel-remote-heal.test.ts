import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Locale } from "../../i18n/index.js";
import { pairingFilePath, PROOF_PANEL_VERSION } from "../../services/bridge-pairing.js";
import { PackNotResolvedError } from "../../services/node-management.js";
import { updateInManager } from "../../services/panel-version-step.js";
import { createPanelHealer, readUpdateResult, type PanelHealDeps, type Refusal, type UpdateAnswer } from "../../services/panel-remote-heal.js";

const BASE = "https://pod.example";
const OK: UpdateAnswer = { ok: true, said: "success" };
const LOADING: UpdateAnswer = { ok: false, why: "loading" };

function setup(over: Partial<PanelHealDeps> = {}) {
  let version = "1.2.1";
  let clock = 0;
  const noted = new Map<string, number>();
  const calls: string[] = [];
  const deps: Partial<PanelHealDeps> = {
    target: () => ({ base: BASE, holds: () => true }),
    restartsFor: (_base, v) => noted.get(v) ?? 0,
    noteRestarts: (_base, v, count) => void noted.set(v, count),
    disabled: () => false,
    installedVersion: async () => version,
    availableVersion: async () => "1.2.2",
    update: async () => (calls.push("update"), OK),
    forked: async () => false,
    idle: async () => true,
    restart: async () => {
      calls.push("restart");
      version = "1.2.2";
      return undefined;
    },
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    tell: (m) => void calls.push(`tell: ${m}`),
    gitCopyUpdated: (base) => void calls.push(`git copy: ${base}`),
    ...over,
  };
  // `undefined` in `over` asks for the real one.
  for (const key of Object.keys(over) as Array<keyof PanelHealDeps>) if (over[key] === undefined) delete deps[key];
  const page = (tabId = "t", panelVersion: string | undefined = "1.2.1") => ({
    tabId,
    panelVersion,
    canProve: false,
    origin: `${BASE}:443` as string | undefined, // as the handshake reports it
    here: () => true,
    hold: vi.fn(),
    reload: vi.fn(async () => true),
    say: vi.fn((_line: string) => true),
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
    expect(p.say).not.toHaveBeenCalled();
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
    expect(calls).toEqual([expect.stringMatching(/still an old one after 2 reloads/)]);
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

  it("only ever asks for the version it read, and keeps asking while Manager is still loading", async () => {
    const asked: Array<string | undefined> = [];
    const { heal, calls, page } = setup({
      update: async (_target, version) => (asked.push(version) === 4 ? OK : LOADING),
    });
    const p = page();
    await heal(p);
    expect(asked).toEqual(["1.2.2", "1.2.2", "1.2.2", "1.2.2"]);
    expect(calls).toEqual(["restart"]);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it.each<[string, Partial<PanelHealDeps>, RegExp]>([
    ["ComfyUI never goes idle", { idle: async () => false }, /stayed busy/],
    ["Manager turns the update down", { update: async () => LOADING }, /did not accept/],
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

  it("tries again after a restart that brought no new version, three times at most, even in a new process", async () => {
    let remembered = 0;
    const over = {
      restart: async () => (calls.push("restart"), undefined),
      restartsFor: () => remembered,
      noteRestarts: (_b: string, _v: string, count: number) => void (remembered = count),
    };
    const calls: string[] = [];
    const first = setup(over);
    await first.heal(first.page());
    await first.heal(first.page());
    expect(calls).toEqual(["restart"]);
    first.advance(31 * 60_000);
    await first.heal(first.page());
    expect(calls).toEqual(["restart", "restart"]);
    const second = setup(over);
    for (let i = 0; i < 3; i += 1) {
      await second.heal(second.page());
      second.advance(31 * 60_000);
    }
    expect(calls).toEqual(["restart", "restart", "restart"]);
    expect(second.calls.at(-1)).toMatch(/earlier updates and restarts did not change/);
  });

  it("restarts only once when Manager doesn't say that the update went through", async () => {
    const { heal, calls, page, advance } = setup({
      update: async () => (calls.push("update"), { ok: true }),
      restart: async () => (calls.push("restart"), undefined),
    });
    for (let i = 0; i < 4; i += 1) {
      await heal(page());
      advance(31 * 60_000);
    }
    expect(calls.filter((c) => !c.startsWith("tell"))).toEqual(["update", "restart", "update"]);
  });

  it("finishes the update on the next try when the download broke off once", async () => {
    let restarts = 0;
    const { heal, page, advance } = setup({
      installedVersion: async () => (restarts === 2 ? "1.2.2" : "1.2.1"),
      restart: async () => ((restarts += 1), undefined),
    });
    const p = page();
    await heal(p);
    expect(p.reload).not.toHaveBeenCalled();
    advance(31 * 60_000);
    await heal(p);
    expect(restarts).toBe(2);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("reads the note of an older version as one restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-heal-"));
    vi.stubEnv("COMFYUI_MCP_BRIDGE_PAIRING_FILE", join(dir, "bridge-pairing.json"));
    try {
      const file = join(dirname(pairingFilePath()), "panel-heal.json");
      expect(file.startsWith(dir)).toBe(true);
      writeFileSync(file, JSON.stringify({ [BASE]: "1.2.2", "https://other.example": "1.2.2" }));
      const restart = vi.fn(async () => undefined);
      const { heal, page, advance } = setup({ restart, restartsFor: undefined, noteRestarts: undefined });
      for (let i = 0; i < 4; i += 1) {
        await heal(page());
        advance(31 * 60_000);
      }
      expect(restart).toHaveBeenCalledTimes(2);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        [BASE]: { version: "1.2.2", count: 3 },
        "https://other.example": "1.2.2",
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not restart when it cannot remember that it did", async () => {
    const { heal, calls, page } = setup({
      noteRestarts: () => {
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
    const gone = { ...page(), here: () => false, reload: vi.fn(async () => false) };
    for (let i = 0; i < 4; i += 1) await heal(gone);
    expect(gone.say).not.toHaveBeenCalled();
    const p = page();
    await heal(p);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("says once to save and reload when the page refuses, and still reloads it later", async () => {
    const { heal, page } = setup({ installedVersion: async () => "1.3.0" });
    const unsaved = { ...page(), locale: "fr" as const, reload: vi.fn(async () => false) };
    await heal(unsaved);
    await heal(unsaved);
    expect(unsaved.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Rechargez cette page ; si vous avez modifié votre workflow, enregistrez-le/));
    unsaved.reload.mockResolvedValue(true);
    await heal(unsaved);
    expect(unsaved.reload).toHaveBeenCalledTimes(3);
    expect(unsaved.say).toHaveBeenCalledOnce();
  });

  it("holds the restart back for a job queued while it was being prepared", async () => {
    let looks = 0;
    let sent = 0;
    let remembered = 0;
    const heard: number[] = [];
    const { heal, page } = setup({
      idle: async () => ++looks !== 4, // the look right before the first reboot
      restartsFor: () => remembered,
      noteRestarts: (_b, _v, count) => void (remembered = count),
      installedVersion: async () => (sent ? "1.2.2" : "1.2.1"),
      restart: async (_target, ready) => {
        if (!(await ready())) return "a job came";
        heard.push(remembered);
        sent += 1;
        return undefined;
      },
    });
    const p = page();
    await heal(p);
    expect(sent).toBe(1);
    expect(looks).toBe(8); // three quiet looks and a last one, twice
    expect(heard).toEqual([1]);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("does not remember a restart it never sent", async () => {
    let remembered = 0;
    const { heal, calls, page } = setup({
      restartsFor: () => remembered,
      noteRestarts: (_b, _v, count) => void (remembered = count),
      idle: (() => { let n = 0; return async () => ++n % 4 !== 0; })(),
      restart: async (_target, ready) => ((await ready()) ? (calls.push("restart"), undefined) : "a job came"),
    });
    await heal(page());
    expect(calls).toEqual(["update", expect.stringMatching(/stayed busy/)]);
    expect(remembered).toBe(0);
  });

  it("keeps asking a Manager that needs ten minutes to load", async () => {
    let at = 0;
    const { heal, calls, page } = setup({
      now: () => at,
      sleep: async (ms) => void (at += ms),
      update: async () => (at >= 10 * 60_000 ? OK : LOADING),
    });
    await heal(page());
    expect(calls).toEqual(["restart"]);
  });

  it("does not update or restart a ComfyUI at a plain http address", async () => {
    const base = "http://192.0.2.7:8188";
    const { heal, calls, page } = setup({ target: () => ({ base, holds: () => true }) });
    const p = { ...page(), origin: base };
    await heal(p);
    await heal(p);
    expect(calls).toEqual([expect.stringMatching(/not restarted without asking/)]);
    expect(p.reload).not.toHaveBeenCalled();
  });

  it("tells the page when Manager took the update but the files never changed", async () => {
    const { heal, calls, page, advance } = setup({ restart: async () => (calls.push("restart"), undefined) });
    const p = page();
    await heal(p);
    expect(calls).toEqual(["update", "restart", expect.stringMatching(/still the old version/)]);
    expect(p.reload).not.toHaveBeenCalled();
    expect(p.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/could not be updated automatically\. In ComfyUI-Manager, search for "comfyui-agent-panel".*choose 1\.2\.2 or newer/));
    // The same tab hears it once, a new one hears it too, and neither hears the reason.
    await heal(p);
    advance(31 * 60_000);
    await heal(p);
    expect(p.say).toHaveBeenCalledOnce();
    const later = page("later");
    await heal(later);
    expect(later.say).toHaveBeenCalledOnce();
    expect(later.say.mock.calls[0]?.[0]).not.toMatch(/pod\.example|old version after/);
    expect(calls.filter((c) => c === "restart")).toHaveLength(2); // the second half an hour later
  });

  it("tells the page when the version is new but the page stays old: half unpacked, or cached", async () => {
    const { heal, calls, page } = setup();
    const p = page();
    for (let i = 0; i < 5; i += 1) await heal(p);
    expect(p.reload).toHaveBeenCalledTimes(2);
    expect(p.say).toHaveBeenCalledOnce();
    expect(calls).toEqual(["update", "restart", expect.stringMatching(/still an old one after 2 reloads/)]);
  });

  it("speaks the panel's language, and tries again when the line did not arrive", async () => {
    const { heal, page } = setup({ update: async () => LOADING });
    const gone = { ...page(), say: vi.fn((_line: string) => false) };
    await heal(gone);
    const p = { ...page(), locale: "fr" as const };
    await heal(p);
    expect(p.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Ce panneau est trop ancien/));
  });

  it("says nothing to the page when ComfyUI did not answer or another one was chosen", async () => {
    const silent = setup({ installedVersion: async () => undefined });
    const a = silent.page();
    await silent.heal(a);
    let here = true;
    const moved = setup({ target: () => ({ base: BASE, holds: () => here }), idle: async () => !(here = false) });
    const b = moved.page();
    await moved.heal(b);
    expect(a.say).not.toHaveBeenCalled();
    expect(b.say).not.toHaveBeenCalled();
  });

  it("waits for a git checkout to show up in Manager's list", async () => {
    let at = 0;
    const { heal, calls, page } = setup({
      now: () => at,
      sleep: async (ms) => void (at += ms),
      update: async () => {
        if (at < 145_000) throw new PackNotResolvedError("not in the installed-pack list", true);
        return OK;
      },
    });
    const p = page();
    await heal(p);
    expect(calls).toEqual(["restart"]);
    expect(p.reload).toHaveBeenCalledOnce();
    // Several tries, one line, and none of the reason in it.
    expect(p.say).toHaveBeenCalledExactlyOnceWith("Updating the Agent panel. Waiting for ComfyUI Manager, this can take about 3 minutes.");
  });

  it.each([
    ["at once when Manager knows its packs and the panel is not one", false, 1, /not in the list\. Move the panel's folder out of custom_nodes/, /didn't install this copy.*Move the panel's folder out of custom_nodes/],
    ["after 15 minutes when Manager never gets that far", true, 46, /did not accept the update: not in the list\./, /could not be updated automatically/],
  ])("gives up %s, and says why", async (_name, notYet, asked, message, line) => {
    const update = vi.fn(async () => {
      throw new PackNotResolvedError("not in the list", notYet);
    });
    const { heal, calls, page } = setup({ update });
    const p = page();
    await heal(p);
    expect(update).toHaveBeenCalledTimes(asked);
    expect(calls).toEqual([expect.stringMatching(message)]);
    expect(p.say.mock.calls.map(([line]) => line)).toEqual([
      ...(notYet ? [expect.stringMatching(/^Updating the Agent panel/)] : []),
      expect.stringMatching(line),
    ]);
  });

  it("says a modified copy was left alone, and never to install the panel beside it", async () => {
    const { heal, calls, page } = setup({
      update: async () => {
        throw new PackNotResolvedError("not in the list", false);
      },
      forked: async () => true,
    });
    const p = page();
    await heal(p);
    expect(calls).toEqual([expect.stringMatching(/modified copy, so it was left alone.*Move the panel's folder out of custom_nodes.*search for "comfyui-agent-panel"/)]);
    expect(p.say).toHaveBeenCalledOnce();
    const line = p.say.mock.calls[0]![0];
    expect(line).toMatch(/It is a modified copy, so it was left alone\. Bring your copy up to panel version 1\.2\.2/);
    expect(line).not.toMatch(/reinstall/);
    expect(line.indexOf("Move the panel's folder")).toBeLessThan(line.indexOf('search for "comfyui-agent-panel"'));
  });

  it("tells a page that opens during the wait too, in its own language", async () => {
    let at = 0;
    const late = { opened: false, page: undefined as ReturnType<ReturnType<typeof setup>["page"]> | undefined };
    const { heal, page } = setup({
      now: () => at,
      sleep: async (ms) => {
        at += ms;
        if (late.opened || at < 60_000) return;
        late.opened = true;
        void heal({ ...late.page!, locale: "fr" as const });
      },
      update: async () => (at >= 145_000 ? OK : LOADING),
    });
    late.page = page("late");
    await heal(page());
    expect(late.page.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Mise à jour du panneau Agent/));
  });

  it("never says it is updating a modified copy", async () => {
    const { heal, page } = setup({ update: async () => LOADING, forked: async () => true });
    const p = page();
    await heal(p);
    expect(p.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/It is a modified copy/));
  });

  it.each<[Refusal, RegExp]>([
    ["checkout", /its own changes\. If you use git, leave the folder where it is.*run `git stash` first\. If you don't use git: Read these steps to the end.*Move the panel's folder out of custom_nodes to another place/],
    ["manual", /didn't install this copy or the copy is damaged/],
  ])("says what to do at once, without waiting, for a %s refusal", async (why, line) => {
    const update = vi.fn(async (): Promise<UpdateAnswer> => ({ ok: false, why, said: "no" }));
    const { heal, calls, page } = setup({ update });
    const p = page();
    await heal(p);
    expect(update).toHaveBeenCalledOnce();
    expect(p.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(line));
    expect(calls).toEqual([expect.stringMatching(/did not accept the update: no/)]);
  });

  it.each<[Refusal, RegExp]>([
    ["blocked", /security level of ComfyUI Manager/],
    ["outdated", /needs to update ComfyUI first/],
    ["other", /could not be updated automatically/],
  ])("takes a %s refusal as final: no other order, no restart, one message", async (why, line) => {
    const update = vi.fn(async (_target: unknown, _version?: string): Promise<UpdateAnswer> => ({ ok: false, why }));
    const { heal, calls, page } = setup({ update });
    const p = page();
    await heal(p);
    await heal(p);
    expect(update.mock.calls.map(([, version]) => version)).toEqual(["1.2.2"]);
    expect(calls).toEqual([expect.stringMatching(/^tell: /)]);
    expect(p.reload).not.toHaveBeenCalled();
    expect(p.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(line));
  });

  // Manager's plain Install can offer an old version, so every text names the version step.
  it.each(["checkout", "manual", "blocked", "outdated", "download", "other", "forked"] as const)(
    "says how to choose the version, in every language and in the log, for %s",
    async (why) => {
      const moves = why === "checkout" || why === "manual" || why === "forked";
      for (const locale of readdirSync(new URL("../../../locales", import.meta.url)) as Locale[]) {
        const { heal, calls, page } = setup({
          update: async () => ({ ok: false, why: why === "forked" ? "other" : why, said: "no" }),
          forked: async () => why === "forked",
        });
        const p = { ...page(), locale };
        await heal(p);
        const line = p.say.mock.calls.at(-1)![0];
        const steps = JSON.parse(readFileSync(new URL(`../../../locales/${locale}/main.json`, import.meta.url), "utf8")).say.panel_heal;
        const install = steps.install.replace("{pack}", "comfyui-agent-panel").replace("{version}", PROOF_PANEL_VERSION);
        // Manager would refuse these steps, too.
        const refused = why === "blocked" || why === "outdated";
        if (refused) expect(line).not.toContain(install);
        else expect(line).toContain(moves ? steps.move.replace("{install}", install) : install);
        if (why === "checkout") expect(line.indexOf("git stash")).toBeLessThan(line.indexOf(install));
        expect(line).not.toMatch(/[{}]|&quot;/);
        if (refused) expect(calls.at(-1)).not.toMatch(/Click the version number/);
        else expect(calls.at(-1)).toMatch(/Click the version number on its card, choose 1\.2\.2 or newer \(go by the number\), scroll down in that list and press the Install button there/);
        expect(/Move the panel's folder out.*Moving the folder back restores/.test(calls.at(-1)!)).toBe(moves);
      }
    },
  );

  it("names the newest version the registry has offered", async () => {
    const { heal, page } = setup({ availableVersion: async () => "1.4.0", update: async () => ({ ok: false, why: "download", said: "no" }) });
    const p = page();
    await heal(p);
    expect(p.say.mock.calls.at(-1)![0]).toContain("choose 1.4.0 or newer");
    expect(updateInManager("0.9.1")).toContain("choose 0.9.1 or newer");
  });

  it("doesn't ask again an hour after a refusal, but notices a panel updated by hand", async () => {
    let installed = "1.2.1";
    const update = vi.fn(async (): Promise<UpdateAnswer> => ({ ok: false, why: "blocked" }));
    const { heal, page, advance } = setup({ update, installedVersion: async () => installed });
    const p = page();
    await heal(p);
    advance(60 * 60_000);
    await heal(p);
    expect(update).toHaveBeenCalledOnce();
    expect(p.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/security level of ComfyUI Manager/));
    installed = "1.2.2";
    advance(60 * 60_000);
    await heal(p);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("stops at a refusal that comes after a wait", async () => {
    const update = vi.fn(async (_target: unknown, _version?: string): Promise<UpdateAnswer> =>
      update.mock.calls.length < 3 ? LOADING : { ok: false, why: "blocked" });
    const { heal, calls, page } = setup({ update });
    await heal(page());
    expect(update.mock.calls.map(([, version]) => version)).toEqual(["1.2.2", "1.2.2", "1.2.2"]);
    expect(calls).toEqual([expect.stringMatching(/did not accept the update/)]);
  });

  it("stops after five minutes when Manager never gives a reason for a git checkout", async () => {
    let at = 0;
    const { heal, page } = setup({
      update: async () => ({ ok: false, why: "unclear" }),
      now: () => at,
      sleep: async (ms) => void (at += ms),
    });
    const p = page();
    await heal(p);
    expect(at).toBe(5 * 60_000);
    expect(p.say.mock.calls.map(([line]) => line)).toEqual([
      expect.stringMatching(/^Updating the Agent panel/),
      expect.stringMatching(/its own branch or its own changes/),
    ]);
  });

  it("does not restart for a git checkout whose files stayed old", async () => {
    const { heal, calls, page } = setup({ update: async () => ({ ...OK, gitCheckout: true }) });
    const p = page();
    await heal(p);
    expect(calls).toEqual([expect.stringMatching(/the git checkout is still at 1\.2\.1/)]);
    expect(p.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/its own branch or its own changes/));
  });

  it("restarts for a git checkout once its files are new", async () => {
    let version = "1.2.1";
    const { heal, calls, page } = setup({
      installedVersion: async () => version,
      update: async () => ((version = "1.2.2"), { ...OK, gitCheckout: true }),
    });
    const p = page();
    await heal(p);
    // Told once the new panel connects; this page is about to reload.
    expect(calls).toEqual(["restart", `git copy: ${BASE}`]);
    expect(p.say).not.toHaveBeenCalled();
    expect(p.reload).toHaveBeenCalledOnce();
  });

  const SKIP: UpdateAnswer = { ok: false, why: "checkout", said: "skip", gitCheckout: true };
  const NOTE = /This panel's folder is a git copy.*`git stash list`.*`backup_`.*`git reflog`/;

  it("restarts after a skip that did bring the new files: a detached copy went back to its main branch", async () => {
    let version = "1.2.1";
    const { heal, calls, page } = setup({
      installedVersion: async () => version,
      update: async () => ((version = "1.2.2"), SKIP),
    });
    const p = page();
    await heal(p);
    // Commits of one's own on the detached copy are left behind.
    expect(calls).toEqual(["restart", `git copy: ${BASE}`]);
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it("waits for a quiet ComfyUI after such a skip too", async () => {
    let version = "1.2.1";
    const { heal, calls, page } = setup({
      installedVersion: async () => version,
      update: async () => ((version = "1.2.2"), SKIP),
      idle: async () => false,
    });
    await heal(page());
    expect(calls).toEqual([expect.stringMatching(/stayed busy/)]);
  });

  it.each([["old", "1.2.1"], ["unreadable", undefined], ["not told", null]])(
    "refuses after a skip when the version is %s",
    async (_name, after) => {
      let version: string | null | undefined = "1.2.1";
      const { heal, calls, page } = setup({
        installedVersion: async () => version,
        update: async () => ((version = after), SKIP),
      });
      const p = page();
      await heal(p);
      expect(calls).toEqual([expect.stringMatching(/did not accept the update: skip/)]);
      expect(p.say).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/its own branch or its own changes/));
      expect(p.say.mock.calls[0]![0]).not.toMatch(NOTE);
    },
  );

  it("says where edits are when a pull failed for good, in the page's language", async () => {
    let at = 0;
    const { heal, page } = setup({
      update: async () => ({ ok: false, why: "unclear", gitCheckout: true }),
      now: () => at,
      sleep: async (ms) => void (at += ms),
    });
    const en = page("en");
    const fr = { ...page("fr"), locale: "fr" as const };
    await Promise.all([heal(en), heal(fr)]);
    expect(en.say.mock.calls.at(-1)![0]).toMatch(NOTE);
    expect(fr.say.mock.calls.at(-1)![0]).toMatch(/copie git.*`git stash list`.*`backup_`/);
  });

  it("remembers a pull from an earlier try, and one whose restart came later", async () => {
    let version = "1.2.1";
    let tries = 0;
    const { heal, calls, page, advance } = setup({
      installedVersion: async () => version,
      update: async () =>
        ++tries === 1 ? { ok: false, why: "unclear", gitCheckout: true } : ((version = "1.2.2"), SKIP),
      idle: async () => false,
    });
    await heal(page());
    expect(calls).toEqual([expect.stringMatching(/stayed busy/)]);
    advance(31 * 60_000); // the user has restarted ComfyUI by now
    await heal(page());
    await heal(page());
    expect(calls.filter((c) => c.startsWith("git copy"))).toHaveLength(1);
  });

  it("never mentions git for a registry copy", async () => {
    const { heal, calls, page } = setup({ update: async () => ({ ok: false, why: "other" }) });
    const p = page();
    await heal(p);
    expect(p.say.mock.calls[0]![0]).not.toMatch(NOTE);
    expect(calls).not.toContain(`git copy: ${BASE}`);
  });

  it("tries a failed download again for five minutes, also after a long wait for Manager", async () => {
    let at = 0;
    const { heal, page } = setup({
      update: async () => ({ ok: false, why: at < 6 * 60_000 ? "loading" : "download" }),
      now: () => at,
      sleep: async (ms) => void (at += ms),
    });
    const p = page();
    await heal(p);
    expect(at).toBe(11 * 60_000);
    expect(p.say.mock.calls.map(([line]) => line)).toEqual([
      expect.stringMatching(/^Updating the Agent panel/),
      expect.stringMatching(/couldn't download the new version/),
    ]);
  });

  it("updates when the second download works", async () => {
    let tries = 0;
    const { heal, calls, page } = setup({ update: async () => (++tries === 1 ? { ok: false, why: "download" } : OK) });
    await heal(page());
    expect(calls).toEqual(["restart"]);
  });

  it.each<[Refusal, RegExp]>([
    ["unclear", /git checkout/],
    ["download", /couldn't download/],
  ])("doesn't give the %s reason of the first try when the second one breaks off", async (why, stale) => {
    let tries = 0;
    const { heal, page } = setup({
      update: async () => {
        if (++tries === 1) return { ok: false, why };
        throw new Error("socket hang up");
      },
    });
    const p = page();
    await heal(p);
    const line = p.say.mock.calls.at(-1)![0];
    expect(line).toMatch(/could not be updated automatically/);
    expect(line).not.toMatch(stale);
  });
});

describe("readUpdateResult", () => {
  it.each<[string | undefined, boolean, Refusal | "ok"]>([
    ["success", false, "ok"],
    [undefined, false, "ok"],
    ["skip", true, "checkout"],
    ["Not updatable branch: my-work", true, "checkout"],
    ["Failed to switch to default branch: /c/custom_nodes/p", true, "checkout"],
    ["Failed to get remote when installing: /c/custom_nodes/p", true, "checkout"],
    ["Cannot update 'p': this nodepack was not installed through ComfyUI-Manager, or its installation is damaged", true, "manual"],
    ["Not a git repository: /c/custom_nodes/p", true, "manual"],
    ["Path not found: /c/custom_nodes/p", true, "manual"],
    ["failed", false, "blocked"],
    ["This action is not allowed by the current security configuration. See the terminal for details.", false, "blocked"],
    ["Failed to fetch: /c/custom_nodes/p / could not resolve host", true, "download"],
    ["not available node: p@1.2.2", false, "download"],
    ["Failed to extract archive: p@1.2.2: bad zip", false, "download"],
    ["Installation failed", false, "download"],
    ["Update not available: p@None", false, "loading"],
    ["Cannot resolve install target: 'p@latest'", false, "loading"],
    ["An error occurred while updating 'p'.", false, "loading"],
    ["An error occurred while updating 'p'.", true, "unclear"],
    ["Failed to execute install script: p@1.2.2", false, "other"],
  ])("reads %j (git checkout: %s) as %s", (result, git, why) => {
    const answer = readUpdateResult(result, git);
    expect(answer.ok ? "ok" : answer.why).toBe(why);
  });
});
