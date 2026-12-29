// #376 — the ready banner must show the ACTUALLY-resolved model, not the pre-init
// default that was sent at hello time. bannerCorrection is the decision the
// SDK-init handler uses to re-send a corrected banner.

import { describe, expect, it } from "vitest";
import { nameServer } from "../../services/credential-addresses.js";
import { ReadyBanners, readyBannerText, bannerCorrection, greetingLabel, whileInUse } from "../../orchestrator/ready-banner.js";

describe("connection readiness across workflow changes", () => {
  it("acknowledges a save on the same connection without re-greeting, then acknowledges a fast reconnect", () => {
    const banners = new ReadyBanners();
    const socket = {};
    const fresh = banners.begin(socket, "tmp:1", "ollama", 100)!;
    expect(fresh.greeting("local")).toBe("local");
    expect(banners.begin(socket, "tmp:1", "ollama", 101)).toBeUndefined();
    const saved = banners.begin(socket, "wf:1", "ollama", 102)!;
    expect(fresh.current(socket, "ollama")).toBe(false);
    expect(saved.current(socket, "ollama")).toBe(true);
    expect(saved.greeting("local")).toBeUndefined();
    const other = {};
    expect(saved.current(other, "ollama")).toBe(false);
    expect(banners.begin(other, "wf:1", "ollama", 103)?.greeting("local")).toBe("local");
    expect(banners.begin(socket, "wf:1", "ollama", 5000)?.greeting("local")).toBeUndefined();
  });

  it("keeps a late model correction on the same provider and cancels stale probes", () => {
    const banners = new ReadyBanners();
    const socket = {};
    const old = banners.begin(socket, "tmp:1", "codex", 100)!;
    expect(old.greeting("known")).toBe("known");
    const saved = banners.begin(socket, "wf:1", "codex", 101)!;
    expect(banners.resolve(socket, "codex", "new-model", "")).toContain("new-model");
    expect(banners.resolve(socket, "codex", "new-model", "")).toBeNull();
    const switched = banners.begin(socket, "wf:1", "ollama", 102)!;
    expect(saved.current(socket, "codex")).toBe(false);
    expect(banners.resolve(socket, "codex", "too-late", "")).toBeNull();
    expect(switched.greeting("local")).toBe("local");
    banners.forget(socket);
    expect(switched.current(socket, "ollama")).toBe(false);
  });

  it("uses an early resolved model and never corrects a greeting suppressed on resume", () => {
    const banners = new ReadyBanners();
    const socket = {};
    const probe = banners.begin(socket, "wf:1", "codex")!;
    expect(banners.resolve(socket, "codex", "actual", "")).toBeNull();
    expect(probe.greeting("default")).toBe("actual");
    const resumed = {};
    banners.begin(resumed, "wf:2", "codex");
    expect(banners.resolve(resumed, "codex", "actual", "")).toBeNull();
  });
});

describe("ready-banner text + correction (#376)", () => {
  it("readyBannerText substitutes the given model label (Claude/default path)", () => {
    const text = readyBannerText("claude", "claude-sonnet-4-5");
    expect(text).toContain("claude-sonnet-4-5");
    expect(text).toMatch(/on your Claude subscription/);
    // Must NOT hardcode the pre-init default.
    expect(text).not.toContain("claude-opus-5");
  });

  it("readyBannerText renders provider-specific phrasing with the label", () => {
    expect(readyBannerText("dsh", '["local","vision"]', "", "en")).toBe(
      "Connected to DeepSeek Harness (DSH) with local · vision.",
    );
    expect(readyBannerText("codex", "gpt-5.5")).toMatch(/gpt-5\.5.*Codex/);
    expect(readyBannerText("custom", "my-model", "http://localhost:8000/v1")).toContain(
      "http://localhost:8000/v1",
    );
  });

  // CORE #376 regression: the banner advertised the pre-init default, but the SDK
  // resolved a DIFFERENT model → a corrected banner must be produced showing the
  // real model. FAIL-BEFORE: nothing re-sent, so the wrong "claude-opus-5" stuck.
  it("bannerCorrection produces a corrected banner when the resolved model differs", () => {
    const corrected = bannerCorrection({
      backend: "claude",
      advertisedLabel: "claude-opus-5",
      resolvedModel: "claude-sonnet-4-5",
    });
    expect(corrected).not.toBeNull();
    expect(corrected!).toContain("claude-sonnet-4-5");
    expect(corrected!).not.toContain("claude-opus-5");
  });

  it("bannerCorrection returns null when the resolved model matches the advertised label (no duplicate)", () => {
    expect(
      bannerCorrection({
        backend: "claude",
        advertisedLabel: "claude-opus-5",
        resolvedModel: "claude-opus-5",
      }),
    ).toBeNull();
  });

  // A resume/reconnect never sent a greeting, so the advertised-label map is empty.
  // bannerCorrection must NOT treat an absent label as a mismatch (no spurious banner
  // on resume) — this is P1-a from the codex gate.
  it("bannerCorrection returns null when no banner was advertised (resume/reconnect)", () => {
    expect(
      bannerCorrection({
        backend: "claude",
        advertisedLabel: undefined,
        resolvedModel: "claude-sonnet-4-5",
      }),
    ).toBeNull();
    expect(
      bannerCorrection({
        backend: "claude",
        advertisedLabel: "",
        resolvedModel: "claude-sonnet-4-5",
      }),
    ).toBeNull();
  });

  it("bannerCorrection returns null when no model was resolved (no init model)", () => {
    expect(
      bannerCorrection({
        backend: "claude",
        advertisedLabel: "claude-opus-5",
        resolvedModel: undefined,
      }),
    ).toBeNull();
    expect(
      bannerCorrection({
        backend: "claude",
        advertisedLabel: "claude-opus-5",
        resolvedModel: "   ",
      }),
    ).toBeNull();
  });
});

