---
name: model-registry
description: Upstream model pages and target directories, organized by family (Flux, WAN, LTX, Qwen, Z-Image, SD15/SDXL), for every model the comfyui-mcp skills reference, covering checkpoints, VAEs, text encoders, and LoRAs. Use when downloading models with download_model (action:"download" / action:"download_civitai"), when a workflow fails with a missing-model error, or when setting up a new machine.
---

# Model Registry

Each row pairs a workflow filename with a publisher page or repository and a
destination under `<COMFYUI>/models/`. Check `list_local_models` before downloading.
Use `download_model` with `action:"search"` for Hugging Face or
`action:"search_civitai"` for Civitai to find missing entries.

Show the source, file, target folder, and size when available. For a requested
install, use the selected file page with `download_model` or the Civitai version
ID with `action:"download_civitai"`. If the tool returns `MODEL_DOWNLOAD_BLOCKED`,
report it and stop. Do not retry with a different URL, mirror, or shell command.

**Quant column (kitchen).** Filenames in this registry are mostly bf16 / fp8. NVFP4 and MXFP8 siblings, when a vendor publishes them, are the same stem with `nvfp4` / `mxfp8` in the name and belong in `diffusion_models/` too. `kitchen` action:"assess" only offers an NVFP4 swap when that sibling is **already listed locally** — it does not guess a URL from the filename. Blackwell (SM ≥ 10.0) is the GPU that can run NVFP4 / MXFP8 compute.

**Conventions**
- Open the publisher’s Files tab and use the exact `https://huggingface.co/<owner>/<repo>/blob/<revision>/<path>` page as `url` with `action:"download"`, `target_subfolder` and `filename`.
- 🔒 = gated repo, needs `HUGGINGFACE_TOKEN` (accept the license on the HF page first)
- Use the configured credentials for gated sources. Keep tokens out of URLs.
- Always verify the exact filename a workflow's loader expects. The `model-compatibility` skill covers which VAE/CLIP pairs with which architecture

## Shared VAEs & text encoders (download these once)

| File | Source | Target |
|---|---|---|
| `ae.safetensors` (Flux/Z-Image VAE) | `https://huggingface.co/black-forest-labs/FLUX.1-schnell/blob/main/ae.safetensors` (Apache, not gated) | `vae/` |
| `vae-ft-mse-840000-ema-pruned.safetensors` (SD1.5 VAE) | `https://huggingface.co/stabilityai/sd-vae-ft-mse-original/blob/main/vae-ft-mse-840000-ema-pruned.safetensors` | `vae/` |
| `clip_l.safetensors` | `https://huggingface.co/comfyanonymous/flux_text_encoders/blob/main/clip_l.safetensors` | `text_encoders/` |
| `t5xxl_fp8_e4m3fn.safetensors` | `https://huggingface.co/comfyanonymous/flux_text_encoders/blob/main/t5xxl_fp8_e4m3fn.safetensors` | `text_encoders/` |
| `umt5_xxl_fp8_e4m3fn_scaled.safetensors` (WAN) | `https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/blob/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors` | `text_encoders/` |

## Flux (see `flux-txt2img` skill for workflows)

| File | Source | Target |
|---|---|---|
| `flux1-dev.safetensors` 🔒 | `https://huggingface.co/black-forest-labs/FLUX.1-dev` | `diffusion_models/` |
| `flux1-schnell.safetensors` | `https://huggingface.co/black-forest-labs/FLUX.1-schnell/blob/main/flux1-schnell.safetensors` | `diffusion_models/` |
| `flux2-vae.safetensors` (Flux 2 Klein) | `https://huggingface.co/Comfy-Org/flux2-klein` — check repo for current path | `vae/` |

## WAN 2.x video (see `wan-t2v-video` / `wan-flf-video` skills)

Comfy-Org repackages everything: `https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged` under `split_files/`.

| File | Path in repo | Target |
|---|---|---|
| `wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors` | `split_files/diffusion_models/` | `diffusion_models/` |
| `wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors` | `split_files/diffusion_models/` | `diffusion_models/` |
| `wan_2.1_vae.safetensors` | `split_files/vae/` | `vae/` |
| `wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors` | `split_files/loras/` | `loras/` |
| `wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors` | `split_files/loras/` | `loras/` |
| Magical-morph I2V LoRAs (high/low) | `https://huggingface.co/NikolaSigmoid/wan2.2-i2v-loras-magical-morph` | `loras/` |
| SkinMorph Redmond I2V 14B | `https://civitai.com/models/2210162` (use `action:"download_civitai"`) | `loras/` |

## LTX-2 19B video (see `ltxv2-video` skill)

