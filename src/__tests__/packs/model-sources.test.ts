// #3121. A disabled mirror broke 305 downloads across 50 packs. Check the
// shipped files offline. The packs workflow separately checks live HTTP status.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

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

  it("resolves both T2V and I2V experts and helpers under the names the longer T2V graph loads", () => {
    const dir = join(root, "wan-longer-videos-t2v");
    const { models } = parse(readFileSync(join(dir, "manifest.yaml"), "utf8")) as {
      models: { local_path: string; url: string }[];
    };
    const sources = new Map(models.map((m) => [m.local_path, m.url]));
    const check = (path: string, repo: string, file: string) => {
      const url = new URL(sources.get(path)!);
      expect(url.origin).toBe("https://huggingface.co");
      expect(url.pathname.replace(/\/resolve\/[0-9a-f]{40}\//, "/")).toBe(`/${repo}/${file}`);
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
