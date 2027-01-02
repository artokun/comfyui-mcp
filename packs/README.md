# ComfyUI Installer Packs

Each pack pairs a ComfyUI workflow with the custom nodes, Python dependencies
and model filenames it needs. Both the MCP installer and the standalone scripts
use the same `manifest.yaml`.

**Installing a bundled pack with ComfyUI-MCP**

Review the upstream file pages and destinations in the manifest. To install
the pack, call [`apply_manifest`](../src/services/manifest.ts) with its name,
for example `apply_manifest({ pack: "anima" })`. It checks the download policy
before transferring missing weights. A policy refusal ends that transfer.

**Using a standalone script**

Run `install-windows.bat` or `bash install-runpod.sh` from the ComfyUI root.
The script installs custom nodes and Python dependencies, checks existing
weights and lists missing or undersized files with their publisher pages and
expected locations. It exits with a nonzero status until all files are present.
Use the MCP install above or supply your own files at the listed paths. Rerun
the script to verify the files, restart ComfyUI, then load `workflow.json`.
Third-party nodes may fetch additional resources at runtime.

## Layout

```
packs/<name>/
  pack.yaml             # human metadata: display name, family, workflow, sources, notes
  manifest.yaml         # the install manifest — a pure ComfyManifest (apt/pip/custom_nodes/models)
  workflow.json         # the ComfyUI workflow to load after install
  install-windows.bat   # GENERATED — do not edit by hand
  install-runpod.sh     # GENERATED — do not edit by hand
```

For a custom manifest, pass its path instead of a bundled name with
`apply_manifest({ path: "/path/to/manifest.yaml" })`.

It validates against `manifestSchema` in `src/services/manifest.ts`:

- `apt: string[]` — reported only (installed manually / with root)
- `pip: string[]` — pip/uv installs
- `custom_nodes: string[]` — git URLs or registry ids
- `models: [{ url, local_path }]` — Bundled packs use Hugging Face file pages
  (`/blob/<revision>/<path>`) as `url`. The `local_path` is **relative to `models/`** and
  may include subfolders (e.g. `ultralytics/bbox/face_yolov9c.pt`). Use
  `local_path` for non-standard folders; `model_type` + `filename` also work for
  the standard ComfyUI model dirs.

## Generating the standalone scripts

```
npm run packs:gen            # rebuild install-*.{bat,sh} for every pack
node scripts/gen-pack-installers.mjs packs/anima   # just one pack
```

The generated scripts are idempotent (skip already-cloned nodes / existing model
files) and run from a ComfyUI root (the folder containing `custom_nodes/` and
`models/`). They are derived entirely from `manifest.yaml` + `pack.yaml` — edit
those, never the generated files.

The scripts leave existing model files untouched. A size floor catches common
errors like HTML pages saved as weights. It does not verify a model’s hash.
Inspect any undersized files and move them aside before requesting a new copy.

## Adding a pack

1. Create `packs/<name>/` with `pack.yaml`, `manifest.yaml`, and `workflow.json`.
2. Use public Hugging Face file pages and match each `local_path` to the
   workflow's loader. For optional discovery hints, use
   `properties.model_sources[].page`. ComfyUI treats `properties.models[].url`
   as a download target and could save a web page in place of the model.
   When replacing a mirror, compare the source SHA-256 and size, preserve the
   local filenames and pin the verified revision. Two repositories can offer
   different weights under the same filename.
3. Run `npm run build`, `npm run packs:gen`, then `npm run packs:check-urls -- packs/<name>`
   to check reachability and file sizes without downloading the full models.
4. (Optional) Pair the pack with a `plugin/skills/<name>/SKILL.md` so agents know
   how to drive it. The skill must end with a `## Sources` section labeling
   **Official** vs **Empirical** prompting/wiring guidance (see CONTRIBUTING).

## Contributing a pack back

Generated a pack locally that others would want? **Open an issue or PR on
[comfyui-mcp](https://github.com/artokun/comfyui-mcp/issues)** with your
`manifest.yaml`, `pack.yaml`, and `workflow.json`. Every contributed pack is
reviewed for safety (model URLs, custom-node sources, no surprises) before it's
merged — then CI keeps its model links honest for everyone. As the userbase
grows, this is the simplest way to share battle-tested setups, so if you just
built or derived a pack, consider sending it upstream.