| File | Source | Target |
|---|---|---|
| `ltx-2-19b-distilled.safetensors` | `https://huggingface.co/Lightricks/LTX-2` — check repo for the bf16 distilled path | `checkpoints/` |
| `gemma_3_12B_it_fp4_mixed.safetensors` | `https://huggingface.co/Comfy-Org` LTX repackage | `text_encoders/` |
| `ltx-2-spatial-upscaler-x2-1.0.safetensors` | `https://huggingface.co/Lightricks/LTX-2` | `upscale_models/` |
| Camera-control LoRAs (`dolly-left`, distilled-384) | `https://huggingface.co/Lightricks/LTX-2` LoRA dir | `loras/` |

## Qwen-Image (see `qwen-txt2img` / `qwen-image-edit` skills)

| File | Source | Target |
|---|---|---|
| `qwen_image_fp8_e4m3fn.safetensors` | `https://huggingface.co/Comfy-Org/Qwen-Image_ComfyUI/blob/main/split_files/diffusion_models/qwen_image_fp8_e4m3fn.safetensors` | `diffusion_models/` |
| `qwen_2.5_vl_7b_fp8_scaled.safetensors` | same repo, `split_files/text_encoders/` | `text_encoders/` |
| `qwen_image_vae.safetensors` | same repo, `split_files/vae/` | `vae/` |
| `qwen_image_edit_2511_bf16.safetensors` | `https://huggingface.co/Comfy-Org/Qwen-Image-Edit_ComfyUI` — check repo | `diffusion_models/` |
| Qwen-Image 2512 Lightning LoRA | `https://huggingface.co/lightx2v/Qwen-Image-2512-Lightning` | `loras/` |
| Qwen-Image-Edit 2511 Lightning LoRA | `https://huggingface.co/lightx2v/Qwen-Image-Edit-2511-Lightning` | `loras/` |
| Qwen-Image 2512 Turbo LoRA | `https://huggingface.co/Wuli-art/Qwen-Image-2512-Turbo-LoRA` | `loras/` |

## MiniMax H3 video (see `minimax-h3-video` skill)

Comfy-Org INT8 pack: `https://huggingface.co/Comfy-Org/MiniMax-H3`. Local weights are
under the MiniMax H3 Community License (territory-restricted). Prefer the
filenames the Comfy-Org templates already name.

| File | Source | Target |
|---|---|---|
| `minimax_h3_fl2va_pruned_int8_convrot.safetensors` | `https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors` | `diffusion_models/` |
| `minimax_h3_ref2va_pruned_int8_convrot.safetensors` | same repo, `diffusion_models/` | `diffusion_models/` |
| `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors` | same repo, `text_encoders/` | `text_encoders/` |
| `minimax_h3_video_vae_fp16.safetensors` | same repo, `vae/` | `vae/` |
| `minimax_h3_audio_vae_fp32.safetensors` | same repo, `vae/` | `vae/` |
| `minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors` | `https://huggingface.co/lightx2v/Minimax-h3-Turbo/blob/main/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors` | `loras/` |
| `minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors` | `https://huggingface.co/Comfy-Org/MiniMax-H3/blob/main/loras/minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors` | `loras/` |

## Z-Image (see `z-image-txt2img` skill)

| File | Source | Target |
|---|---|---|
| `z_image_turbo_bf16.safetensors` | `https://huggingface.co/Comfy-Org/z_image_turbo` — check repo for split_files path | `diffusion_models/` |
| `z_image_base_bf16.safetensors` | same family repo | `diffusion_models/` |
| `qwen_3_4b.safetensors` (Z-Image text encoder) | Comfy-Org repackage, `split_files/text_encoders/` | `text_encoders/` |

## SDXL / SD1.5 community checkpoints (CivitAI)

Use `download_model({ action: "download_civitai", model_id })`. It resolves the latest version and
handles auth:

| Model | CivitAI |
|---|---|
| RedCraft RedZ ImageDX | `https://civitai.com/models/958009` |
| Qwen Ultimate Realism v1.1 | `https://civitai.com/models/2027494` |
| Copax Timeless | Search `Copax Timeless` with `action:"search_civitai"` |

## Failure modes

- **404 on a file page.** Check the publisher’s Files tab for a renamed or
  moved file. Verify the revision and exact model before changing a reference.
- **401/403.** Gated repo. Set `HUGGINGFACE_TOKEN` after accepting the
  license, or `CIVITAI_API_TOKEN` for early-access CivitAI files.
- **Wrong dropdown after download.** The file landed in the wrong `models/`
  subdir; check the Target column and `model-compatibility`.
- Downloads resume on retry (HTTP Range), so re-run the same
  `download_model` call after a network drop.

## Sources

- **Official:** Hugging Face file pages under https://huggingface.co/models and kitchen NVFP4/MXFP8 hardware gates in ComfyUI `comfy/model_management.py` and quant metadata in `comfy/quant_ops.py`.
- **Empirical:** the curated list and Civitai notes are ours, not a vendor catalog.
