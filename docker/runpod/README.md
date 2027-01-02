# comfyui-mcp RunPod image — FAST RESTART (image-immutable software)

A RunPod image that boots **ready to be driven by the
[comfyui-mcp](https://github.com/artokun/comfyui-mcp) Agent Panel**. Deploy on
RunPod, run **one local command** on your laptop, and the agent drives the pod's
live ComfyUI graph from your Claude/ChatGPT subscription.

It is optimized for **fast stop/start**. All the software — ComfyUI + its venv +
`comfyui_manager` v2 + the Agent Panel custom node — is **baked into the
(immutable) image** at `/opt/ComfyUI` and **run directly from there**. The
`/workspace` network volume holds **only your data** (`user/`, `models/`,
`input/`, `output/`). A warm restart does **no install, no sync, no seed** — it
just `mkdir -p` the data dirs and launches ComfyUI (~**30-60s** ComfyUI init).

> **Testing:** every build ends in an in-Dockerfile integrity gate, and
> [`test_image.sh`](#test-before-you-push-post-build-gate) runs a full boot
> suite (fresh volume → redeploy → corruption self-heal) before any push;
> `deploy-dockerhub.sh` makes that gate mandatory for the official image.

---

## TL;DR

This recipe builds without a checkpoint. Bring your own models on a volume or
use the panel to download the ones you choose. Rebuilding does not remove
files already on a volume. The published `1.17` image still includes SDXL.

1. **Build & push** the image (a machine with Docker; no GPU needed).
   See [Build & push](#build--push).
2. **Deploy** on RunPod: GPU pod (e.g. RTX 5090), **expose HTTP 3000**, attach a
   **network volume at `/workspace`**. See [Deploy on RunPod](#deploy-on-runpod).
3. On your laptop:
   ```bash
   npx -y comfyui-mcp@latest connect https://<pod-id>-3000.proxy.runpod.net
   ```
4. Open the pod's ComfyUI, open the **Agent Panel** sidebar, enable the
   hit **Connect**, and drive the graph in natural
   language.

The agent's brain (the **panel orchestrator**) runs **locally on your machine**
on your own subscription — see [Topology](#topology-where-the-agent-runs).

---

## The fast-restart model (what changed and why)

The previous design **seeded/synced** ComfyUI + its venv onto `/workspace` on the
first boot and re-synced on upgrades. That made the volume the source of truth for
software, which is slow to sync, fragile to upgrade (the `rsync -u` venv caveat),
and couples software to the data volume.

This design **inverts** that:

| Concern | Where it lives | Persists a restart? |
|---------|----------------|---------------------|
| ComfyUI install + venv | **image** `/opt/ComfyUI` (immutable) | n/a (re-pulled with the image) |
| `custom_nodes` (Agent Panel + your installs) | **volume** `/workspace/custom_nodes` (symlinked; image nodes seeded each boot) | **Yes** |
| Node pack folders the start had to replace | **volume** `/workspace/node-pack-backups` (`<pack>-previous` is the last replaced copy of a pack and is overwritten at its next update; the folders with a date are never cleaned up, so delete what you no longer need) | **Yes** |
| ComfyUI-Manager | **image** venv (pip package) | n/a (in the image) |
| Custom-node pip cache | **volume** `/workspace/.cache/pip` | **Yes** |
| Other caches (HF / torch / npm) | **container** ephemeral disk | **No** — ephemeral |
| `user/` (workflows + settings + Manager config) | **volume** `/workspace/user` | **Yes** |
| `models/` (incl. Manager downloads) | **volume** `/workspace/models` | **Yes** |
| `input/` | **volume** `/workspace/input` | **Yes** |
| `output/` | **volume** `/workspace/output` | **Yes** |

**Result:** the base ComfyUI + venv boot fast from the immutable image; only your
data **and your custom nodes** live on the volume. A restart is `mkdir -p` the
user-data dirs, symlink + seed `custom_nodes`, reinstall node deps from the
persistent cache, and launch from the baked venv. No full install/sync/seed.

Use a volume with one pod at a time: two pods starting on the same volume can disturb
each other's node pack updates.

### Custom nodes persist on the volume

`custom_nodes` is **symlinked to `/workspace/custom_nodes`**, so **custom nodes the
agent or Manager install at runtime survive a restart** — while the base ComfyUI +
venv still boot fast from the immutable image.

* **How it works (each boot).** The entrypoint symlinks
  `/opt/ComfyUI/custom_nodes` → `/workspace/custom_nodes`, seeds/refreshes the
  image's baked nodes (Agent Panel + ComfyUI builtins) into it — so an image
  upgrade always ships a current panel while **your** installed nodes are preserved
  — then reinstalls each node's `requirements.txt` into the venv from a
  **persistent pip cache** on the volume (fast after the first time).
* **Upgrading the image under an existing volume.** The volume outlives the image,
  so two things guard the baked torch. Every boot-time install is constrained to
  the image's torch/torchvision/torchaudio (`/opt/ComfyUI/torch-constraints.txt`);
  if a node pins a different one, its other requirements are installed and the pin
  is ignored (see `custom-node-deps.log`). And when the baked torch changes, wheels
  that pip had compiled against the old one are cleared from the cache so they
  rebuild. Extensions compiled *inside* a node's own folder are not touched:
  reinstall that node if it stops loading.
* **Models DO persist** — Manager's install-model writes to `/workspace/models`
  (see [Model paths](#model-paths-extra_model_pathsyaml)).
* **First install of a node** downloads its Python deps into the persistent cache;
  every restart after re-materializes them from cache (the venv lives in the image,
  so its packages are refreshed on boot). Compiled/CUDA-linked deps may rebuild
  rather than unpack. To bake a node so it needs **zero** boot-time work, still add
  it to the `Dockerfile` and rebuild.

### If the panel (or a node) shows up EMPTY — 0-byte files

A **full network volume** is the classic cause: on ENOSPC, `cp`/`git` still
*create* every file but write 0 bytes into them, so the node's whole file tree
exists as empty husks — ComfyUI lists the node, but nothing loads. Because the
volume persists, this used to survive every redeploy.

The entrypoint now defends itself:

* logs the volume's **free space** at boot and prints a loud warning under 500 MB;
* **verifies the Agent Panel** on the volume every boot and **self-heals** a
  broken copy (re-clone from GitHub, or restore from the image seed offline);
* names any other custom node whose `__init__.py` is 0 bytes in the boot log
  (`WARN: custom nodes with 0-byte __init__.py …`) — reinstall those via Manager.

If you see the ENOSPC warning: free or grow the volume, restart the pod, and the
panel repairs itself on the next boot.

---

## Architecture (multi-stage)

```
ARG BASE_IMAGE = runpod/base:3.1.1-cuda1300-ubuntu2404             (CUDA 13.0, no torch)
ARG RUNPOD_SRC_IMAGE = aitrepreneur/comfyui:2.3.5                  (donor only)

┌─ STAGE A: runpod-donor ── ARG-gated (INCLUDE_RUNPOD_EXTRAS) ─────────┐
│  FROM aitrepreneur/comfyui:2.3.5                                     │
│  (built only so runpod-extras-1 can COPY service artifacts out of it;│
│   INCLUDE_RUNPOD_EXTRAS=0 -> runpod-extras-0 (empty), and BuildKit   │
│   never builds/pulls this stage at all)                             │
└─────────────────────────────────────────────────────────────────────┘
┌─ FINAL: FROM ${BASE_IMAGE} ─────────────────────────────────────────┐
│  apt: git cron nodejs … ; install code-server                       │
│  git clone ComfyUI (v0.49.3) -> /opt/ComfyUI (BAKED, run from here) │
│  python -m venv /opt/ComfyUI/venv                                    │
│    pip cu130 torch/vision/audio  (NO xformers)                      │
│    pip -r requirements.txt ; pip comfyui_manager==4.6             │
│    rm classic custom_nodes/ComfyUI-Manager                          │
│  git clone comfyui-mcp-panel -> /opt/ComfyUI/custom_nodes/…         │
│  COPY extra_model_paths.yaml -> /opt/ComfyUI/extra_model_paths.yaml │
│  COPY config.ini -> /opt/ComfyUI/config.ini.seed  (Manager gate)   │
│  COPY --from=runpod-extras /extras/ /  (uploader, croc, app-manager)│
│  COPY nginx.conf (:3000->:3001), starting.html, post_start.sh       │
│  (no ENTRYPOINT/CMD override — keep the base's /start.sh chain)     │
└─────────────────────────────────────────────────────────────────────┘
```

### Boot sequence (what runs, in order)

The base image's `CMD` is **`/start.sh`** (from `runpod/containers`), run under its
`tini` entrypoint. On boot it:

1. `service nginx start` — reads our `/etc/nginx/nginx.conf` (**:3000 → :3001**,
   websocket-aware, with the "starting" fallback page).
2. runs `/pre_start.sh` if present (we ship none).
3. `setup_ssh` — injects RunPod's `$PUBLIC_KEY` and starts sshd (no key, no sshd).
4. `start_jupyter` — starts JupyterLab on **:8888** if `$JUPYTER_PASSWORD` is set; otherwise our hook starts it.
5. runs **our `/post_start.sh`** — `mkdir` the volume data dirs, assert the
   Manager gate, start the ancillary services, and **launch ComfyUI from the
   baked venv**.
6. `sleep infinity` — keeps the pod alive.

So SSH + Jupyter + nginx come from the base; **our hook adds everything else**.

---

## ComfyUI launch command (the exact flags)

`/post_start.sh` launches (from `cd /opt/ComfyUI`, with the baked venv python):

```bash
/opt/ComfyUI/venv/bin/python main.py \
  --listen 0.0.0.0 --port 3001 \
  --enable-manager \
  --use-pytorch-cross-attention \
  --user-directory   /workspace/user \
  --input-directory  /workspace/input \
  --output-directory /workspace/output \
  --database-url sqlite:////opt/ComfyUI/user/comfyui.db \
  --extra-model-paths-config /opt/ComfyUI/extra_model_paths.yaml
```

* **`--user-directory /workspace/user`** — workflows, ComfyUI settings, AND the
  Manager config (see [Manager gate](#manager-remote-install-gate)) live on the
  volume.
* **`--input-directory` / `--output-directory`** — inputs and generated images on
  the volume.
* **`--models-directory /workspace/models`** — makes ComfyUI's
  `folder_paths.models_dir` the persistent volume root. This is required for
  ComfyUI-Manager's explicit relative `save_path` values; `is_default` only
  changes the ordering of category search paths.
* **`--database-url`** — keeps ComfyUI's sqlite index on the container's local
  disk. ComfyUI's default is now `<user-directory>/comfyui.db`, which would put it
  on the network volume, where sqlite locking is unreliable and a second pod on the
  same volume could not open it.
* **`--extra-model-paths-config`** — points every model category at
  `/workspace/models` (see below). MODELS persist on the volume.
* **We deliberately do NOT use `--base-directory`.** It would relocate
  `custom_nodes` (and temp) onto the volume too — but we want `custom_nodes` to
  stay **in the image**. The per-dir flags, explicit `--models-directory`, and
  `extra_model_paths.yaml` give us exactly the split we want (data on the
  volume, software in the image).

> **Flag verification.** These flag names were verified against ComfyUI `v0.49.3`
> (`comfy/cli_args.py`): `--user-directory`, `--models-directory`,
> `--input-directory`, `--output-directory`, `--base-directory`, and
> `--extra-model-paths-config` all
> exist with these exact spellings, and `--base-directory`'s own help text states
> it sets the base for "models, custom_nodes, input, output, temp, and user
> directories" — confirming why we avoid it. **Assumption to confirm at build:**
> the *pinned* `COMFYUI_REF` you bake actually ships these flags (they are present
> in the baked `v0.49.3`; another ref may not have them). Run
> `"/opt/ComfyUI/venv/bin/python" /opt/ComfyUI/main.py --help` in the built image
> to confirm before publishing.

---

## Model paths (`extra_model_paths.yaml`)

`extra_model_paths.yaml` is baked at `/opt/ComfyUI/extra_model_paths.yaml` and
loaded via `--extra-model-paths-config`. It maps every model category **this
image knows about** to a subfolder under `/workspace/models`, with
`is_default: true` so the volume is the **primary** (download) location — i.e.
Manager's install-model writes there and the files persist.

```yaml
comfyui_mcp_volume:
    base_path: /workspace
    is_default: true            # insert these paths at the FRONT → default target

    checkpoints: models/checkpoints/
    configs: models/configs/
    loras: models/loras/
    vae: models/vae/
    text_encoders: |            # ComfyUI key "text_encoders" (a.k.a. CLIP)
        models/text_encoders/
        models/clip/
    diffusion_models: |         # a.k.a. UNet
        models/diffusion_models/
        models/unet/
    clip_vision: models/clip_vision/
    style_models: models/style_models/
    embeddings: models/embeddings/
    diffusers: models/diffusers/
    vae_approx: models/vae_approx/
    controlnet: |
        models/controlnet/
        models/t2i_adapter/
    gligen: models/gligen/
    upscale_models: models/upscale_models/
    latent_upscale_models: models/latent_upscale_models/
    hypernetworks: models/hypernetworks/
    photomaker: models/photomaker/
    classifiers: models/classifiers/
    model_patches: models/model_patches/
    audio_encoders: models/audio_encoders/
    background_removal: models/background_removal/
    frame_interpolation: models/frame_interpolation/
    geometry_estimation: models/geometry_estimation/
    optical_flow: models/optical_flow/
    detection: models/detection/

    # registered by the node packs themselves, not by ComfyUI core:
    ultralytics: models/ultralytics/          # Impact Subpack
    ultralytics_bbox: models/ultralytics/bbox/
    ultralytics_segm: models/ultralytics/segm/
    sams: models/sams/                       # Impact Pack (SAMLoader)
```

Notes:

* **`is_default: true`** keeps the volume category paths first for lookup. ComfyUI's
  `add_model_folder_path(..., is_default=True)` **inserts** the path at the front
  of each category's list, so `/workspace/models/<cat>` is preferred for lookup.
  The launch's explicit `--models-directory /workspace/models` is the separate
  guarantee that Manager's explicit relative `save_path` writes also land on the
  volume; `is_default` alone cannot change `folder_paths.models_dir`.
* **No `custom_nodes:` key** — on purpose. Mapping `custom_nodes` to the volume
  would break the fast-restart contract.
* `base_path: /workspace` with `models/...` relative subpaths mirrors ComfyUI's
  own `extra_model_paths.yaml.example` convention.
* The category **keys** match ComfyUI's `folder_names_and_paths` keys (verified
  against `master`'s `folder_paths.py`). The category list mirrors the example's
  full set; harmless if a future ComfyUI renames one.
* **Custom node packs register their own categories, and those are NOT in ComfyUI's
  example.** A category absent from this file has no `/workspace` entry at all, so
  `/opt/ComfyUI/models/<cat>` stays its only path and downloads land on the ephemeral
  image layer - no error, just gone after the next rebuild (#2302). Adding the key is
  sufficient and order-independent: packs register via a helper that calls
  `add_model_folder_path` **without** `is_default`, i.e. it appends behind whatever this
  file already put at the front. Impact Pack also registers `onnx` (read from its
  source, deliberately left out of #2302's fix as it is a deprecated provider);
  `insightface`, `facerestore_models` and `rembg` are the same shape but have NOT
  been audited — do that before adding them.
* `/post_start.sh` pre-creates the matching subfolders under `/workspace/models`
  so they exist on a cold volume.
* **This file does not reach a node pack's OWN installer.** It adds *search* paths;
  it does not move `folder_paths.models_dir`, which is what Impact Pack's and Impact
  Subpack's `install.py` derive their download directory from (Subpack has no
  `folder_paths` fallback at all). So `post_start.sh` also exports
  `COMFYUI_MODEL_PATH=/workspace/models` before launching ComfyUI - pack installers
  read that first, and Manager runs them as children of the ComfyUI process, so they
  inherit it. Without it, installing Impact Subpack drops `face_yolov8m.pt` into
  `/opt/ComfyUI/models/ultralytics/bbox` and Impact Pack drops `sam_vit_b_01ec64.pth`
  into `/opt/ComfyUI/models/sams`, both on the ephemeral layer. ComfyUI core never
  reads `COMFYUI_MODEL_PATH`, so this redirects only the packs' installers.

### Warm model volume (skip the cold HF pull)

A **fresh** network volume has an empty `models/` tree — the first time the
agent (or you) needs a checkpoint, it's a cold download from HuggingFace, which
can be tens of GB and the slowest part of getting a new pod usable.

The fix is the same idea as the image itself: **build once, reuse many times.**

1. **Build a seed volume once.** Spin up a pod with this image + a network
   volume, download the checkpoints/LoRAs/VAEs you use most (the exact same
   files the [installer packs](../../packs) already fetch — `packs/*/install-runpod.sh`
   lists the HF URLs per pack) into that volume's `models/<category>/` tree
   matching the layout in `extra_model_paths.yaml` above, then stop the pod.
   That volume is now your **warm seed** — keep it around, don't delete it.
2. **Reuse it for new pods**, by whichever mechanism your RunPod plan supports:
   - **Volume snapshot/clone** (if available on your account) — instantly fork
     a new volume from the seed's current contents instead of attaching the
     same volume serially.
   - **Attach the seed volume directly** to a new pod deployment (stop any pod
     currently using it first) — simplest, but one pod at a time.
   - **A shared object store + boot-time sync** — the most portable option, and
     the only one that supports many pods pulling concurrently: keep the seed
     models in an S3-compatible bucket (RunPod's own network storage, or any
     S3-compatible provider) and add an `rclone sync` (or `aws s3 sync`) step to
     `post_start.sh` before the model-subfolder `mkdir -p` block, pulling only
     what's missing on that pod's volume. This also composes cleanly with
     `PANEL_AUTO_UPDATE` above — both are "pull what's missing/changed at boot,
     skip what's already there" patterns.

None of this requires a new mechanism in the image itself — `extra_model_paths.yaml`
already treats `/workspace/models` as the single source of truth regardless of
*how* files got there, so a warm volume (or a boot-time sync into one) is
transparent to ComfyUI and the agent.

---

## Manager (remote-install gate)

* **Manager v2 (pip), gated by `--enable-manager`.** `comfyui_manager==4.6`
  exposes `/v2/manager/queue/task` (the API comfyui-mcp talks to). The classic
  `custom_nodes/ComfyUI-Manager` checkout **conflicts** with it and is removed.
* **Where the config lives.** With `--user-directory /workspace/user`,
  `comfyui_manager` reads its `config.ini` from **under the user dir** — verified
  against the Manager source (`manager_migration.get_manager_path(user_dir)`):
  * new ComfyUI (System User API): `…/user/__manager/config.ini`
  * older ComfyUI: `…/user/default/ComfyUI-Manager/config.ini`

  Because that's on the **volume**, the gate persists. `/post_start.sh` writes/re-
  asserts **both** locations on every boot (idempotent), so it's correct on either
  Manager build.
* **Gate values** (`config.ini`):

  | Key | Value | Why |
  |-----|-------|-----|
  | `network_mode` | `personal_cloud` | required — the `/v2` install gate only allows remote installs in this mode |
  | `security_level` | `normal-` | safe default; set `weak` (env `COMFY_SECURITY_LEVEL=weak`) for no guardrails, trusted pods only |

* **The list of node packs comes with the image.** Manager loads the registry's list
  at every start, which takes a few minutes. A new volume starts with the image's copy,
  so installing a pack by its name works right away. The log says when the current list
  is loading and when it is ready.

### When Manager refuses a "flagged" node pack

The Comfy Registry marks some pack versions as **flagged**. Manager 4.7 (which the
pod updates to at boot) refuses to install a flagged version here, because ComfyUI
listens on a non-loopback address. `COMFY_SECURITY_LEVEL=weak` does not change that.
Popular packs are affected too, so installing `latest` can fail with "This action is
not allowed by the current security configuration". The image leaves this check on.
You can:

* **Install a version that isn't flagged**, if the pack's registry page lists one.
* **Allow one pack you trust**: add its registry ID (e.g. `comfyui-kjnodes`), one per
  line, to `/workspace/user/__manager/nodepack-whitelist.list`. No restart needed.
  All flagged versions of that pack are then allowed, including future ones.
* **Allow every flagged pack**: set `allow_flagged_nodepack_install = true` under
  `[default]` in `/workspace/user/__manager/config.ini`, then restart the pod. This
  removes the check for all packs, so a malicious one could be installed.

A node pack runs its code with full access to the pod, your volume and any tokens in
its environment. Read why a version was flagged before you allow it. Installing
`nightly` pulls the pack's git code, which this check does not cover, so it is not a
safer route.

---

## ComfyUI / torch specifics

* **cu130 torch, no xformers.** ComfyUI requires cu130 or newer on NVIDIA 20-series
  and up. The venv gets `torch 2.14.1`, `torchvision 0.29.1` and `torchaudio 2.11.0`
  from `https://download.pytorch.org/whl/cu130`. torchaudio 2.11 is its last feature
  release and supports every later torch; ComfyUI itself no longer imports it, but
  some audio/video nodes do. xformers and SageAttention are **omitted**, so ComfyUI
  launches with `--use-pytorch-cross-attention` (PyTorch SDPA).
* **Caches are ephemeral (in the container), by design.** We do **not** redirect
  HF/pip/torch/npm caches to `/workspace`. Model downloads via Manager go to
  `/workspace/models` and persist — that's the only persistence we need. (First
  use after a restart may re-download small ancillary files into the ephemeral
  cache; the big model weights stay on the volume.)

---

## Services (replicating the aitrepreneur set)

| Service | Port | Source | Notes |
|---------|------|--------|-------|
| **nginx** | **3000** (→ ComfyUI 3001) | our `nginx.conf` | websocket-aware; "starting" fallback page |
| **ComfyUI** | 3001 (internal) | baked image venv | launched from `/opt/ComfyUI`; see [launch flags](#comfyui-launch-command-the-exact-flags) |
| **sshd** | 22 | base | RunPod `$PUBLIC_KEY` injection |
| **JupyterLab** | 8888 | base | login: this pod's password (see below) |
| **code-server** | 8081 (→ 8080) | installed at build | login: this pod's password; best-effort |
| **File Browser** | 8083 (→ 8082) | installed at build | login: `admin` and this pod's password; best-effort |
| **app-manager** | 8001 (→ 8000) | COPY from donor | Node app; best-effort (needs `node`) |
| **runpod-uploader** | — | COPY from donor | file uploader; best-effort |
| **croc** | — | COPY from donor | on-demand P2P transfer |
| **cron** | — | apt | best-effort |
| **idle shutdown** | 3000 (`/comfyui-mcp/idle-stop`) | `idle_watch.py` + `pod_stop.sh` | on by default on every pod; see below |
| **dead-man watchdog** | 8189 (heartbeat) | `deadman_server.py` + `deadman_watch.sh` | see below |

All ancillary services are launched **best-effort** — if a binary is absent (e.g.
you dropped the donor COPYs) the entrypoint logs `skip` and carries on, so the
image still boots ComfyUI fine.

### Passwords

Each pod now gets its own passwords for JupyterLab, code-server and File Browser. To
see them, open the pod's terminal (web terminal or SSH) and run:

```bash
pod-passwords
```

They are made at the first start and kept in `/workspace/.comfyui-mcp`, so they stay
the same after a restart. To choose your own, set `JUPYTER_PASSWORD`,
`CODE_SERVER_PASSWORD` or `FILEBROWSER_PASSWORD` on the pod. The pod log never shows them.

ComfyUI on port 3000 has no login. **Treat the pod's address like a password.**

### Idle shutdown

A pod **stops itself after 10 minutes without activity**, however it was started.
It is stopped, never deleted: `/workspace` survives.

> A stopped pod still pays for its storage, and when you start it again a GPU may
> not be available.

| `IDLE_STOP_MINUTES` on the pod | Effect |
|---|---|
| not set | 10 minutes |
| a number | that many minutes |
| `0` | off: the pod runs, and bills, until you stop it |

RunPod applies a changed variable when the pod restarts. To change it on a running
pod, until the next restart, use the pod's terminal:

```bash
idle-stop status     # time left, and what is keeping the pod busy
idle-stop keep       # start the clock again
idle-stop set 180    # 3 hours; 0 = off
```

**What keeps the pod running**

- a job running or queued in ComfyUI, or one that has just run
- ComfyUI Manager installs, aria2 model downloads, and `pip`, `git`, `wget` and similar tools
- any network transfer above about 100 KB/s, in either direction, by any program
- the GPU at 5% or more, for example training
- typing in any terminal: SSH, web, Jupyter or tmux
- a running notebook cell, or a file saved in Jupyter or code-server
- any other program using a tenth of a CPU core or more, also after you log out
- prompts, uploads, saves and installs sent through the pod's web pages
- **mouse, keyboard, wheel or touch input in the ComfyUI page**, so also moving nodes
  without saving and typing to the agent
- **the agent working in the ComfyUI page**: a turn in the Agent Panel, or changes on the canvas
- the pod still starting

**What does not**

- an open browser tab, an open terminal nobody types in, and the app being connected
- editing over desktop VS Code Remote without using a terminal
- a transfer slower than 100 KB/s made by a program that is not a known download tool

If you work that way, raise the limit or run `idle-stop keep`.

Three minutes before the stop (halfway through, for limits under 6 minutes) the
ComfyUI page shows a message with a "Keep it running" button, and the pod log says it
too. Any input in the page cancels the stop. All checks run once more immediately before the stop.
While the ComfyUI tab is in the background, its title shows the countdown instead, and
switching back to the tab counts as use; a tab that just stays visible does not.
A program that switches tabs by itself, or a screen that wakes up with the ComfyUI tab
in front, counts as use too, so the pod can stay on longer than you expect.
With a limit under 5 minutes, the pod can stop while an agent works in a background
tab, because browsers slow such tabs down.

If a check cannot be read, the pod stops 2 hours after the last use that the other
checks see, with the same message before the stop. The log says at once which check it
is, repeats it every hour, and gives it as the reason for the stop. The
pod stays on only if it can read neither its jobs and downloads nor all of GPU, network
and processor; `pod.json` then says so under `problem`.
With `IDLE_STOP_MINUTES=0` none of this stops the pod.

If the stop itself fails, the pod stays on and still costs money. The log and
`pod.json` (`stop_failed`) say so, and the pod tries again every 5 minutes.

The input is reported by a small script in the ComfyUI page (`idle_page.js`), at most
once a minute, without saying what was typed or clicked. It does not need the Agent
Panel. If someone opens ComfyUI and the script does not load, that is a check that
cannot be read: the pod stops after 2 hours without other activity, even while that
page is connected. The page itself cannot show the message then, but the log does.
Save your workflow before you leave the pod alone.

**Don't rely on the automatic stop alone to protect your money:** if the pod cannot tell
whether it is in use, it stays on and keeps costing money. It says so in its log every
hour, so look at the pod in RunPod now and then, and stop it there when you are done.

For the panel and the app, on the pod's normal `:3000` address:

| Request | Answer |
|---|---|
| `GET /comfyui-mcp/pod.json` | `idle_stop` with `minutes` (0 = never), `idle_seconds`, `armed`, `state`, `seconds_left`, `warning`, `warning_seconds`, `stops_after_minutes` (the limit that applies now; null = it does not stop itself), `problem`. |
| `POST /comfyui-mcp/in-use` | Sent by the page; starts the clock again. Needs the header `x-cmcp-in-use: input` or `agent`. |
| `GET /comfyui-mcp/idle-stop` | `state`, `minutes_left`, `warning`, `idle_stop_minutes`. No token needed; with one it adds `busy_with` and `failed_checks`. |
| `POST /comfyui-mcp/idle-stop/keep-running` | Starts the clock again. Needs `Authorization: Bearer <token>`. |

The token is the pod's `DEADMAN_TOKEN` when the app created the pod, and otherwise a
random one made at every start (`/var/lib/comfyui-mcp/idle-stop-token`, root only). No
address can stop the pod. Any use of ComfyUI counts as activity.

The app has its own idle stop while it is connected to a pod (`RUNPOD_IDLE_STOP_MINUTES`,
15 minutes). App versions that read `pod.json` leave the stop to the pod. Older versions
do not know this setting and still stop the pod after 15 minutes, even with
`IDLE_STOP_MINUTES=0`.

Lines in the pod log for its owner look like `[comfyui-mcp/pod] <stage>: <text>`, with the
stages `starting`, `launching`, `ready`, `download`, `setting`, `idle`, `warning`,
`active`, `stopping`, `stop_failed`, `passwords` and `problem`. The app reads them, so
keep the prefix and the stage names.

### Dead-man switch (#269)

Pods **created via `runpod` / `action: "create"`** carry a billing dead-man switch. The
in-process idle auto-stop dies with the orchestrator (crash / closed laptop);
without a pod-side guard the pod would bill forever. So:

- `deadman_server.py` (:8189, token-gated) receives the orchestrator's
  heartbeats (one per watch poll) and refreshes a beat file;
- `deadman_watch.sh` stops the pod **itself** (`pod_stop.sh`: GraphQL `podStop` — stop, never
  terminate, so `/workspace` survives) when the beats stop: 20 min without a
  beat once managed, or 45 min after boot with no heartbeat at all
  (`DEADMAN_BEAT_GRACE_S` / `DEADMAN_BOOT_GRACE_S`);
- it **never stops a pod set to `IDLE_STOP_MINUTES=0`, nor one whose own idle shutdown
  works**. It acts only when that one is gone, and then checks first whether the pod is
  in use. A check that is merely broken holds it for at most 2 hours
  (`DEADMAN_UNKNOWN_HOLD_S`).

The stop is authorized by the **pod-scoped `RUNPOD_API_KEY` RunPod auto-injects
into every pod** — the owner's account-wide key never leaves the orchestrator.
Arming is signaled by the pod env carrying `DEADMAN_TOKEN` (injected by the
`create` action; a sha256 of key + unique deploy name, authorizes
heartbeats **only** — it is not an API key and cannot stop the pod).
Console-deployed pods have no token, so their watchdog stays inert. Opt out of
arming with `deadman:false` / `RUNPOD_DEADMAN=0` at create, or
`DEADMAN_DISABLE=1` as a pod env.

---

## Topology: where the agent runs

```
  YOUR LAPTOP                                   RUNPOD POD (this image)
  ┌───────────────────────────┐                ┌───────────────────────────────────┐
  │ npx comfyui-mcp connect …  │  HTTP/WS  ───▶ │ nginx :3000 ─▶ ComfyUI :3001        │
  │  └─ panel orchestrator     │                │   ├─ Manager v2 (--enable-manager) │
  │     (Claude/Codex Agent SDK│ ◀───  events   │   └─ Agent Panel (sidebar)         │
  │      on YOUR subscription) │                │ + sshd / jupyter / code-server     │
  └───────────────────────────┘                └───────────────────────────────────┘
```

The **panel orchestrator** (the autonomous agent loop, on your Claude **or**
ChatGPT subscription — no API key) runs **on your machine**, not the pod. The pod
only serves ComfyUI + Manager + the panel UI. That's why **Node.js for the agent,
the Agent SDK and any LLM client are intentionally absent** — they'd burn pod
GPU-hours for nothing.

---

## Deploy on RunPod

Create a **Pod template** (or fill these on a one-off GPU pod):

| Template field | Value |
|----------------|-------|
| **Container image** | `<your-registry>/comfyui-mcp-runpod:<tag>` (after build & push) |
| **Container disk** | 50 GB (the image is 29.6 GB unpacked: the baked ComfyUI + venv + cu130 torch + any runtime-installed nodes/caches, which are ephemeral) |
| **Volume disk** | e.g. 100 GB+ (your **models + workflows + I/O** live here; size for your models) |
| **Volume mount path** | **`/workspace`** |
| **Expose HTTP ports** | **`3000`** (nginx → ComfyUI). Optionally `8081` (code-server), `8001` (app-manager), `8888` (Jupyter). |
| **Expose TCP ports** | `22` (SSH) |
| **GPU** | RTX 20-series or newer, including RTX 5090 / Blackwell |
| **Host driver** | >= 580 (CUDA 13.0) — pick CUDA 13.0 or newer in the deploy screen's CUDA filter. The entrypoint preflights this (`MIN_DRIVER`) and holds the pod open with a clear message instead of crash-looping. |

**Environment variables** (Pod → Environment):

| Env | Default | Purpose |
|-----|---------|---------|
| `JUPYTER_PASSWORD`, `CODE_SERVER_PASSWORD`, `FILEBROWSER_PASSWORD` | *(unset)* | your own password for that tool; otherwise the pod makes one (`pod-passwords` shows it) |
| `IDLE_STOP_MINUTES` | `10` | stop the pod after this many minutes without use; `0` = never |
| `PUBLIC_KEY` | *(RunPod injects)* | SSH public key (base behavior) |
| `COMFY_SECURITY_LEVEL` | `weak` | Manager security level — `weak` lets the agent install nodes from git URLs (single-user pod); set `normal-` to restore Manager's guardrails |
| `COMFY_NETWORK_MODE` | `personal_cloud` | must stay `personal_cloud` for remote installs |
| `COMFY_AUTOUPDATE_MANAGER` | `1` | fast-forward `comfyui_manager` (pip) at boot: `1` = latest stable release, `nightly` = ComfyUI-Manager git main, `0` = keep the baked pin. The venv is ephemeral, so this is the only Manager fix that survives a restart short of a new image. Best-effort (180s cap), never blocks boot. |
| `COMFY_EXTRA_ARGS` | *(empty)* | extra ComfyUI flags appended verbatim by the entrypoint |
| `COMFY_HOME` | `/opt/ComfyUI` | baked ComfyUI path (rarely overridden) |
| `WORKSPACE` | `/workspace` | network-volume mount (rarely overridden) |
| `PANEL_AUTO_UPDATE` | `1` | fast-forward the Agent Panel to its latest release on every boot (in the image's own copy, before it goes onto the volume and ComfyUI launches) — reaches pods without a new image build. Automatically a no-op on a `PANEL_REF`-pinned build (detached HEAD). Set `0` to disable. If the check fails or is switched off, a newer version on the volume stays. Packs you changed yourself (files changed, added or committed, or your own fork) are not updated; the log names the reason. To update one by hand, move its folder out of `custom_nodes` and restart the pod: the start then installs the current version. A pack you only updated, for example through ComfyUI-Manager, is still updated. If the panel is already on the volume in another folder, the image's copy is not added. |
| `HF_TOKEN` (or `HUGGINGFACE_TOKEN`) | *(unset)* | HuggingFace token for gated model downloads (exported to ComfyUI + Manager) |
| `ARIA2_DISABLE` | `0` | set `1` to skip the aria2 download sidecar (Manager then uses its slow built-in downloader) |
| `ARIA2_RPC_PORT` | `6800` | loopback port for the aria2 RPC daemon |
| `ARIA2_RPC_SECRET` | *(random per boot)* | RPC secret for the aria2 daemon (auto-generated; set only if you need a fixed one) |
| `HF_HUB_ENABLE_HF_TRANSFER` | `1` (set at boot) | Rust parallel downloader for `huggingface_hub` fetches. **Set `0` as the FIRST troubleshooting step if an HF download fails** — hf_transfer trades resume robustness/proxy support for speed |
| `HF_XET_HIGH_PERFORMANCE` | `1` (set at boot) | high-performance mode for Xet-backed HF repos (newer hub versions) |

### Fast model downloads (aria2 sidecar)

ComfyUI-Manager's built-in model downloader is single-stream with tiny chunks
and collapses to **<1–4 MB/s** against the MooseFS network volume — a 13 GB
model then takes hours, and because Manager's install queue is serial,
everything behind it looks wedged ("downloads don't work"). Measured on a live
pod (2026-07-07): Manager at 792 kB/s while `curl` on the same pod pulled the
same HuggingFace file at 15–80 MB/s and wrote the volume at 60–300 MB/s.

The image therefore bakes **aria2** and runs a loopback, secret-gated RPC
daemon at boot (post_start §4.4), hardened per review:

- **Supervised**: aria2c runs under a respawn loop — a crashed daemon would
  otherwise leave Manager hard-failing with *no* fallback (Manager commits to
  the aria2 path at import time).
- **Readiness-probed**: `COMFYUI_MANAGER_ARIA2_SERVER`/`SECRET` are exported
  only after a real `aria2.getVersion` RPC answers (daemonizing successfully
  says nothing about the listener). On probe failure the sidecar is torn down
  and Manager keeps its built-in downloader.
- **Same paths**: `COMFYUI_MANAGER_ARIA2_SAME_PATHS=true` is exported with them.
  Without it Manager 4.6+ rewrites a custom-node download to `/custom_nodes`, and
  the install fails.
- **`/models` → `/workspace/models` symlink**: Manager's aria2 path joins
  *relative* model dirs onto `/models` — without the link an edge case would
  write models onto the ephemeral container fs and lose them on restart.
- The RPC secret lives in a `0600` conf file (not the process cmdline) and is
  length-checked; the live server+secret are written to
  `/var/lib/comfyui-mcp/aria2-rpc.env` (root-only) so `test_image.sh` and a
  debugging human can make a real RPC call.

Note Manager's aria2 path (like its built-in one) does not attach `HF_TOKEN`
to download requests — gated-model fetches need a token-authenticated URL
either way.

aria2 only covers Manager's install-model route. The **other** fetch path —
custom nodes (Impact, WAS, …) and ComfyUI internals downloading via
`huggingface_hub` — is accelerated separately: the image bakes `hf_transfer`
(HF's Rust parallel downloader) + `hf_xet`, and boot defaults
`HF_HUB_ENABLE_HF_TRANSFER=1` + `HF_XET_HIGH_PERFORMANCE=1` **only after
verifying `hf_transfer` imports** (with the flag set and the package missing,
`huggingface_hub` raises at download time — the integrity gate asserts the
import for the same reason). Both are plain pod env opt-outs (`=0`); flip
`HF_HUB_ENABLE_HF_TRANSFER=0` first when debugging a failing HF download.

> **Model storage**
> A fresh volume starts with empty model folders. Boot preserves weights you
> already have on the volume. The image ships without a checkpoint.

The first boot can take several minutes on a slow volume while it copies
the image's node packs. A warm restart copies only files that changed.
The start page and the pod log show the current step.

---

## Build & push

No GPU is needed at **build** time. On a machine with Docker + BuildKit:

```bash
cd docker/runpod

docker build -t <your-registry>/comfyui-mcp-runpod:cu130 .
docker push     <your-registry>/comfyui-mcp-runpod:cu130
```

### Test before you push (post-build gate)

The build itself ends in an **integrity gate** (Dockerfile §9.5) that fails on
missing/0-byte panel files, a broken venv, or a `post_start.sh` syntax error.
The static checks also reject the former checkpoint layer directory and
model weights under the image’s model roots.
Before any registry push, run the deeper suite:

```bash
# static checks + boot tests: ComfyUI and the base services answer, nodes survive a
# redeploy, an ENOSPC-corrupted panel self-heals, and a volume made by the previous
# major stack upgrades cleanly (UPGRADE_FROM, default :1.14; pulled if absent):
./test_image.sh <image-ref>

# static checks only (~seconds):
./test_image.sh <image-ref> --static
```

### Release the official image

Releases are staged: each stage runs on its own and refuses to start until the one
before it has passed. `push` and `latest` need a Docker Hub login; `pod-test`,
`template` and `rollback` need the RunPod key but no Docker.

For full and idle GPU tests, set two secrets in the test runner environment.
Use `RUNPOD_TEST_CHECKPOINT_URL` for a temporary, direct HTTPS link to a private
SDXL-compatible safetensors checkpoint and `RUNPOD_TEST_CHECKPOINT_SHA256` for
its expected SHA-256 digest. The URL must allow repeated requests during the
test, including the throttled transfer in the idle test. RunPod receives it
through the test pod's exec API. The test stages the file on that pod's own
volume, verifies the digest before loading it and deletes the volume with the
pod. Using `--keep` retains the test volume until cleanup. Plans, page-only
checks, small-disk tests and the live template test run without these secrets.
The optional `--test template` check starts a paid pod using the live template
and verifies the panel, passwords and idle shutdown. It never queues a render
and produces no release receipt.

Use an unused image tag. The example below uses `1.18` for the new build.
Set `TEMPLATE_ID` and `TEMPLATE_NAME` for the target template and use the
same CUDA list for both paid GPU tests and deployment. The idle test needs
[Playwright](../../scripts/runpod-template/commands.md). Each test deletes
its pod afterwards.

```bash
set -e
TAG=1.18
CUDA=13.0,13.1,13.2,13.3,13.4,13.5,13.6,13.7,13.8,13.9
node scripts/runpod-release.mjs build "$TAG"
node scripts/runpod-release.mjs push "$TAG"
node scripts/runpod-release.mjs pod-test "$TAG" --test full --cuda-versions "$CUDA"
node scripts/runpod-release.mjs pod-test "$TAG" --test idle --cuda-versions "$CUDA"
node scripts/runpod-release.mjs latest "$TAG"
node scripts/runpod-release.mjs template "$TAG" --template-id "${TEMPLATE_ID:?}" --name "${TEMPLATE_NAME:?}" --cuda-versions "$CUDA"
```

To restore the previous template, run `node scripts/runpod-release.mjs rollback <file>`
with the rollback file printed during deployment.

To push an image built by hand under another tag, use `push <X.Y> --image <ref>`.
`push` calls `deploy-dockerhub.sh`, which refuses a tag that already exists, runs
the full `test_image.sh` suite, and then checks what the registry serves. The pod
test reads the versions it expects from `COMFYUI_REF`, `TORCH_SPEC` and
`TORCH_INDEX_URL` in the Dockerfile, so keep those pinned. The script's header
documents every stage and option.

> **Pin the RunPod template to the tested version tag.**
> RunPod hosts cache images per-tag — a template on `:latest` can silently
> serve a stale build from a host's cache; a fresh version tag can't. The
> `template` stage does this for you.

Override pins as needed:

```bash
docker build \
  --build-arg BASE_IMAGE=runpod/base:3.1.1-cuda1300-ubuntu2404 \
  --build-arg COMFYUI_REF=v0.49.3 \
  --build-arg COMFYUI_MANAGER_VERSION=4.6 \
  --build-arg PANEL_REF=<tag-or-branch> \
  -t <your-registry>/comfyui-mcp-runpod:cu130 .
```

### The 63 GB donor pull (and how to drop it)

`STAGE A` (`runpod-donor`) pulls `aitrepreneur/comfyui:2.3.5` (~63 GB) **at build
time** purely to copy out `runpod-uploader`, `croc` and `/app-manager`. It does
**not** ship in the final image, but it is a heavy one-time pull on your build
host — and won't fit on a disk-constrained CI runner. If you don't need those
extras:

```bash
docker build --build-arg INCLUDE_RUNPOD_EXTRAS=0 \
  -t <your-registry>/comfyui-mcp-runpod:cu130-lean .
```

BuildKit only builds a stage the final target's dependency graph actually
reaches, so `INCLUDE_RUNPOD_EXTRAS=0` skips the donor pull **entirely** — not
just its `COPY` (see `runpod-extras-0`/`runpod-extras-1` in the Dockerfile). The entrypoint
already treats `runpod-uploader`/`croc`/`app-manager` as best-effort and skips
them cleanly when absent; `croc` can instead be installed from its official
release if you want it back without the donor pull.

### Image size note

Because the software is baked, the image is larger than the old volume-seed design —
that's the deliberate fast-restart tradeoff. The base is `runpod/base`, not
`runpod/pytorch`, so the venv's torch is the only copy in the image.

> **First build on a new base tag?** Watch for: (a) the base's
> `/start.sh` actually invokes `/post_start.sh` (it does in `runpod/containers`,
> but confirm for your exact tag); (b) `main.py --help` lists `--user-directory`,
> `--input-directory`, `--output-directory`, `--extra-model-paths-config`,
> `--enable-manager`, `--use-pytorch-cross-attention` for your pinned
> `COMFYUI_REF`; (c) `comfyui_manager` reads the gate from the volume user
> dir (`user/__manager/config.ini` or `user/default/ComfyUI-Manager/config.ini`);
> (d) Manager install-model writes to `/workspace/models/<cat>` (i.e. `is_default`
> took effect); (e) the donor paths `/usr/local/bin/runpod-uploader`,
> `/usr/local/bin/croc`, `/app-manager` exist. Then deploy and verify a real
> stop/start is fast.

---

## The one-command local connect

Once the pod is up and you have its proxy URL, on your laptop:

```bash
npx -y comfyui-mcp@latest connect https://<pod-id>-3000.proxy.runpod.net
```

This starts the comfyui-mcp panel orchestrator pointed at the pod. Because the pod
page is served over `https://`, `connect` automatically opens a secure, token-gated
**`wss://` tunnel** (via Cloudflare) to the agent bridge on your machine and hands
the pod's panel that URL — so the HTTPS page reaches your local agent with **no
browser prompt, in any browser** (a secure page can't open a plain `ws://` socket
to your box). Then open the pod's ComfyUI, open the **Agent Panel**, enable the
click **Connect**. (Add **`--insecure-bridge`**
to force the plain `ws://127.0.0.1:9199` loopback instead — e.g. when you reach the
pod via an SSH port-forward.)

If you're on a build that predates the `connect` subcommand, the equivalents are:

```bash
# remote ComfyUI as an MCP server (for Claude Code / Desktop):
npx -y comfyui-mcp --comfyui-url https://<pod-id>-3000.proxy.runpod.net
# panel orchestrator (drives the sidebar agent):
COMFYUI_URL=https://<pod-id>-3000.proxy.runpod.net npx -y comfyui-mcp --panel-orchestrator
```

If the pod sits behind auth, set `COMFYUI_AUTH_TOKEN` (+ `COMFYUI_AUTH_HEADER` /
`COMFYUI_AUTH_SCHEME`) on the local command.

---

## Owner confirmations needed

Draft pins/assumptions — confirm before building/publishing:

1. **Base tag** — `runpod/base:3.1.1-cuda1300-ubuntu2404` (on Docker Hub
   2026-12-22). Confirm it's still the one you want at build.
2. **Base `/start.sh` hook** — confirm your exact base tag's `/start.sh` runs
   `/post_start.sh` and `service nginx start` reads `/etc/nginx/nginx.conf`
   (true in `runpod/containers` `main`).
3. **Launch flags on the pinned ComfyUI** — `--user-directory`,
   `--input-directory`, `--output-directory`, `--extra-model-paths-config`,
   `--enable-manager`, `--use-pytorch-cross-attention`. Verified present in
   `v0.49.3`; confirm for whatever `COMFYUI_REF` you bake (`main.py --help`).
4. **`is_default` write behavior** — confirm Manager install-model actually lands
   in `/workspace/models/<cat>` (it should, since `is_default` front-inserts the
   volume paths).
5. **`comfyui_manager` config path** — reads
   `user/__manager/config.ini` (new) or `user/default/ComfyUI-Manager/config.ini`
   (older) under `--user-directory`. We write both; confirm one is honored.
6. **Donor artifact paths** — `/usr/local/bin/runpod-uploader`,
   `/usr/local/bin/croc`, `/app-manager` in `aitrepreneur/comfyui:2.3.5`.
7. **nginx port convention** — kept **3000 → 3001** (matches your `connect`
   flow). We override the base's native ComfyUI proxy block with our
   self-contained `nginx.conf`.
8. **Panel ref** — cloned from the default branch (nightly HEAD). Pin `PANEL_REF`
   for reproducible images?

---

## Files

| File | Purpose |
|------|---------|
| `Dockerfile` | Builds on `runpod/base` and gets service files from `aitrepreneur`. Installs ComfyUI, its cu130 environment, Manager v2 and initial copies of the node packs in `/opt/ComfyUI`. |
| `post_start.sh` | Creates the data folders, updates the node packs on the volume, configures Manager and starts the services and ComfyUI. |
| `test_node_packs.sh` | Checks updates and recovery on a local test volume. Requires Linux, git, rsync and python3. |
| `idle_watch.py` | Idle shutdown: stops a pod nobody uses (`IDLE_STOP_MINUTES`), serves its status, and is the `idle-stop` command. |
| `idle_page.js`, `idle_page_init.py` | The part of the idle shutdown in the ComfyUI page: reports input, shows the warning. |
| `pod_passwords.sh` | The `pod-passwords` command: makes and shows this pod's passwords. |
| `deadman_watch.sh`, `deadman_server.py` | Dead-man switch for pods the app created. |
| `pod_stop.sh` | The one place that stops the pod; used by both of the above. |
| `test_image.sh`, `test_idle_harness.py`, `test_idle_page.cjs`, `test_deadman_harness.py` | Tests; not shipped in the image. |
| `extra_model_paths.yaml` | Maps each model category to `/workspace/models/<cat>` with `is_default: true`. The boot hook links `custom_nodes` to the volume separately. |
| `nginx.conf` | Self-contained reverse proxy (`:3000 → :3001`, websocket-aware, "starting" fallback) + code-server / app-manager fronts. Installed over the base's. |
| `starting.html` | The auto-refreshing "This pod is starting…" page nginx serves until upstreams are up. `post_start.sh` writes the current step into it. |
| `config.ini` | Manager v2 gate template (`network_mode = personal_cloud`, `security_level = normal-`), copied to the volume user dir at boot. |
| `README.md` | This document. |
