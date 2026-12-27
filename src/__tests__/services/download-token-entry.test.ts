import { describe, expect, it } from "vitest";
import { isCivitaiHost, tokenEntryPlaces } from "../../services/download-token-entry.js";

describe("isCivitaiHost", () => {
  it("knows both of CivitAI's domains and their subdomains", () => {
    for (const host of ["civitai.com", "CIVITAI.COM", "api.civitai.com", "civitai.red", "www.civitai.red"]) {
      expect(isCivitaiHost(host), host).toBe(true);
    }
  });

  it("is not fooled by a lookalike", () => {
    for (const host of [
      "civitai.com.evil.example",
      "notcivitai.com",
      "civitai.red.evil.example",
      "evilcivitai.red",
      "civitai.co",
      "",
    ]) {
      expect(isCivitaiHost(host), host).toBe(false);
    }
  });
});

describe("tokenEntryPlaces", () => {
  // The panel removed its per-token Settings buttons; a panel up to 0.15.189 still
  // has them. A message from this server can be read on either, so it names the
  // API Keys card first and the old path second.
  it("names the API Keys card first, then the older panel's Settings entry, then the env var", () => {
    const civitai = tokenEntryPlaces("CIVITAI_API_TOKEN");
    const card = civitai.indexOf("API Keys card");
    const legacy = civitai.indexOf("panel 0.15.189 and older: Settings › “Set CivitAI token…”");
    const env = civitai.indexOf("the CIVITAI_API_TOKEN env var");
    expect(card).toBeGreaterThan(-1);
    expect(legacy).toBeGreaterThan(card);
    expect(env).toBeGreaterThan(legacy);
    expect(civitai).toContain("gear at the top");

    const hf = tokenEntryPlaces("HF_TOKEN");
    expect(hf).toContain("Settings › “Set HuggingFace token…”");
    expect(hf).toContain("the HF_TOKEN env var");
  });
});
