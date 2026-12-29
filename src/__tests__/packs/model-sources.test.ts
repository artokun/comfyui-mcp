// #3121. A disabled mirror broke 305 downloads across 50 packs. Check the
// shipped files offline. The packs workflow separately checks live HTTP status.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { resolveModelDownloadUrl } from "../../services/model-download-policy.js";

const root = join(import.meta.dirname, "../../../packs");

describe("bundled model sources", () => {
  it("keeps retired download links out of manifests, metadata and both installers", () => {
    const references: string[] = [];
    for (const pack of readdirSync(root)) {
      for (const name of ["manifest.yaml", "pack.yaml", "install-windows.bat", "install-runpod.sh"]) {
        const file = join(root, pack, name);
        if (existsSync(file) && /huggingface\.co\/Aitrepreneur\/FLX\b/i.test(readFileSync(file, "utf8"))) {
          references.push(`${pack}/${name}`);
        }
      }
    }
    expect(references).toEqual([]);
  });

  it("keeps plugin discovery instructions free of direct weight URLs and token parameters", () => {
    for (const section of ["skills", "commands", "agents"]) {
      const dir = join(root, "..", "plugin", section);
      for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
        if (!name.endsWith(".md")) continue;
        const content = readFileSync(join(dir, name), "utf8");
        expect(content, name).not.toMatch(/(?:huggingface\.co\/[^\s]+\/resolve\/|civitai\.com\/api\/download\/|[?&]token=)/i);
      }
    }
  });

  it("resolves every bundled file page, including dataset sources, without changing the revision or file", () => {
    for (const pack of readdirSync(root)) {
      const file = join(root, pack, "manifest.yaml");
      if (!existsSync(file)) continue;
      const manifest = parse(readFileSync(file, "utf8")) as { models: { url: string }[] };
      for (const { url } of manifest.models) {
        expect(url, pack).toContain("/blob/");
        expect(resolveModelDownloadUrl(url), pack).toBe(url.replace("/blob/", "/resolve/"));
      }
    }
  });

  it("ships review pages and model paths without binary transfer links or shell downloaders", () => {
    for (const pack of readdirSync(root)) {
      const dir = join(root, pack);
      if (!existsSync(join(dir, "manifest.yaml"))) continue;
      const files = readdirSync(dir, { recursive: true, encoding: "utf8" });
      for (const name of files.filter((file) => /\.(?:ya?ml|json|bat|sh)$/.test(file))) {
        const content = readFileSync(join(dir, name), "utf8");
        expect(content, `${pack}/${name}`).not.toMatch(/\/resolve\/|\/api\/download\/|[?&]download=true/i);
        if (name.startsWith("install-")) {
          expect(content, name).not.toMatch(/\b(?:curl|wget|Invoke-WebRequest)\b/i);
          expect(content, name).toContain(`apply_manifest with {"pack":"${pack}"}`);
        }
        // A workflow's models[].url is a binary fetch target. Never leave a
        // page there or ComfyUI can save an HTML response as a model.
        if (name.endsWith(".json")) {
          expect(content, name).not.toMatch(/"url"\s*:\s*"https:\/\/huggingface\.co\/[^"]*\/blob\//);
        }
      }
    }
  });

  it("resolves both T2V and I2V experts and helpers under the names the longer T2V graph loads", () => {
    const dir = join(root, "wan-longer-videos-t2v");
    const { models } = parse(readFileSync(join(dir, "manifest.yaml"), "utf8")) as {
      models: { local_path: string; url: string }[];
    };
    const sources = new Map(models.map((m) => [m.local_path, m.url]));
    const check = (path: string, repo: string, file: string) => {
      const url = new URL(sources.get(path)!);
      expect(url.origin).toBe("https://huggingface.co");
      expect(url.pathname.replace(/\/blob\/[0-9a-f]{40}\//, "/")).toBe(`/${repo}/${file}`);
    };
    for (const task of ["T2V", "I2V"]) {
      for (const noise of ["HighNoise", "LowNoise"]) {
        const name = `Wan2.2-${task}-A14B-${noise}-Q4_K_S.gguf`;
        check(`unet/${name}`, `QuantStack/Wan2.2-${task}-A14B-GGUF`, `${noise}/${name}`);
      }
    }
    const encoder = "umt5-xxl-encoder-Q5_K_S.gguf";
    check(`text_encoders/${encoder}`, "city96/umt5-xxl-encoder-gguf", encoder);
    const vae = "wan_2.1_vae.safetensors";
    check(`vae/${vae}`, "Comfy-Org/Wan-2.1", `split_files/vae/${vae}`);
    const fusion = "Wan2.1_T2V_14B_FusionX_LoRA.safetensors";
    check(`loras/${fusion}`, "vrgamedevgirl84/Wan14BT2VFusioniX", `FusionX_LoRa/${fusion}`);
  });
});
