# syntax=docker/dockerfile:1
#
# comfyui-mcp RunPod image — FAST RESTART, image-immutable software.
# =============================================================================
# DESIGN: optimize STOP/START speed. The ComfyUI install + its venv + Manager v2
# + the Agent Panel custom node are BAKED INTO THE IMAGE at a fixed path
# (/opt/ComfyUI) and RUN DIRECTLY FROM THERE. Nothing is seeded/synced/rsync'd
# onto the network volume at boot. A warm restart does NO install/sync/seed — it
# just `mkdir -p` the user-data dirs and launches ComfyUI from the baked venv
# (~30-60s ComfyUI init).
#
# The /workspace NETWORK VOLUME holds USER DATA (everything that must persist):
#     /workspace/user          workflows + ComfyUI settings + Manager config
#     /workspace/models        all model categories (Manager downloads land here)
#     /workspace/input         input images
#     /workspace/output        generated images
#     /workspace/custom_nodes  ALL custom nodes (symlinked from the image at boot;
#                              runtime installs SURVIVE restarts — see post_start
#                              §4.5). The image's baked nodes live in
#                              custom_nodes_seed and are refreshed onto the volume
#                              each boot; node PYTHON DEPS are re-installed into
#                              the (ephemeral) venv from /workspace/.cache/pip.
# No venv and no other caches live on the volume.
#
# MODELS the agent / Manager download persist too (they land on /workspace/models
# via extra_model_paths.yaml `is_default`).
#
# TOPOLOGY (why the image is lean): the panel ORCHESTRATOR (the autonomous agent
# loop — Claude/Codex Agent SDK, on YOUR subscription) runs on the USER's laptop,
# NOT on the pod. The pod only serves ComfyUI + Manager + the panel UI. So
# Node.js for the agent, the Agent SDK and any LLM client are deliberately ABSENT.
# See ./README.md.
#
# TESTING: a build-time integrity gate (§9.5) fails the build on empty/missing
# artifacts, and ./test_image.sh runs a deeper post-build suite (including a
# real boot cycle against a scratch volume) — run it before ANY registry push;
# ./deploy-dockerhub.sh wires it in front of the Docker Hub push.
# =============================================================================

# ---- Global ARGs (used in FROM lines; must precede the first FROM) -----------
# FINAL base. runpod/base with CUDA 13.0: python3.12, JupyterLab, nginx, sshd and
# RunPod's /start.sh chain. It ships NO torch, so the venv's torch below is the
# only copy in the image (runpod/pytorch would add a second one, ~3 GB
# compressed). Its NVIDIA_REQUIRE_CUDA is cuda>=13.0, so a host that is too old
# refuses to start the container.
ARG BASE_IMAGE=runpod/base:3.1.1-cuda1300-ubuntu2404
# STAGE A "service donor": the proven aitrepreneur template. We pull it ONLY to
# COPY a few RunPod service artifacts OUT of it (it never ships in the final
# image). NOTE: this is a ~63 GB build-time pull — see README "Build" for how to
# drop it for a faster/leaner build.
ARG RUNPOD_SRC_IMAGE=aitrepreneur/comfyui:2.3.5
# 0 skips the ~63 GB donor pull ENTIRELY (BuildKit only builds a stage the final
# target's graph actually reaches — see the runpod-extras-0/1 selector below).
# Use this for CI / small-disk build hosts; the runpod-uploader/croc/app-manager
# extras are then simply absent (the entrypoint already treats them as
# best-effort and skips them cleanly).
ARG INCLUDE_RUNPOD_EXTRAS=1
# Bake the SDXL base checkpoint (~6.9 GB) for a GPU spotcheck. Set to 0 to omit
# the baked copy entirely (the model layer is then never downloaded).
ARG BAKE_SPOTCHECK_MODEL=1

# =============================================================================
# STAGE A — runpod-donor: donor for RunPod service binaries/apps not in the lean
# base (runpod-uploader, croc, app-manager). ARG-gated exactly like the
# spotcheck-model stages below: INCLUDE_RUNPOD_EXTRAS=0 selects runpod-extras-0
# (an empty carrier), so BuildKit never reaches (or pulls) runpod-donor at all.
# =============================================================================
FROM ${RUNPOD_SRC_IMAGE} AS runpod-donor

FROM alpine:3 AS runpod-extras-0
RUN mkdir -p /extras

