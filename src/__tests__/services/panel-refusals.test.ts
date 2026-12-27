import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCALES } from "../../i18n/index.js";
import { createPanelRefusals, createPanelNotice, panelNewsText, type PanelNews } from "../../services/panel-refusals.js";
import type { OfferedPanel } from "../../services/panel-offer.js";

const BASE = "http://127.0.0.1:8188";
let home: string;
let offered: OfferedPanel | undefined;
let argv: string[] | undefined;
const store = () =>
  createPanelRefusals({ file: () => join(home, "sub", "panel-refused.json"), offered: async () => offered, system: async () => ({ argv: argv }) });
const at = (name: string, over: object = {}) => ({ dir: join(home, name), base: BASE, live: true, ...over });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "refusals-"));
  for (const d of ["a", "b"]) mkdirSync(join(home, d));
  offered = { version: "1.2.2", flagged: false };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("what ComfyUI Manager refused", () => {
  it("outlives the bridge, for this folder only", async () => {
    await store().note(at("a"));
    expect(await store().held(at("a"))).toMatchObject({ outcome: "refused" });
    expect(await store().held(at("b"))).toBeUndefined();
  });

  it("holds for the same ComfyUI when it doesn't say which folder it runs in", async () => {
    await store().note(at("a"));
    expect(await store().held(at("b", { live: false }))).toMatchObject({ outcome: "refused" });
    expect(await store().held(at("b", { live: false, base: "http://127.0.0.1:8288" }))).toBeUndefined();
  });

  it("holds while nothing is known to have changed", async () => {
    await store().note(at("a"));
    offered = undefined;
    expect(await store().held(at("a"))).toMatchObject({ outcome: "refused" });
  });

  it("ends with another version and with a lifted flag", async () => {
    offered = { version: "1.2.2", flagged: true };
    await store().note(at("a"));
    expect(await store().held(at("a"))).toMatchObject({ outcome: "refused" });
    offered = { version: "1.2.2", flagged: false };
    expect(await store().held(at("a"))).toBeUndefined();
    offered = { version: "1.3.0", flagged: true };
    expect(await store().held(at("a"))).toBeUndefined();
  });

  it("is forgotten once Manager did it, and keeps one entry per folder", async () => {
    await store().note(at("a"));
    await store().note(at("a"));
    expect(JSON.parse(readFileSync(join(home, "sub", "panel-refused.json"), "utf8"))).toHaveLength(1);
    store().clear(at("a"));
    expect(await store().held(at("a"))).toBeUndefined();
  });

  it("is still known in this run when the file can't be written", async () => {
    writeFileSync(join(home, "sub"), "not a folder");
    const s = store();
    await s.note(at("a"));
    expect(await s.held(at("a"))).toMatchObject({ outcome: "refused" });
  });
});

describe("a flagged version that Manager turns down without a word", () => {
  it.each([
    [["main.py"], false],
    [undefined, false],
    [["main.py", "--listen", "127.0.0.1"], false],
    [["main.py", "--listen=localhost,::1"], false],
    [["main.py", "--listen"], true],
    [["main.py", "--listen", "--port", "8188"], true],
    [["main.py", "--listen", "0.0.0.0"], true],
    [["main.py", "--listen=127.0.0.1,192.168.1.5"], true],
  ])("started with %j: %s", async (args, expected) => {
    argv = args;
    expect(await store().turnsDownFlagged(BASE, home)).toBe(false);
    offered = { version: "1.2.2", flagged: true };
    expect(await store().turnsDownFlagged(BASE, home)).toBe(expected);
    mkdirSync(join(home, "user", "__manager"), { recursive: true });
    writeFileSync(join(home, "user", "__manager", "config.ini"), "[default]\nallow_flagged_nodepack_install = True\n");
    expect(await store().turnsDownFlagged(BASE, home)).toBe(false);
  });
});

