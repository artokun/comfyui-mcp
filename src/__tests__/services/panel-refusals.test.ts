import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCALES } from "../../i18n/index.js";
import { createPanelRefusals, createRefusalNotice, refusedPanelText, type OfferedPanel } from "../../services/panel-refusals.js";

const BASE = "http://127.0.0.1:8188";
let home: string;
let offered: OfferedPanel | undefined;
let argv: string[] | undefined;
const store = () =>
  createPanelRefusals({ file: () => join(home, "sub", "panel-refused.json"), offered: async () => offered, argv: async () => argv });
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
    expect(await store().held(at("a"))).toBe(true);
    expect(await store().held(at("b"))).toBe(false);
  });

  it("holds for the same ComfyUI when it doesn't say which folder it runs in", async () => {
    await store().note(at("a"));
    expect(await store().held(at("b", { live: false }))).toBe(true);
    expect(await store().held(at("b", { live: false, base: "http://127.0.0.1:8288" }))).toBe(false);
  });

  it("holds while nothing is known to have changed", async () => {
    await store().note(at("a"));
    offered = undefined;
    expect(await store().held(at("a"))).toBe(true);
  });

  it("ends with another version and with a lifted flag", async () => {
    offered = { version: "1.2.2", flagged: true };
    await store().note(at("a"));
    expect(await store().held(at("a"))).toBe(true);
    offered = { version: "1.2.2", flagged: false };
    expect(await store().held(at("a"))).toBe(false);
    offered = { version: "1.3.0", flagged: true };
    expect(await store().held(at("a"))).toBe(false);
  });

  it("is forgotten once Manager did it, and keeps one entry per folder", async () => {
    await store().note(at("a"));
    await store().note(at("a"));
    expect(JSON.parse(readFileSync(join(home, "sub", "panel-refused.json"), "utf8"))).toHaveLength(1);
    store().clear(at("a"));
    expect(await store().held(at("a"))).toBe(false);
  });

  it("is still known in this run when the file can't be written", async () => {
    writeFileSync(join(home, "sub"), "not a folder");
    const s = store();
    await s.note(at("a"));
    expect(await s.held(at("a"))).toBe(true);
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
    { dir: "/c/custom_nodes/p", gitCopy: false },
    { dir: "/c/custom_nodes/p", gitCopy: true },
  ] as const;
  it.each(cases)("git copy $gitCopy: every language has it, with the steps", (panel) => {
    const lines = LOCALES.map((l) => refusedPanelText(l, panel));
    expect(new Set(lines).size).toBe(LOCALES.length);
    for (const line of lines) {
      expect(line).not.toMatch(/[{}]|say\./);
      expect(line).toContain("/c/custom_nodes/p");
      // Nobody is told to open up ComfyUI Manager.
      expect(line).not.toMatch(/security|flagged|config\.ini/i);
      expect(line.includes("git clone https://github.com/artokun/comfyui-mcp-panel`")).toBe(!panel.gitCopy);
      expect(line.includes("`git pull`")).toBe(panel.gitCopy);
    }
  });

  it("is said once, to a page of that ComfyUI, and waits until one is there", () => {
    const said = vi.fn((_tab: string, _text: string) => true);
    let tabs: string[] = [];
    const notice = createRefusalNotice({ tabs: () => tabs, shows: (tab) => tab !== "other", locale: () => "en", say: said });
    notice.refused(cases[0], BASE);
    expect(said).not.toHaveBeenCalled();
    tabs = ["other", "mine"];
    for (const tab of tabs) notice.hello(tab);
    notice.refused(cases[0], BASE);
    notice.hello("mine");
    expect(said).toHaveBeenCalledExactlyOnceWith("mine", expect.stringContaining("didn't allow the panel update, so nothing was changed."));
  });
});
