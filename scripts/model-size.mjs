// Shared by the live check and the generated installers. A size floor
// catches error pages and obviously truncated weights, not all corruption.
const MB = 1024 * 1024;

// Minimum plausible size per model category (top folder under models/).
// Generous on the ceiling; the floor is the real signal (catches error pages).
const FLOOR = {
  diffusion_models: 100 * MB,
  unet: 80 * MB,
  checkpoints: 100 * MB,
  text_encoders: 40 * MB,
  clip: 40 * MB,
  vae: 8 * MB,
  loras: 512 * 1024,
  controlnet: 512 * 1024,
  upscale_models: 1 * MB,
  ultralytics: 1 * MB,
  sams: 40 * MB,
};
const DEFAULT_FLOOR = 256 * 1024;

export function category(m) {
  if (m.local_path) return m.local_path.split(/[\\/]/)[0];
  return m.model_type || "checkpoints";
}

export function minimumModelBytes(model) {
  return FLOOR[category(model)] ?? DEFAULT_FLOOR;
}