describe("the message about it", () => {
  const cases = [
    { outcome: "refused", dir: "/c/custom_nodes/p", gitCopy: false },
    { outcome: "refused", dir: "/c/custom_nodes/p", gitCopy: true },
  ] as const;
  it.each(cases)("git copy $gitCopy: every language has it, with the steps", (panel) => {
    const lines = LOCALES.map((l) => panelNewsText(l, panel));
    expect(new Set(lines).size).toBe(LOCALES.length);
    for (const line of lines) {
      expect(line).not.toMatch(/[{}]|say\./);
      expect(line).toContain("/c/custom_nodes/p");
      // Nobody is told to open up ComfyUI Manager.
      expect(line).not.toMatch(/security|flagged|config\.ini/i);
      expect(line).toContain("`git clone https://github.com/artokun/comfyui-mcp-panel`");
      // The way out when git refuses to pull.
      expect(line.includes("`git pull`")).toBe(panel.gitCopy);
      expect(line.includes(".disabled")).toBe(panel.gitCopy);
      if (!panel.gitCopy) expect(line).toMatch(/\bGit(?!Hub)/);
    }
  });

  it.each([undefined, "/c/custom_nodes/.disabled/p@1"])("says in every language how to get a panel back that is gone, switched off: %s", (switchedOff) => {
    const lines = LOCALES.map((l) => panelNewsText(l, { outcome: "gone", dir: "/c/custom_nodes/p", gitCopy: false, switchedOff }));
    expect(new Set(lines).size).toBe(LOCALES.length);
    for (const line of lines) {
      expect(line).not.toMatch(/[{}]|say\./);
      expect(line).toContain("/c/custom_nodes/p");
      expect(line).toContain(switchedOff ?? "`git clone https://github.com/artokun/comfyui-mcp-panel`");
      expect(line.includes("git clone")).toBe(!switchedOff);
    }
  });

  it("is said once, to a page of that ComfyUI, and waits until one is there", () => {
    const said = vi.fn((_tab: string, _text: string) => true);
    let tabs: string[] = [];
    const notice = createPanelNotice({ tabs: () => tabs, shows: (tab) => tab !== "other", locale: () => "en", say: said });
    notice.tell(cases[0], BASE);
    expect(said).not.toHaveBeenCalled();
    tabs = ["other", "mine"];
    for (const tab of tabs) notice.hello(tab);
    notice.tell(cases[0], BASE);
    notice.hello("mine");
    expect(said).toHaveBeenCalledExactlyOnceWith("mine", expect.stringContaining("didn't allow the panel update, so nothing was changed."));
  });

  it("names a prepared update without a version, and the steps in Manager if it was missed", () => {
    const texts = (news: PanelNews) => LOCALES.map((l) => panelNewsText(l, news));
    const prepared = texts({ outcome: "prepared", gitCopy: false, version: "1.3.0" });
    const missed = texts({ outcome: "missed", gitCopy: false, version: "1.3.0" });
    expect(new Set([...prepared, ...missed]).size).toBe(2 * LOCALES.length);
    for (const line of prepared) expect(line).not.toMatch(/\d|[{}]|say\./);
    for (const line of missed) expect(line).toMatch(/comfyui-agent-panel.*1\.3\.0/);
    // The version list doesn't help a git copy.
    const { dir, version } = { dir: "/c/custom_nodes/p", version: "1.3.0" };
    for (const line of texts({ outcome: "missed", gitCopy: true, dir, version })) {
      expect(line).toContain("`git pull`");
      expect(line).toContain(dir);
      expect(line).not.toContain(version);
    }
    for (const line of texts({ outcome: "older", gitCopy: false, dir, version })) {
      expect(line).toContain(version);
      expect(line).toContain("git clone");
      expect(line).not.toMatch(/[{}]|say\./);
    }
    for (const gitCopy of [true, false]) {
      const copies = { own: "first-copy", other: "second-copy" };
      const sure = texts({ outcome: "missed", gitCopy, dir, version, copies: { ...copies, sure: true } });
      const unsure = texts({ outcome: "missed", gitCopy, dir, version, copies: { ...copies, sure: false } });
      expect(new Set([...sure, ...unsure]).size).toBe(2 * LOCALES.length);
      for (const line of [...sure, ...unsure]) {
        expect(line).toContain("first-copy");
        expect(line).toContain(".disabled");
        expect(line).not.toMatch(/git pull|1\.3\.0|[{}]|say\./);
      }
      // Only a certain one is named as the folder to rename.
      for (const line of sure) expect(line).toContain("second-copy.disabled");
      for (const line of unsure) expect(line).not.toMatch(/(first|second)-copy\.disabled/);
    }
    const outdated = texts({ outcome: "outdated", gitCopy: false, dir });
    expect(new Set(outdated).size).toBe(LOCALES.length);
    for (const line of outdated) expect(line).not.toMatch(/custom_nodes|git|[{}]|say\./);
    expect(prepared).toContain("A panel update is ready. Restart ComfyUI to finish it, then reload this page.");
  });

  it("goes on to the next step once the other copy is gone", () => {
    const said = vi.fn((_tab: string, _text: string) => true);
    const notice = createPanelNotice({ tabs: () => ["t"], shows: () => true, locale: () => "en", say: said });
    const news: PanelNews = { outcome: "missed", gitCopy: true, dir: "/c/p", version: "1.3.0" };
    const q = { own: "p", other: "q", sure: true };
    for (const copies of [q, q, undefined, undefined]) notice.tell({ ...news, copies }, BASE);
    expect(said.mock.calls.map(([, text]) => /git pull|to q\.disabled/.exec(text)?.[0])).toEqual(["to q.disabled", "git pull"]);
  });

  it("isn't said once ComfyUI has started again, or after an earlier run of the bridge said it", () => {
    const said = vi.fn((_tab: string, _text: string) => true);
    const onTold = vi.fn();
    let tabs: string[] = [];
    let waiting = true;
    const notice = createPanelNotice({ tabs: () => tabs, shows: () => true, locale: () => "en", say: said });
    const news: PanelNews = { outcome: "prepared", gitCopy: false, version: "1.3.0", holds: () => waiting, onTold };
    notice.tell(news, BASE);
    waiting = false;
    notice.hello("t");
    waiting = true;
    tabs = ["t"];
    notice.hello("t");
    notice.tell({ ...news, told: true }, BASE);
    expect(said).not.toHaveBeenCalled();
    notice.tell(news, BASE);
    expect(said).toHaveBeenCalledExactlyOnceWith("t", expect.stringContaining("A panel update is ready."));
    expect(onTold).toHaveBeenCalledOnce();
  });
});