describe("greetingLabel — a resolved model never crosses a backend switch", () => {
  it("uses the model the same backend already resolved (#376 race)", () => {
    expect(greetingLabel({ backend: "claude", model: "claude-opus-5-5" }, "claude", "opus")).toBe("claude-opus-5-5");
  });

  it("ignores a model resolved by the tab's previous backend", () => {
    // Live: a tab that ran Claude, then switched to Ollama, greeted with
    // "claude-opus-5-5 running locally via Ollama".
    const label = greetingLabel({ backend: "claude", model: "claude-opus-5-5" }, "ollama", "qwen3.8-27b-uncensored:q8");
    expect(label).toBe("qwen3.8-27b-uncensored:q8");
    expect(readyBannerText("ollama", label, "", "en")).toContain("qwen3.8-27b-uncensored:q8 on this computer via Ollama");
  });

  it("isn't corrected once the person has picked a model on another server", () => {
    const banners = new ReadyBanners();
    const socket = {};
    banners.begin(socket, "a", "ollama")!.greeting("small:1b");
    banners.chosen(socket);
    expect(banners.resolve(socket, "ollama", "qwen3:8b", "http://gpu-box:11434")).toBeNull();
    banners.chosen(undefined);
  });

  it("calls Ollama's server what the person calls it, and by its host once that is taken back", () => {
    const at = () => readyBannerText("ollama", "qwen3:8b", "http://gpu-box:11434/v1", "en");
    nameServer("http://gpu-box:11434", "  Big `box`\n[x](http://y) ");
    expect(at()).toContain("qwen3:8b on Big box x(http://y).");
    expect(readyBannerText("ollama", "qwen3:8b", "http://other-box:11434", "en")).toContain("on other-box.");
    nameServer("http://127.0.0.1:11434", "Mine");
    expect(readyBannerText("ollama", "qwen3:8b", "http://127.0.0.1:11434", "en")).toContain("on this computer via Ollama");
    nameServer("http://gpu-box:11434", "");
    expect(at()).toContain("on gpu-box.");
  });

  it("names Ollama's server when it is another computer", () => {
    const at = (address: string) => readyBannerText("ollama", "qwen3:8b", address, "en");
    expect(at("http://gpu-box:11434")).toContain("qwen3:8b on gpu-box.");
    expect(at("https://models.example:8443/v1")).toContain("qwen3:8b on models.example:8443.");
    for (const remote of ["http://gpu-box:11434", "http://192.168.1.5:11434"]) expect(at(remote)).not.toMatch(/this computer|local/);
    for (const here of ["", "http://127.0.0.1:11434", "http://localhost:1234/v1"]) expect(at(here)).toContain("on this computer via Ollama");
  });

  it("falls back to the pre-init label when nothing was resolved", () => {
    expect(greetingLabel(undefined, "ollama", "artokun/gemma4-comfyui-mcp:e4b")).toBe("artokun/gemma4-comfyui-mcp:e4b");
  });
});

describe("the server in use while the panel's settings arrive", () => {
  it("is asked again when the settings move Ollama meanwhile", async () => {
    let address = "http://127.0.0.1:11434";
    const asked: string[] = [];
    const answer = await whileInUse(() => address, async () => {
      const at = address;
      asked.push(at);
      if (asked.length === 1) address = "http://gpu-box:11434";
      return `models of ${at}`;
    });
    expect(answer).toBe("models of http://gpu-box:11434");
    expect(asked).toHaveLength(2);
  });
});