FROM alpine:3 AS runpod-extras-1
RUN mkdir -p /extras/usr/local/bin /extras/app-manager
COPY --from=runpod-donor /usr/local/bin/runpod-uploader /extras/usr/local/bin/runpod-uploader
COPY --from=runpod-donor /usr/local/bin/croc            /extras/usr/local/bin/croc
COPY --from=runpod-donor /app-manager/                  /extras/app-manager/

# Selector: runpod-extras = runpod-extras-0 (empty) or runpod-extras-1 (donor artifacts).
FROM runpod-extras-${INCLUDE_RUNPOD_EXTRAS} AS runpod-extras

# =============================================================================
# Spotcheck-model carrier stages — ARG-gated so the 6.9 GB download is SKIPPED
# entirely when BAKE_SPOTCHECK_MODEL=0 (BuildKit only builds the stage the final
# target depends on). alpine is a ~5 MB carrier; ADD <url> is fetched by the
# BuildKit frontend (no tools needed in the image).
# =============================================================================
FROM alpine:3 AS spotcheck-0
RUN mkdir -p /seed-models

FROM alpine:3 AS spotcheck-1
RUN mkdir -p /seed-models
# Only the SDXL base checkpoint, for a one-shot GPU smoke test. NO other models.
ADD https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/main/sd_xl_base_1.0.safetensors \
    /seed-models/sd_xl_base_1.0.safetensors

# Selector: spotcheck-src = spotcheck-0 (empty) or spotcheck-1 (with model).
FROM spotcheck-${BAKE_SPOTCHECK_MODEL} AS spotcheck-src

# =============================================================================
# FINAL STAGE — the lean runpod/base image. Inherits its tini ENTRYPOINT (which
# runs /opt/runpod/nvidia-init, then the CMD) and its /start.sh CMD, which
# brings up nginx + sshd (RunPod PUBLIC_KEY injection) + JupyterLab, then runs
# /pre_start.sh and /post_start.sh. We add /post_start.sh as our boot hook.
# =============================================================================
FROM ${BASE_IMAGE} AS final

# ---- Build-time pins (override with --build-arg; confirm in README) ----------
# ComfyUI release tag to bake. Pinned so a rebuild is reproducible; bump it per
# release. (Any ref works if it has --enable-manager, the per-dir launch flags
# --user-directory / --models-directory / --input-directory / --output-directory,
# and extra_model_paths `is_default`.)
ARG COMFYUI_REF=v0.49.3
# pip Manager v2 — exposes /v2/manager/queue/task (the API comfyui-mcp targets).
# Keep in step with manager_requirements.txt at COMFYUI_REF.
ARG COMFYUI_MANAGER_VERSION=4.6
ARG PANEL_REPO=https://github.com/artokun/comfyui-mcp-panel.git
# Optional panel tag/branch for reproducible images (empty = default branch).
ARG PANEL_REF=
# Torch pin — CUDA 13.0 (cu130), which ComfyUI requires on NVIDIA 20-series and
# up. It covers Blackwell (RTX 50xx, sm_120) and needs host driver >= 580, the
# same bar the base advertises through NVIDIA_REQUIRE_CUDA.
#
# torchaudio 2.11 is its final feature release and supports torch 2.11 and every
# later version, so it does not track torch's number. ComfyUI no longer imports
# it, but some audio/video custom nodes do.
#
# WHEEL_SAGE / WHEEL_XFORMERS are for custom builds and default EMPTY: the step
# below skips itself and post_start.sh launches with PyTorch cross-attention.
# Any wheel passed here must be built for exactly this torch and cu130.
ARG TORCH_INDEX_URL=https://download.pytorch.org/whl/cu130
ARG TORCH_SPEC="torch==2.14.1 torchvision==0.29.1 torchaudio==2.11.0"
ARG WHEEL_SAGE=
ARG WHEEL_XFORMERS=
# Host-driver floor enforced by post_start.sh's preflight (override at runtime
# with MIN_DRIVER; 0 disables). 580 == CUDA 13.0, matching the torch pin above.
ARG MIN_DRIVER_DEFAULT=580
# Fixed IMAGE path for the baked ComfyUI + its venv. RUN FROM HERE — never copied
# to the volume. Immutable software.
ARG COMFY_HOME=/opt/ComfyUI
# Baked spotcheck-model dir (NOT on the volume). The entrypoint copies the SDXL
# checkpoint from here into /workspace/models/checkpoints on first boot.
ARG SEED_MODELS=/opt/ComfyUI-seed-models
# Manager remote-install gate (required for the agent to install models/nodes).
# NOTE: COMFY_SECURITY_LEVEL's EFFECTIVE default is overridden to "weak" in the
# late runtime-ENV block (§10) — changing it there doesn't bust the expensive
# torch/ComfyUI layers the way editing this early block would.
ARG COMFY_NETWORK_MODE=personal_cloud
ARG COMFY_SECURITY_LEVEL=normal-

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONUNBUFFERED=1 \
    COMFY_HOME=${COMFY_HOME} \
    SEED_MODELS=${SEED_MODELS} \
    COMFY_NETWORK_MODE=${COMFY_NETWORK_MODE} \
    COMFY_SECURITY_LEVEL=${COMFY_SECURITY_LEVEL} \
    MIN_DRIVER_DEFAULT=${MIN_DRIVER_DEFAULT}

