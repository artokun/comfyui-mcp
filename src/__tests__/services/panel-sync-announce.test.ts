// The panel-sync verdict was pushed into the chat on every panel hello — every
// workflow switch, first save and reconnect — so one unchanged paragraph filled
// the transcript. These pin "news once, and again only when it changes".
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createPanelSyncAnnouncer } from "../../services/panel-sync-announce.js";

const DEV = {
  decision: "dev-install" as const,
  message: "The panel at /x/custom_nodes/panel is a dev symlink — update it through its own git checkout.",
};

describe("createPanelSyncAnnouncer", () => {
  it("says an outcome once, however many hellos repeat it", () => {
    const a = createPanelSyncAnnouncer();
    expect(a.shouldAnnounce(DEV)).toBe(true);
    for (let hello = 0; hello < 12; hello++) expect(a.shouldAnnounce(DEV)).toBe(false);
  });

  it("never says the outcomes that need no action", () => {
    const a = createPanelSyncAnnouncer();
    expect(a.shouldAnnounce({ decision: "meets-floor", message: "ok" })).toBe(false);
    expect(a.shouldAnnounce({ decision: "not-applicable", message: "remote" })).toBe(false);
  });

  it("says it again when the message changes under the same decision", () => {
    const a = createPanelSyncAnnouncer();
    expect(a.shouldAnnounce(DEV)).toBe(true);
    expect(a.shouldAnnounce({ ...DEV, message: `${DEV.message} NOTE: it is BEHIND` })).toBe(true);
    expect(a.shouldAnnounce(DEV)).toBe(false);
  });

  it("says it again when the decision changes", () => {
    const a = createPanelSyncAnnouncer();
    expect(a.shouldAnnounce({ decision: "blocked", message: "m" })).toBe(true);
    expect(a.shouldAnnounce({ decision: "pinned-warn", message: "m" })).toBe(true);
    expect(a.shouldAnnounce({ decision: "blocked", message: "m" })).toBe(false);
  });

  it("a silent outcome in between does not make the old one news again", () => {
    const a = createPanelSyncAnnouncer();
    expect(a.shouldAnnounce(DEV)).toBe(true);
    expect(a.shouldAnnounce({ decision: "meets-floor", message: "ok" })).toBe(false);
    expect(a.shouldAnnounce(DEV)).toBe(false);
  });

  it("is bounded: the oldest outcome is forgotten first", () => {
    const a = createPanelSyncAnnouncer(2);
    const out = (n: number) => ({ decision: "blocked" as const, message: `m${n}` });
    expect(a.shouldAnnounce(out(1))).toBe(true);
    expect(a.shouldAnnounce(out(2))).toBe(true);
    expect(a.shouldAnnounce(out(3))).toBe(true); // evicts m1
    expect(a.shouldAnnounce(out(2))).toBe(false);
    expect(a.shouldAnnounce(out(1))).toBe(true);
  });
});

describe("the orchestrator's hello path uses it", () => {
  const src = readFileSync(new URL("../../orchestrator/index.ts", import.meta.url), "utf-8");

  it("gates the chat push on the announcer, with no second ungated push of a sync outcome", () => {
    const decideAt = src.indexOf("const announce = panelSyncAnnouncer.shouldAnnounce(sync);");
    const gateAt = src.indexOf("if (!announce) return;", decideAt);
    const pushAt = src.indexOf("text: `⚠️ ${sync.message}`");
    expect(decideAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(decideAt);
    expect(pushAt).toBeGreaterThan(gateAt);
    expect(src.match(/text: `⚠️ \$\{sync\.message\}`/g) ?? []).toHaveLength(1);
  });
});