# -----------------------------------------------------------------------------
# 0. OS deps the lean base may not ship.
#    cron   — replicate the aitrepreneur service set
#    nodejs — runtime for the copied /app-manager Node app (:8000)
#    git/curl/ca-certificates — clone + code-server install (base usually has git)
#    (NOTE: rsync is GONE — we no longer seed/sync the volume.)
# -----------------------------------------------------------------------------
RUN apt-get update && apt-get install -y --no-install-recommends \
      git cron ca-certificates curl nodejs \
 && rm -rf /var/lib/apt/lists/*

# -----------------------------------------------------------------------------
# 1. code-server (browser VS Code). The lean runpod/base image does not ship
#    it; install the standalone build. Best-effort — a failure here must not
#    break the image (code-server is a convenience, not required by the panel).
# -----------------------------------------------------------------------------
RUN curl -fsSL https://code-server.dev/install.sh | sh \
 || echo "WARN: code-server install failed — it will be skipped at boot"

# -----------------------------------------------------------------------------
# 2. Bake ComfyUI at the fixed IMAGE path ${COMFY_HOME} (run from here forever).
# -----------------------------------------------------------------------------
RUN git clone https://github.com/comfyanonymous/ComfyUI.git "${COMFY_HOME}" \
 && cd "${COMFY_HOME}" \
 && git checkout "${COMFYUI_REF}" \
 && git --no-pager log -1 --format='ComfyUI baked at %h %ci'

# -----------------------------------------------------------------------------
# 3. Dedicated venv + pinned torch (cu130) + ComfyUI requirements + Manager v2.
#    The venv lives at ${COMFY_HOME}/venv and is invoked by absolute path. It is
#    NEVER copied to the volume — ComfyUI runs straight from the image, so import
#    is a fast local read and boot does zero sync.
# -----------------------------------------------------------------------------
ENV VENV=${COMFY_HOME}/venv
ENV VPIP=${VENV}/bin/pip
ENV VPY=${VENV}/bin/python
RUN python3 -m venv "${VENV}" \
 && "${VPY}" -m pip install --no-cache-dir --upgrade pip wheel

# Pinned torch FIRST so the requirements resolver below can't pull a different
# torch. The installed builds are recorded in torch-constraints.txt: post_start.sh
# passes it to every boot-time custom-node install, so a node that pins an older
# torch can't replace this one (§4.5c).
# shellcheck disable=SC2086
RUN "${VPIP}" install --no-cache-dir \
      ${TORCH_SPEC} --index-url "${TORCH_INDEX_URL}" \
 && "${VPIP}" freeze | grep -E '^(torch|torchvision|torchaudio)==' \
      > "${COMFY_HOME}/torch-constraints.txt" \
 && cat "${COMFY_HOME}/torch-constraints.txt" \
 && [ "$(wc -l < "${COMFY_HOME}/torch-constraints.txt")" = 3 ]

# ComfyUI runtime requirements (the torch index passed as a safety net so nothing
# re-resolves torch off PyPI).
RUN "${VPIP}" install --no-cache-dir --extra-index-url "${TORCH_INDEX_URL}" \
      -r "${COMFY_HOME}/requirements.txt"

# Manager v2 (pip). Remove any classic custom_nodes/ComfyUI-Manager checkout —
# it CONFLICTS with the pip Manager that --enable-manager turns on.
RUN "${VPIP}" install --no-cache-dir "comfyui_manager==${COMFYUI_MANAGER_VERSION}" \
 && rm -rf "${COMFY_HOME}/custom_nodes/ComfyUI-Manager" \
           "${COMFY_HOME}/custom_nodes/comfyui-manager"

# PERF wheels (custom builds only — see the ARG block above): SageAttention
# (used via --use-sage-attention) + xformers. The DEFAULT build pins neither, so
# this step is a no-op and post_start launches with PyTorch cross-attention.
# When set: uninstall any requirements-pulled xformers first (SECourses does the
# same) so the pinned wheel wins. A failure here must NOT break the image — Sage
# is a speedup, not required (post_start detects whether it actually imports).
RUN if [ -n "${WHEEL_SAGE}${WHEEL_XFORMERS}" ]; then \
      "${VPIP}" uninstall -y xformers >/dev/null 2>&1 || true; \
      "${VPIP}" install --no-cache-dir ${WHEEL_XFORMERS} ${WHEEL_SAGE} \
        || echo "WARN: perf wheels (sage/xformers) failed to install — will run without SageAttention"; \
    else \
      echo "no perf wheels pinned — PyTorch cross-attention at launch"; \
    fi

# -----------------------------------------------------------------------------
# 4. comfyui-mcp Agent Panel custom node (registry id: comfyui-agent-panel).
#    Baked into the image's custom_nodes — see the custom_nodes tradeoff above.
# -----------------------------------------------------------------------------
# Bump PANEL_CACHEBUST (e.g. to the target panel commit SHA) to force a fresh
# panel clone WITHOUT busting the expensive torch/sage layers above. `git clone
# --branch` only accepts a ref name (not a raw SHA), so pinning is done here.
ARG PANEL_CACHEBUST=7b477d55
RUN echo "panel cachebust: ${PANEL_CACHEBUST}" \
 && git clone --depth 1 ${PANEL_REF:+--branch "${PANEL_REF}"} \
      "${PANEL_REPO}" "${COMFY_HOME}/custom_nodes/comfyui-mcp-panel" \
 && if [ -f "${COMFY_HOME}/custom_nodes/comfyui-mcp-panel/requirements.txt" ]; then \
      "${VPIP}" install --no-cache-dir --extra-index-url "${TORCH_INDEX_URL}" \
        -r "${COMFY_HOME}/custom_nodes/comfyui-mcp-panel/requirements.txt"; \
    fi

# -----------------------------------------------------------------------------
# 4.1 ComfyUI-Crystools — the resources monitor (VRAM/RAM/CPU/GPU/HDD bars in
#     the ComfyUI topbar). Tiny, and exactly what you want visible on a RENTED
#     GPU: VRAM pressure at a glance without asking the agent. Seeded onto the
#     volume like every baked node; its Python deps (pynvml etc.) reinstall
#     into the venv each boot from the persistent pip cache (post_start §4.5c).
#     Pin CRYSTOOLS_REF to a tag for reproducible images (empty = default branch).
# -----------------------------------------------------------------------------
ARG CRYSTOOLS_REPO=https://github.com/crystian/ComfyUI-Crystools.git
ARG CRYSTOOLS_REF=
RUN git clone --depth 1 ${CRYSTOOLS_REF:+--branch "${CRYSTOOLS_REF}"} \
      "${CRYSTOOLS_REPO}" "${COMFY_HOME}/custom_nodes/ComfyUI-Crystools" \
 && if [ -f "${COMFY_HOME}/custom_nodes/ComfyUI-Crystools/requirements.txt" ]; then \
      "${VPIP}" install --no-cache-dir --extra-index-url "${TORCH_INDEX_URL}" \
        -r "${COMFY_HOME}/custom_nodes/ComfyUI-Crystools/requirements.txt"; \
    fi

# -----------------------------------------------------------------------------
# 5. extra_model_paths.yaml — maps EVERY model category to /workspace/models/*
#    with `is_default: true` so the volume is the PRIMARY (download) location.
#    Passed at launch via --extra-model-paths-config (see post_start.sh).
#    Deliberately NO `custom_nodes:` key — custom_nodes stay in the image.
# -----------------------------------------------------------------------------
COPY extra_model_paths.yaml ${COMFY_HOME}/extra_model_paths.yaml

# -----------------------------------------------------------------------------
# 6. Manager config TEMPLATE (remote-install gate). The RUNNING ComfyUI reads its
#    Manager config UNDER the --user-directory (which is /workspace/user), at
#    user/__manager/config.ini (new ComfyUI) or user/default/ComfyUI-Manager/
#    config.ini (older). So this baked copy is only a TEMPLATE; the entrypoint
#    writes/re-asserts it onto the volume on every boot.
# -----------------------------------------------------------------------------
COPY config.ini ${COMFY_HOME}/config.ini.seed

# -----------------------------------------------------------------------------
# 7. Spotcheck model (ARG-gated — empty dir when BAKE_SPOTCHECK_MODEL=0).
#    The entrypoint copies sd_xl_base_1.0.safetensors from here into the volume's
#    models/checkpoints on first boot if it is not already present.
# -----------------------------------------------------------------------------
COPY --from=spotcheck-src /seed-models/ ${SEED_MODELS}/

# -----------------------------------------------------------------------------
# 8. RunPod service artifacts copied OUT of the donor image (not in the lean
#    base). These let us replicate the aitrepreneur service set without
#    reinstalling them: a file uploader, croc (P2P transfer) and the app-manager
#    web app (:8000). The entrypoint launches them best-effort (skipped if
#    absent) — with INCLUDE_RUNPOD_EXTRAS=0, /extras/ is empty and this COPY is a
#    no-op, so a leaner build (or CI, where the 63 GB donor pull won't fit) is
#    just a build-arg, not a hand-edit of this file.
# -----------------------------------------------------------------------------
COPY --from=runpod-extras /extras/ /

# -----------------------------------------------------------------------------
# 9. nginx (public HTTP :3000 -> ComfyUI :3001, websocket-aware, "starting"
#    fallback) + the entrypoint hook. We ship a SELF-CONTAINED nginx.conf rather
#    than copying the donor's (no snippet/include dependencies → robust on any
#    base). The base's /start.sh runs `service nginx start` reading this file,
#    then runs /post_start.sh.
# -----------------------------------------------------------------------------
COPY nginx.conf      /etc/nginx/nginx.conf
COPY starting.html   /usr/share/nginx/html/readme.html
COPY post_start.sh   /post_start.sh
RUN chmod +x /post_start.sh

# Dead-man switch (#269) — heartbeat server + self-stop watchdog, launched by
# post_start.sh only when the pod env carries RUNPOD_API_KEY + DEADMAN_TOKEN
# (i.e. pods created via the runpod tool's create action). See deadman_watch.sh's header.
# Idle shutdown: idle_watch.py runs on EVERY RunPod pod and stops it after
# IDLE_STOP_MINUTES (default 10, 0 = off) without activity. Both use pod_stop.sh.
COPY deadman_server.py deadman_watch.sh idle_watch.py pod_stop.sh /opt/comfyui-mcp-deadman/
RUN chmod +x /opt/comfyui-mcp-deadman/deadman_watch.sh /opt/comfyui-mcp-deadman/idle_watch.py \
 && ln -s /opt/comfyui-mcp-deadman/idle_watch.py /usr/local/bin/idle-stop
# The registry's list of node packs, so that ComfyUI Manager can install a pack by
# name right after the first start. Bump NODE_LIST_DATE to fetch it again.
ARG NODE_LIST_DATE=2026-12-23
COPY fetch_node_list.py /tmp/fetch_node_list.py
RUN echo "node list of ${NODE_LIST_DATE}" \
 && python3 -I /tmp/fetch_node_list.py "${COMFYUI_REF}" /opt/comfyui-mcp-node-list \
 && rm /tmp/fetch_node_list.py
# Each pod's own passwords for JupyterLab, code-server and File Browser.
COPY --chmod=755 pod_passwords.sh /usr/local/bin/pod-passwords

# File Browser (https://filebrowser.org) — a single Go binary web file manager.
# Placed LATE so it doesn't bust the expensive torch/ComfyUI layer cache. The
# entrypoint runs it rooted at /workspace (browse/upload/download/delete), fronted
# by nginx on :8083. Best-effort install.
# PINNED release binary, NOT the project's get.sh installer — upstream deleted
# that script (404 as of 2026-07; image 1.5 silently shipped without File
# Browser because of it, #131). A pinned asset URL can't vanish out from under
# a rebuild the same way.
ARG FILEBROWSER_VERSION=v2.63.18
RUN curl -fsSL "https://github.com/filebrowser/filebrowser/releases/download/${FILEBROWSER_VERSION}/linux-amd64-filebrowser.tar.gz" \
      | tar -xz -C /usr/local/bin filebrowser \
 && chmod +x /usr/local/bin/filebrowser \
 || echo "WARN: filebrowser install failed — it will be skipped at boot"

# -----------------------------------------------------------------------------
# aria2 model-download sidecar — REQUIRED, not best-effort. ComfyUI-Manager's
# built-in model downloader (manager_downloader.py fallback via torchvision) is
# single-stream with tiny chunks and collapses to <1-4 MB/s against the pod's
# MooseFS network volume — a 13 GB model then takes HOURS and the serial Manager
# queue wedges everything behind it, which users experience as "downloads don't
# work" (field report 2026-07-07: 792 kB/s while curl on the same pod pulled the
# SAME HuggingFace file at 15-80 MB/s). Manager natively switches to an aria2
# RPC daemon when COMFYUI_MANAGER_ARIA2_SERVER is set: multi-connection,
# big-block writes, full pipe speed. post_start.sh §4.4 starts the daemon and
# exports the env. aria2p must be importable in the VENV — Manager does
# `import aria2p` at module import whenever the env var is set, so a missing
# package would crash Manager at ComfyUI startup (post_start also guards this).
# Placed LATE so it doesn't bust the torch/ComfyUI layer cache.
# -----------------------------------------------------------------------------
RUN apt-get update && apt-get install -y --no-install-recommends aria2 \
 && rm -rf /var/lib/apt/lists/* \
 && "${VPIP}" install --no-cache-dir aria2p

# hf_transfer — Rust parallel downloader for the OTHER model-fetch path: aria2
# only covers Manager's install-model; many custom nodes (Impact, WAS, …) and
# ComfyUI internals download via huggingface_hub, which stays single-stream
# unless HF_HUB_ENABLE_HF_TRANSFER=1. The flag is NOT baked as image ENV:
# post_start.sh §4.4 defaults it on ONLY after verifying hf_transfer imports
# (the hub RAISES at download time if the flag is set without the package) and
# a pod env of 0 opts out. hf_xet accelerates Xet-backed repos the same way
# (hub uses it automatically when present).
RUN "${VPIP}" install --no-cache-dir hf_transfer hf_xet

# manager_core shim — the pip-packaged Manager's aria2 download path does a
# legacy `import manager_core` (a custom_nodes-layout module that does NOT
# exist in the pip package), so EVERY install crashed with ModuleNotFoundError
# the moment COMFYUI_MANAGER_ARIA2_SERVER was set (field: image 1.8, 2026-07-08
# — Manager tasks "drained instantly", nothing landed).
#
# comfy_path MUST be "" (empty), NOT the real ComfyUI root. The only consumer,
# aria2_download_url, does:  if model_dir.startswith(core.comfy_path):
#                                model_dir = model_dir[len(core.comfy_path):]
#                            download_dir = model_dir if model_dir.startswith('/')
#                                           else os.path.join('/models', model_dir)
# With comfy_path="/opt/ComfyUI" this STRIPS the root off paths UNDER it:
# cnr_install downloads its CNR_temp_*.zip into <root>/custom_nodes, which gets
# rewritten to "/custom_nodes" — so aria2 writes the zip to a top-level
# /custom_nodes while Manager unzips from <root>/custom_nodes → FileNotFoundError
# → empty node dir (field: image 1.9, 2026-07-08, "packs installed but empty").
# Model downloads escaped only because /workspace/models isn't under the root.
# comfy_path="" makes the strip a no-op, so every absolute path passes through
# verbatim and BOTH model and custom-node-zip installs land correctly.
# NOTE (upstream): the real comfyui_manager.glob.manager_core has the true
# root, so even Comfy-Org's own fix for the missing import (issue #3064) would
# reintroduce THIS bug — the aria2 path's /models-rooted relativization is
# model-only and mishandles custom_nodes. Flagged on that issue.
#
# MANAGER 4.6+ no longer reads this shim: it takes comfy_path (the REAL root) from
# comfyui_manager.common.context, which brings the empty-pack bug back unless
# COMFYUI_MANAGER_ARIA2_SAME_PATHS=true says aria2 sees the same paths as ComfyUI.
# post_start.sh §4.4 exports that. The shim stays for a COMFYUI_MANAGER_VERSION
# override that predates 4.6.
RUN SP="$("${VPY}" -c 'import site; print(site.getsitepackages()[0])')" \
 && printf '%s\n' \
      "# comfyui-mcp shim: the pip-packaged comfyui_manager's aria2 download path" \
      "# does a legacy 'import manager_core'; only comfy_path is consumed, and it" \
      "# MUST be empty so path stripping is a no-op (see the Dockerfile step)." \
      "comfy_path = \"\"" > "${SP}/manager_core.py" \
 && cd "${COMFY_HOME}" \
 && COMFYUI_MANAGER_ARIA2_SERVER=http://127.0.0.1:1 COMFYUI_MANAGER_ARIA2_SECRET=x \
      "${VPY}" -c "import manager_core; assert manager_core.comfy_path == ''; from comfyui_manager.common import manager_downloader" \
 && echo "manager_core shim in place — Manager aria2 install path importable, comfy_path empty"
# (the cd matters: comfyui_manager's __init__ imports comfy.cli_args, which is
#  only importable with the ComfyUI root on sys.path — exactly as at runtime.)

# -----------------------------------------------------------------------------
# custom_nodes PERSISTENCE seed. Move the image's baked custom_nodes (the Agent
# Panel + ComfyUI's builtins) to a SEED dir. At boot, post_start.sh symlinks
# ${COMFY_HOME}/custom_nodes -> /workspace/custom_nodes and copies this seed into
# it — so nodes the agent/Manager install at RUNTIME live on the volume and
# SURVIVE a restart (the base ComfyUI + venv still boot fast from the image).
# Placed LATE so it doesn't bust the torch / spotcheck-model layer cache.
# -----------------------------------------------------------------------------
RUN mv "${COMFY_HOME}/custom_nodes" "${COMFY_HOME}/custom_nodes_seed"
# The browser half of the idle shutdown: reports input in the ComfyUI page.
COPY idle_page_init.py ${COMFY_HOME}/custom_nodes_seed/comfyui-mcp-idle/__init__.py
COPY idle_page.js      ${COMFY_HOME}/custom_nodes_seed/comfyui-mcp-idle/idle_page.js

# -----------------------------------------------------------------------------
# 9.5 BUILD-TIME INTEGRITY GATE — fail the BUILD, not the user's pod. Asserts the
#     load-bearing artifacts actually have CONTENT (a report from the field was a
#     panel whose whole file tree existed with 0 bytes — a silently-degraded copy
#     is worse than a red build). test_image.sh re-runs these against the built
#     image before any registry push; this layer is the last line of defense.
# -----------------------------------------------------------------------------
RUN set -e; \
    for f in "${COMFY_HOME}/custom_nodes_seed/comfyui-mcp-panel/__init__.py" \
             "${COMFY_HOME}/custom_nodes_seed/ComfyUI-Crystools/__init__.py" \
             "${COMFY_HOME}/custom_nodes_seed/comfyui-mcp-panel/pyproject.toml" \
             "${COMFY_HOME}/custom_nodes_seed/comfyui-mcp-panel/web/js/comfyui-mcp-panel.js" \
             "${COMFY_HOME}/custom_nodes_seed/comfyui-mcp-idle/__init__.py" \
             "${COMFY_HOME}/custom_nodes_seed/comfyui-mcp-idle/idle_page.js" \
             /usr/local/bin/pod-passwords \
             "${COMFY_HOME}/extra_model_paths.yaml" \
             "${COMFY_HOME}/config.ini.seed" \
             "${COMFY_HOME}/torch-constraints.txt" \
             /post_start.sh \
             /opt/comfyui-mcp-deadman/deadman_server.py \
             /opt/comfyui-mcp-deadman/deadman_watch.sh \
             /opt/comfyui-mcp-deadman/idle_watch.py \
             /opt/comfyui-mcp-deadman/pod_stop.sh \
             /opt/comfyui-mcp-node-list/881334633_nodes.json; do \
      [ -s "$f" ] || { echo "INTEGRITY GATE FAILED: $f is missing or 0 bytes"; exit 1; }; \
    done; \
    EMPTY="$(find "${COMFY_HOME}/custom_nodes_seed" -type f -size 0 | head -20)"; \
    [ -z "$EMPTY" ] || { echo "INTEGRITY GATE FAILED: 0-byte files in custom_nodes_seed:"; echo "$EMPTY"; exit 1; }; \
    bash -n /post_start.sh || { echo "INTEGRITY GATE FAILED: /post_start.sh has syntax errors"; exit 1; }; \
    bash -n /opt/comfyui-mcp-deadman/deadman_watch.sh \
      || { echo "INTEGRITY GATE FAILED: deadman_watch.sh has syntax errors"; exit 1; }; \
    "${COMFY_HOME}/venv/bin/python" -m py_compile /opt/comfyui-mcp-deadman/deadman_server.py \
      || { echo "INTEGRITY GATE FAILED: deadman_server.py does not compile"; exit 1; }; \
    bash -n /opt/comfyui-mcp-deadman/pod_stop.sh \
      || { echo "INTEGRITY GATE FAILED: pod_stop.sh has syntax errors"; exit 1; }; \
    idle-stop --help >/dev/null \
      || { echo "INTEGRITY GATE FAILED: idle_watch.py does not run"; exit 1; }; \
    nginx -t -q \
      || { echo "INTEGRITY GATE FAILED: nginx.conf is invalid"; exit 1; }; \
    "${COMFY_HOME}/venv/bin/python" -c "import torch; import importlib.metadata as m; m.version('comfyui-manager')" \
      || { echo "INTEGRITY GATE FAILED: venv torch import / comfyui-manager package"; exit 1; }; \
    command -v aria2c >/dev/null \
      || { echo "INTEGRITY GATE FAILED: aria2c missing (fast model downloads)"; exit 1; }; \
    "${COMFY_HOME}/venv/bin/python" -c "import aria2p" \
      || { echo "INTEGRITY GATE FAILED: aria2p not importable in venv (Manager would crash at startup with COMFYUI_MANAGER_ARIA2_SERVER set)"; exit 1; }; \
    "${COMFY_HOME}/venv/bin/python" -c "import hf_transfer" \
      || { echo "INTEGRITY GATE FAILED: hf_transfer not importable in venv (HF_HUB_ENABLE_HF_TRANSFER=1 is baked — huggingface_hub downloads would raise at runtime)"; exit 1; }; \
    "${COMFY_HOME}/venv/bin/python" -c "import manager_core" \
      || { echo "INTEGRITY GATE FAILED: manager_core shim missing (Manager's aria2 install-model path would crash with ModuleNotFoundError)"; exit 1; }; \
    echo "integrity gate passed: panel seed + configs + entrypoint + venv + aria2 + hf_transfer all sane"

# -----------------------------------------------------------------------------
# 10. Volume hygiene (LAST so it doesn't bust the expensive build-layer cache).
#     The runpod/base image points these caches at /workspace so they "persist"
#     across restarts. With the fast-restart design ALL software is baked in the
#     image (no first-install on the volume), so these caches are pure cruft on
#     the network drive. Force them onto the EPHEMERAL container fs so /workspace
#     stays EXACTLY user/models/input/output (the "that's it" contract). These
#     are runtime-only vars; setting them here does not affect earlier RUN steps.
# -----------------------------------------------------------------------------
ENV PIP_CACHE_DIR=/root/.cache/pip \
    HF_HOME=/root/.cache/huggingface \
    UV_CACHE_DIR=/root/.cache/uv \
    VIRTUALENV_OVERRIDE_APP_DATA=/root/.cache/virtualenv \
    XDG_CACHE_HOME=/root/.cache

# Runtime-only env overrides (late on purpose — they never affect build steps,
# so tweaking them must not bust the torch/ComfyUI layer cache above):
#   COMFY_SECURITY_LEVEL=weak — at "normal-" Manager silently SKIPS git-URL node
#     installs (a confusing half-working state on a single-user pod whose whole
#     premise is agent-driven installs). The early ENV baked "normal-", which
#     overrode post_start.sh's `:-weak` default and defeated that fix. Set
#     COMFY_SECURITY_LEVEL=normal- on the pod to restore the guardrails.
#   PANEL_REPO / PANEL_REF — where post_start.sh §4.5(b.2) re-clones the Agent
#     Panel from when the copy on the volume is broken (0-byte/missing files);
#     PANEL_REF keeps a ref-pinned build pinned even through a self-heal.
ENV COMFY_SECURITY_LEVEL=weak \
    PANEL_REPO=${PANEL_REPO} \
    PANEL_REF=${PANEL_REF}

# The base image can carry a pip cache at /workspace/.cache. Docker
# SEEDS a fresh named/network volume from the image's mount-point contents, so
# that stale cache would land on every new /workspace AND violate the "that's it"
# contract. Strip it: the final image's /workspace is then empty, and post_start
# creates user/models/input/output on first boot.
RUN rm -rf /workspace/.cache /workspace/.logs && mkdir -p /workspace

# We deliberately do NOT set ENTRYPOINT/CMD: the base's tini -> nvidia-init ->
# /start.sh chain is kept (nginx + sshd + JupyterLab + RunPod key injection), and it invokes our
# /post_start.sh hook.

# Documentation only (RunPod exposes ports you configure on the template):
#   3000  ComfyUI via nginx (the panel/connect target)
#   8888  JupyterLab (password: run pod-passwords on the pod)
#   8083  File Browser (via nginx -> :8082; rooted at /workspace)
#   8081  code-server (via nginx -> :8080)
#   8001  app-manager (via nginx -> :8000)
#   8189  dead-man heartbeat server (token-gated; only armed on API-created pods)
#   22    SSH (base; RunPod PUBLIC_KEY)
EXPOSE 3000 8888 8083 8081 8001 8189 22
