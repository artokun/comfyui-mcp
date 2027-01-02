#!/usr/bin/env bash
#
# test_image.sh — post-build integrity + boot test for the comfyui-mcp RunPod
# image. Run this against a LOCALLY BUILT (or pulled) image BEFORE pushing it
# to any registry; deploy-dockerhub.sh refuses to push unless this passes.
#
#   ./test_image.sh <image-ref>            # static checks + 2-boot volume test
#   ./test_image.sh <image-ref> --static   # static checks only (~seconds)
#
#   UPGRADE_FROM=<image-ref>   older release whose volume boot 4 upgrades
#                              (default :1.14, the last cu128 one; pulled if absent)
#
# What it catches (all real, all shipped at least once):
#   * 0-byte / missing panel or config files in the image  (field report: an
#     entire panel file tree of empty husks)
#   * post_start.sh syntax errors or a broken venv
#   * custom_nodes NOT persisting across a redeploy (symlink regression)
#   * the ENOSPC self-heal failing to repair a corrupted volume
#   * ComfyUI, or a base service (nginx/sshd/Jupyter), not coming up at all
#   * Manager's aria2 path saving custom-node zips where ComfyUI can't see them
#   * an existing volume dragging the previous image's torch into this one
#   * JupyterLab, code-server or File Browser open to anyone, or passwords in the log
#   * the idle shutdown stopping a pod in use, or never stopping a forgotten one
#     (RunPod's API is a stand-in: nothing here can reach a real pod)
#
# Needs: docker. No GPU required — ComfyUI is started with --cpu, so this proves
# it boots and serves, NOT that CUDA inference works.
set -euo pipefail
# Git Bash (Windows) rewrites /container/paths in args into C:/... host paths,
# silently breaking -v/--tmpfs mounts. Disabling conversion is a no-op elsewhere.
export MSYS_NO_PATHCONV=1

IMAGE="${1:?usage: test_image.sh <image-ref> [--static]}"
UPGRADE_FROM="${UPGRADE_FROM:-artokun/comfyui-mcp-runpod:1.14}"
MODE="${2:-full}"
FAILURES=0

say()  { echo "[test_image] $*"; }
pass() { echo "[test_image]   PASS: $*"; }
fail() { echo "[test_image]   FAIL: $*"; FAILURES=$((FAILURES + 1)); }

drun() { MSYS_NO_PATHCONV=1 docker run --rm --entrypoint bash "$IMAGE" -c "$1"; }

# -----------------------------------------------------------------------------
# 1. STATIC CHECKS — file presence, non-emptiness, syntax, venv imports.
# -----------------------------------------------------------------------------
say "static checks on ${IMAGE}…"

if drun '
  set -e
  CH="${COMFY_HOME:-/opt/ComfyUI}"
  command -v rsync >/dev/null || { echo "rsync missing for custom node updates"; exit 1; }
  [ ! -e /opt/ComfyUI-seed-models ] || { echo "legacy checkpoint layer present"; exit 1; }
  for d in "$CH/models" /workspace/models; do
    [ -d "$d" ] || continue
    weight="$(find "$d" -type f \( -iname "*.safetensors" -o -iname "*.ckpt" -o -iname "*.gguf" -o -iname "*.pth" \) -print -quit)"
    [ -z "$weight" ] || { echo "bundled model: $weight"; exit 1; }
  done
  for f in "$CH/custom_nodes_seed/comfyui-mcp-panel/__init__.py" \
           "$CH/custom_nodes_seed/comfyui-mcp-panel/pyproject.toml" \
           "$CH/custom_nodes_seed/comfyui-mcp-panel/web/js/comfyui-mcp-panel.js" \
           "$CH/custom_nodes_seed/comfyui-mcp-idle/__init__.py" \
           "$CH/custom_nodes_seed/comfyui-mcp-idle/idle_page.js" \
           "$CH/extra_model_paths.yaml" \
           "$CH/config.ini.seed" \
           "$CH/main.py" \
           /post_start.sh /etc/nginx/nginx.conf; do
    [ -s "$f" ] || { echo "MISSING/EMPTY: $f"; exit 1; }
  done
  EMPTY="$(find "$CH/custom_nodes_seed" -type f -size 0 | head -20)"
  [ -z "$EMPTY" ] || { echo "0-BYTE FILES IN SEED:"; echo "$EMPTY"; exit 1; }
  [ -x /post_start.sh ] || { echo "/post_start.sh not executable"; exit 1; }
  bash -n /post_start.sh
  "$CH/venv/bin/python" -c "import torch; import importlib.metadata as m; m.version(\"comfyui-manager\")"
  command -v aria2c >/dev/null || { echo "aria2c missing (fast model downloads)"; exit 1; }
  "$CH/venv/bin/python" -c "import aria2p" || { echo "aria2p not importable in venv"; exit 1; }
  "$CH/venv/bin/python" -c "import hf_transfer" || { echo "hf_transfer not importable in venv (HF_HUB_ENABLE_HF_TRANSFER=1 baked)"; exit 1; }
  "$CH/venv/bin/python" -c "import manager_core" || { echo "manager_core shim missing (Manager aria2 install-model would ModuleNotFoundError)"; exit 1; }
  grep -q "^security_level" "$CH/config.ini.seed" || { echo "config.ini.seed lacks security_level"; exit 1; }
  "$CH/venv/bin/python" - "$CH/torch-constraints.txt" <<PY
import os, sys, importlib.metadata as m, torch, torchvision, torchaudio
pins = dict(l.strip().split("==") for l in open(sys.argv[1]))
have = {n: m.version(n) for n in ("torch", "torchvision", "torchaudio")}
assert pins == have, f"torch-constraints.txt {pins} != installed {have}"
torchvision.ops.nms(torch.rand(3, 4) * 10, torch.rand(3), 0.5)
torchaudio.functional.lowpass_biquad(torch.rand(1, 100), 16000, 300.0)
# CUDA 13 needs driver 580; the preflight floor must not be below what torch needs.
if torch.version.cuda.startswith("13."):
    assert int(os.environ["MIN_DRIVER_DEFAULT"]) >= 580, "MIN_DRIVER_DEFAULT too low for CUDA 13"
print("torch stack:", have, "cuda", torch.version.cuda)
PY
'; then
  pass "baked files present + non-empty, post_start.sh parses, venv imports torch/comfyui_manager, torch trio matches its pins and works together, aria2 baked"
else
  fail "static checks (see output above)"
fi

if [ "$MODE" = "--static" ]; then
  [ "$FAILURES" -eq 0 ] && { say "STATIC OK"; exit 0; } || { say "FAILED"; exit 1; }
fi

# -----------------------------------------------------------------------------
# 2. BOOT TEST — the pod lifecycle against a scratch volume:
#      boot 1 (fresh volume)  -> panel healthy on the volume, symlink correct
#      simulated user install -> a marker "custom node" written via the symlink
#      boot 2 (fresh CONTAINER, same volume == RunPod redeploy)
#                             -> user node still there, panel still healthy
#      corruption + boot 3    -> 0-byte panel (the ENOSPC aftermath) self-heals
#      boot 4 (volume made by UPGRADE_FROM) -> baked torch kept, stale wheels rebuilt
#      boot 5 (looks like a RunPod pod)     -> stops itself when idle, not before
# -----------------------------------------------------------------------------
VOL="cmcp-test-$$"
VOL_UP="cmcp-test-up-$$"
NET5="cmcp-test-net-$$"
CN="/workspace/custom_nodes"
PANEL="$CN/comfyui-mcp-panel"
cleanup() { docker rm -f "cmcp-t1-$$" "cmcp-t2-$$" "cmcp-t3-$$" "cmcp-t4a-$$" "cmcp-t4-$$" "cmcp-t5-$$" "cmcp-t5s-$$" >/dev/null 2>&1 || true
            docker network rm "$NET5" >/dev/null 2>&1 || true
            docker volume rm "$VOL" "$VOL_UP" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker volume create "$VOL" >/dev/null
docker volume create "$VOL_UP" >/dev/null

# PUBLIC_KEY / JUPYTER_PASSWORD are what RunPod injects; they make the base's
# /start.sh start sshd and JupyterLab. Both values are dummies.
JUPYTER_ENV=(-e JUPYTER_PASSWORD=cmcp-test)
boot() {  # $1 = container name, $2 = volume, $3 = image — waits until post_start reaches the ComfyUI launch
  docker run -d --name "$1" -v "${2:-$VOL}:/workspace" -e MIN_DRIVER=0 -e COMFY_EXTRA_ARGS=--cpu \
    -e PUBLIC_KEY="ssh-ed25519 AAAAtest cmcp-test" "${JUPYTER_ENV[@]}" \
    "${3:-$IMAGE}" >/dev/null
  for _ in $(seq 1 60); do
    if docker logs "$1" 2>&1 | grep -q 'launching ComfyUI:'; then return 0; fi
    if docker logs "$1" 2>&1 | grep -q 'FATAL'; then docker logs "$1" 2>&1 | tail -20; return 1; fi
    sleep 5
  done
  echo "timed out waiting for post_start"; docker logs "$1" 2>&1 | tail -20; return 1
}

serving() {  # $1 = container name, $2 = label — ComfyUI answers through nginx :3000
  # /system_stats, not /: the "starting" page also answers 200 on /.
  for _ in $(seq 1 60); do
    if docker exec "$1" curl -s -m 5 http://127.0.0.1:3000/system_stats 2>/dev/null | grep -q '"comfyui_version"'; then
      pass "$2"; return 0
    fi
    sleep 5
  done
  fail "$2"; docker exec "$1" tail -40 /var/log/comfyui-mcp/comfyui.log || true; return 1
}

# The three tools ask for a password, take the right one, and cannot be reached
# around nginx. $1 = container, $2 = label. Prints no password.
tools_locked() {
  if docker exec -i "$1" bash -s <<'EOS'
set -u
bad() { echo "tools: $*"; exit 1; }
code() { curl -s -m 10 -o /dev/null -w '%{http_code}' "$@"; }
for _ in $(seq 1 30); do [ "$(code http://127.0.0.1:8888/api)" = 200 ] && [ "$(code http://127.0.0.1:8080/healthz)" = 200 ] && break; sleep 2; done
. /var/lib/comfyui-mcp/passwords.env
[ "$(stat -c %a /var/lib/comfyui-mcp/passwords.env)" = 600 ] || bad "password file is readable by others"
J=http://127.0.0.1:8888/api/contents; C=http://127.0.0.1:8081; F=http://127.0.0.1:8083
[ "$(code $J)" = 403 ] || bad "Jupyter without a password: $(code $J)"
[ "$(code -H 'Authorization: token wrong' $J)" = 403 ] || bad "Jupyter with a wrong password"
[ "$(code -H "Authorization: token $JUPYTER_PW" $J)" = 200 ] || bad "Jupyter refuses its password"
curl -s -m 10 -D - -o /dev/null $C/ | grep -qiE '^location: .*login' || bad "code-server without a password"
curl -s -m 10 -D - -o /dev/null --data-urlencode "password=wrong" $C/login | grep -qi '^set-cookie' && bad "code-server with a wrong password"
curl -s -m 10 -c /tmp/cj -o /dev/null --data-urlencode "password=$CODE_SERVER_PW" $C/login
[ "$(code -L -b /tmp/cj $C/)" = 200 ] && curl -s -L -m 20 -b /tmp/cj $C/ | grep -q workbench || bad "code-server refuses its password"
rm -f /tmp/cj
login() { printf '{"username":"%s","password":"%s","recaptcha":""}' "$1" "$2"; }
[ "$(code -d "$(login '' '')" $F/api/login)" = 403 ] || bad "File Browser without a password: $(code -d "$(login '' '')" $F/api/login)"
[ "$(code -d "$(login admin wrong)" $F/api/login)" = 403 ] || bad "File Browser with a wrong password"
[ "$(code $F/api/resources/)" = 401 ] || bad "File Browser lists files without a login"
T="$(curl -s -m 10 -d "$(login admin "$FILEBROWSER_PW")" $F/api/login)"
[ "$(code -H "X-Auth: $T" $F/api/resources/)" = 200 ] || bad "File Browser refuses its password"
ss -ltnH | awk '{print $4}' | grep -E ':(8080|8082)$' | grep -qv '^127\.0\.0\.1:' && bad "8080 or 8082 is open to the network"
pod-passwords | grep -qF "$CODE_SERVER_PW" || bad "pod-passwords does not print them"
exit 0
EOS
  then
    # And none of them may be in the pod log or the logs beside it.
    if docker exec "$1" bash -c '. /var/lib/comfyui-mcp/passwords.env; for p in "$JUPYTER_PW" "$CODE_SERVER_PW" "$FILEBROWSER_PW"; do echo "$p"; done' \
         | { P="$(cat)"; ! docker logs "$1" 2>&1 | grep -qF "$P" && ! docker exec "$1" grep -rqF "$P" /var/log/comfyui-mcp /jupyter.log; }; then
      pass "$2"; return 0
    fi
    echo "tools: a password is in a log"
  fi
  fail "$2"
}
pw_sum() { docker exec "$1" bash -c '. /var/lib/comfyui-mcp/passwords.env; printf "%s %s" "$CODE_SERVER_PW" "$FILEBROWSER_PW" | sha256sum'; }

panel_check() {  # $1 = container name, $2 = label
  if docker exec "$1" bash -c "
      set -e
      [ \"\$(readlink -f \${COMFY_HOME:-/opt/ComfyUI}/custom_nodes)\" = \"$CN\" ]
      [ -s $PANEL/__init__.py ] && [ -s $PANEL/pyproject.toml ] && [ -s $PANEL/web/js/comfyui-mcp-panel.js ]
      [ -z \"\$(find $CN -type f -size 0 -not -path '*/.git/*' | head -1)\" ]
    "; then pass "$2"; else fail "$2"; fi
}

say "boot 1: fresh volume…"
if boot "cmcp-t1-$$"; then
  panel_check "cmcp-t1-$$" "boot 1: symlink -> volume, panel non-empty, no 0-byte files"
  # aria2 sidecar: the daemon must ANSWER RPC with the live secret (a log line
  # or a pgrep can both be true of a wedged/mis-secreted daemon), or Manager
  # model downloads silently fall back to the <1-4 MB/s built-in downloader.
  # Also assert the /models -> volume symlink (Manager's aria2 path joins
  # relative dirs onto /models; a real dir there would swallow models into the
  # ephemeral container fs).
  if docker logs "cmcp-t1-$$" 2>&1 | grep -q 'aria2 RPC sidecar up' \
     && docker exec "cmcp-t1-$$" bash -c '
          set -e
          . /var/lib/comfyui-mcp/aria2-rpc.env
          curl -s -m 3 "${COMFYUI_MANAGER_ARIA2_SERVER}/jsonrpc" \
            -H "Content-Type: application/json" \
            -d "{\"jsonrpc\":\"2.0\",\"id\":\"t\",\"method\":\"aria2.getVersion\",\"params\":[\"token:${COMFYUI_MANAGER_ARIA2_SECRET}\"]}" \
            | grep -q "\"result\""
          [ "$(readlink -f /models)" = "$(readlink -f /workspace/models)" ]
        '; then
    pass "boot 1: aria2 RPC answers with the live secret + /models -> volume symlink"
  else
    fail "boot 1: aria2 sidecar not RPC-healthy — Manager would use the slow built-in downloader"
  fi
  if serving "cmcp-t1-$$" "boot 1: ComfyUI serves through nginx :3000"; then
    if docker exec "cmcp-t1-$$" bash -c '
          curl -sf -m 10 http://127.0.0.1:3000/v2/manager/queue/status >/dev/null || { echo "Manager v2 API not answering"; exit 1; }
          curl -sf -m 10 http://127.0.0.1:3000/extensions | grep -q comfyui-mcp-panel || { echo "panel extension not served"; exit 1; }
          curl -sf -m 10 http://127.0.0.1:3000/extensions | grep -q comfyui-mcp-idle/idle_page.js || { echo "idle page not served"; exit 1; }
        '; then
      pass "boot 1: Manager v2 API answers and the panel extension is served"
    else
      fail "boot 1: Manager v2 API or panel extension missing"
    fi
  fi
  # Right after the first start, on an empty volume, with Manager still loading its
  # own list: a pack must install by its name.
  if docker exec -i "cmcp-t1-$$" /opt/ComfyUI/venv/bin/python - <<'PY'
import glob, json, os, sys, time, urllib.request
sys.path.insert(0, "/opt/ComfyUI")
seed = glob.glob("/opt/comfyui-mcp-node-list/*_nodes.json")
assert len(seed) == 1 and len(json.load(open(seed[0]))["nodes"]) > 5000, seed
from comfyui_manager.common import manager_util
name = os.path.basename(manager_util.get_cache_path("https://api.comfy.org/nodes"))
assert name == os.path.basename(seed[0]), f"Manager looks for {name}"
have = os.stat("/workspace/user/__manager/cache/" + name)
print("list on the volume: %d bytes, %s" % (have.st_size, "still the image's" if have.st_size == os.path.getsize(seed[0]) else "already replaced"))
def req(path, body=None):
    r = urllib.request.Request("http://127.0.0.1:3001" + path, headers={"content-type": "application/json"},
                               data=None if body is None else json.dumps(body).encode())
    data = urllib.request.urlopen(r, timeout=30).read()
    return json.loads(data) if data else None
t = time.time()
req("/v2/manager/queue/task", {"ui_id": "byname", "client_id": "t", "kind": "install", "params": {
    "id": "cg-use-everywhere", "version": "latest", "selected_version": "latest", "mode": "remote", "channel": "default"}})
req("/v2/manager/queue/start", {})
while time.time() - t < 120:
    h = (req("/v2/manager/queue/history?ui_id=byname") or {}).get("history") or {}
    if h.get("ui_id") == "byname":
        break
    time.sleep(1)
print("installed by name in %.0f s:" % (time.time() - t), h.get("status"))
assert h["status"]["status_str"] == "success", h
assert os.path.isfile("/workspace/custom_nodes/cg-use-everywhere/__init__.py"), os.listdir("/workspace/custom_nodes")
PY
  then
    pass "boot 1: a node pack installs by name right after the first start"
  else
    fail "boot 1: a node pack did not install by name right after the first start"
  fi
  if docker exec "cmcp-t1-$$" bash -c '
        (exec 3<>/dev/tcp/127.0.0.1/22 && head -c 4 <&3 | grep -q "SSH-") || { echo "sshd not answering"; exit 1; }
        curl -sf -m 10 "http://127.0.0.1:8888/api/status?token=cmcp-test" >/dev/null || { echo "jupyter not answering"; exit 1; }
      '; then
    pass "boot 1: base services up (sshd :22, JupyterLab :8888)"
  else
    fail "boot 1: a base service did not come up"
  fi
  tools_locked "cmcp-t1-$$" "boot 1: the tools ask for their passwords; an owner-set one wins; none in a log"
  docker exec "cmcp-t1-$$" bash -c '. /var/lib/comfyui-mcp/passwords.env; [ "$JUPYTER_PW" = cmcp-test ]' \
    || fail "boot 1: JUPYTER_PASSWORD set by the owner was ignored"
  PW1="$(pw_sum "cmcp-t1-$$")"
  # Manager downloads registry node packs as <root>/custom_nodes/*.zip through
  # aria2. Run its own function with the live ComfyUI process's environment.
  if docker exec -i "cmcp-t1-$$" bash -s <<'EOS'
set -e
PID="$(pgrep -f 'venv/bin/python main.py' | head -1)"
while IFS= read -r -d '' kv; do case "$kv" in COMFYUI_*=*) export "$kv" ;; esac; done < "/proc/$PID/environ"
mkdir -p /tmp/probe && echo probe-body > /tmp/probe/p.zip
(cd /tmp/probe && exec python3 -m http.server 18999 --bind 127.0.0.1 >/dev/null 2>&1) &
sleep 2
cd /opt/ComfyUI
venv/bin/python - <<'PY'
from comfyui_manager.common import manager_downloader as d
assert d.aria2 is not None, "Manager is not using aria2"
d.aria2_download_url("http://127.0.0.1:18999/p.zip", "/opt/ComfyUI/custom_nodes", "cmcp-aria2-probe.zip")
PY
grep -q probe-body /workspace/custom_nodes/cmcp-aria2-probe.zip
rm -f /workspace/custom_nodes/cmcp-aria2-probe.zip
EOS
  then
    pass "boot 1: Manager's aria2 path saves a custom-node zip into custom_nodes"
  else
    fail "boot 1: Manager's aria2 path loses custom-node zips (installs would come out empty)"
  fi
  docker exec "cmcp-t1-$$" bash -c "mkdir -p /opt/ComfyUI/custom_nodes/user-test-node && echo 'MARKER = 1' > /opt/ComfyUI/custom_nodes/user-test-node/__init__.py"
else
  fail "boot 1 did not reach ComfyUI launch"
fi
if docker exec "cmcp-t1-$$" bash -c '
  P=/usr/share/nginx/html/readme.html
  grep -qF "<!--step-->Starting ComfyUI<!--/step-->" "$P" &&
  grep -qF "connect https://&lt;pod-id&gt;-3000.proxy.runpod.net" "$P" &&
  ! grep -q __POD_URL__ "$P"
'; then
  pass "boot 1: the start page shows the current step and the connect command"
else
  fail "boot 1: the start page was not updated by post_start.sh"
fi
docker rm -f "cmcp-t1-$$" >/dev/null

say "boot 2: redeploy (fresh container, same volume)…"
# The image's list of node packs must not replace one that is already on the volume.
# (Manager itself does, minutes later: so this is the first check after the start.)
docker run --rm -v "$VOL:/workspace" --entrypoint bash "$IMAGE" -c \
  'for f in /workspace/user/__manager/cache/*_nodes.json; do echo "{\"nodes\":[]}" > "$f"; done' >/dev/null
# Two files of the user's own in the panel's folder: one added to git, one not.
docker run --rm -v "$VOL:/workspace" --entrypoint bash "$IMAGE" -c \
  'cd /workspace/custom_nodes/comfyui-mcp-panel && echo mine > web/js/cmcp-added.js \
   && git add web/js/cmcp-added.js && echo mine > web/js/cmcp-mine.js' >/dev/null
JUPYTER_ENV=()   # as in the template: no password set
if boot "cmcp-t2-$$"; then
  if [ "$(docker exec "cmcp-t2-$$" bash -c 'cd /workspace/custom_nodes/comfyui-mcp-panel && git status --porcelain && cat web/js/cmcp-added.js web/js/cmcp-mine.js')" \
       = $'A  web/js/cmcp-added.js\n?? web/js/cmcp-mine.js\nmine\nmine' ]; then
    pass "boot 2: the user's own files in the panel's folder are kept, and nothing else in it changed"
  else
    fail "boot 2: the panel's folder on the volume is not as the user left it"
  fi
  WRITTEN="$(docker logs "cmcp-t2-$$" 2>&1 | sed -n 's/.*onto the volume: \([0-9,]*\) files written.*/\1/p' | tr -d ,)"
  # With files of the user's own in it, the panel is not replaced, whatever was released since.
  if [ -n "$WRITTEN" ] && [ "$WRITTEN" -lt 600 ]; then
    pass "boot 2: a redeploy writes only changed node pack files ($WRITTEN)"
  else
    fail "boot 2: a redeploy wrote ${WRITTEN:-an unknown number of} node pack files"
  fi
  if docker exec "cmcp-t2-$$" bash -c '[ "$(cat /workspace/user/__manager/cache/*_nodes.json)" = "{\"nodes\":[]}" ]'; then
    pass "boot 2: a list of node packs already on the volume is not overwritten"
  else
    fail "boot 2: the volume's list of node packs was overwritten"
  fi
  tools_locked "cmcp-t2-$$" "boot 2: with no password set, JupyterLab runs with this pod's own"
  docker logs "cmcp-t2-$$" 2>&1 | grep -q "starting JupyterLab on :8888 with this pod's own password" \
    || fail "boot 2: the log does not say that JupyterLab starts after all"
  if [ "$PW1" = "$(pw_sum "cmcp-t2-$$")" ]; then
    pass "boot 2: the passwords are the same after a redeploy"
  else
    fail "boot 2: the passwords changed"
  fi
  panel_check "cmcp-t2-$$" "boot 2: panel still healthy after redeploy"
  if docker exec "cmcp-t2-$$" bash -c "grep -q 'MARKER = 1' $CN/user-test-node/__init__.py"; then
    pass "boot 2: user-installed node SURVIVED the redeploy"
  else
    fail "boot 2: user-installed node LOST on redeploy (persistence regression)"
  fi
else
  fail "boot 2 did not reach ComfyUI launch"
fi
docker rm -f "cmcp-t2-$$" >/dev/null

say "boot 3: self-heal after simulated ENOSPC corruption (0-byte panel)…"
# Truncate EVERY panel file (worktree AND .git — exactly what a full volume
# leaves behind), and hide the image seed behind an empty bind-mount so the
# routine seed refresh can't repair it — this forces the §4.5(b.2) last-resort
# re-clone, the path that saves a pod whose volume corrupted while the image
# seed is stale/unavailable.
docker run --rm -v "$VOL:/workspace" --entrypoint bash "$IMAGE" -c \
  "find $PANEL -type f -exec truncate -s 0 {} +" >/dev/null
boot3() {
  docker run -d --name "cmcp-t3-$$" -v "$VOL:/workspace" -e MIN_DRIVER=0 \
    --tmpfs /opt/ComfyUI/custom_nodes_seed "$IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    if docker logs "cmcp-t3-$$" 2>&1 | grep -q 'launching ComfyUI:'; then return 0; fi
    sleep 5
  done
  echo "timed out"; docker logs "cmcp-t3-$$" 2>&1 | tail -20; return 1
}
if boot3; then
  panel_check "cmcp-t3-$$" "boot 3: 0-byte panel was self-healed at boot"
  docker logs "cmcp-t3-$$" 2>&1 | grep -q 'self-healing' \
    && pass "boot 3: §4.5(b.2) self-heal path was taken and logged" \
    || fail "boot 3: self-heal log line missing"
else
  fail "boot 3 did not reach ComfyUI launch"
fi
docker rm -f "cmcp-t3-$$" >/dev/null

say "boot 4: upgrade — a volume created by ${UPGRADE_FROM}…"
# The fixture is what a long-lived volume carries: a node pinning the old torch,
# and a source package whose build depends on torch, cached as a wheel by pip.
# (It records the torch it was built for, standing in for a compiled extension.)
if ! docker image inspect "$UPGRADE_FROM" >/dev/null 2>&1; then docker pull -q "$UPGRADE_FROM"; fi
docker run --rm -i -v "$VOL_UP:/workspace" --entrypoint bash "$UPGRADE_FROM" -s <<'EOS'
set -e
mkdir -p /tmp/cmcp_torchext-1.0 /workspace/fixture /workspace/custom_nodes/upgrade-node
cd /tmp/cmcp_torchext-1.0
cat > setup.py <<'PY'
import glob, re
from setuptools import setup
src = open(glob.glob("/opt/ComfyUI/venv/lib/python3*/site-packages/torch/version.py")[0]).read()
ver = re.search(r"__version__\s*=\s*['\"]([^'\"]+)", src).group(1)
open("cmcp_torchext.py", "w").write(f"BUILT_FOR = {ver!r}\n")
setup(name="cmcp_torchext", version="1.0", py_modules=["cmcp_torchext"])
PY
cd /tmp && tar -czf /workspace/fixture/cmcp_torchext-1.0.tar.gz cmcp_torchext-1.0
cat > /workspace/custom_nodes/upgrade-node/requirements.txt <<'REQ'
torch==2.9.1
cmcp_torchext @ file:///workspace/fixture/cmcp_torchext-1.0.tar.gz
REQ
cat > /workspace/custom_nodes/upgrade-node/__init__.py <<'PY'
import cmcp_torchext, torch
assert cmcp_torchext.BUILT_FOR == torch.__version__, f"built for {cmcp_torchext.BUILT_FOR}, running {torch.__version__}"
class CmcpUpgradeNode:
    @classmethod
    def INPUT_TYPES(cls): return {"required": {}}
    RETURN_TYPES = ()
    FUNCTION = "run"
    def run(self): return ()
NODE_CLASS_MAPPINGS = {"CmcpUpgradeNode": CmcpUpgradeNode}
PY
EOS
if boot "cmcp-t4a-$$" "$VOL_UP" "$UPGRADE_FROM" \
   && docker exec "cmcp-t4a-$$" bash -c '
        find /workspace/.cache/pip/wheels -name "cmcp_torchext*.whl" | grep -q . || { echo "fixture wheel was not cached"; exit 1; }
        /opt/ComfyUI/venv/bin/python -c "import cmcp_torchext as c, torch; assert c.BUILT_FOR == torch.__version__; print(\"old torch:\", torch.__version__)"'; then
  docker rm -f "cmcp-t4a-$$" >/dev/null
  if boot "cmcp-t4-$$" "$VOL_UP"; then
    panel_check "cmcp-t4-$$" "boot 4: panel healthy on the upgraded volume"
    if docker exec "cmcp-t4-$$" bash -c '
          cd /opt/ComfyUI
          venv/bin/pip freeze | grep -E "^(torch|torchvision|torchaudio)==" | diff - torch-constraints.txt'; then
      pass "boot 4: a node pinning the old torch did not replace the baked one"
    else
      fail "boot 4: the volume's nodes changed the baked torch"
    fi
    if docker exec "cmcp-t4-$$" /opt/ComfyUI/venv/bin/python -c '
import cmcp_torchext as c, torch
assert c.BUILT_FOR == torch.__version__, f"cached build for {c.BUILT_FOR} reused under {torch.__version__}"'; then
      pass "boot 4: a source-built package was rebuilt for the new torch"
    else
      fail "boot 4: a package built against the old torch was reused from the volume"
    fi
    if serving "cmcp-t4-$$" "boot 4: ComfyUI serves on the upgraded volume"; then
      if docker exec "cmcp-t4-$$" curl -s -m 10 http://127.0.0.1:3000/object_info/CmcpUpgradeNode | grep -q '"CmcpUpgradeNode"'; then
        pass "boot 4: the volume's custom node loads"
      else
        fail "boot 4: the volume's custom node did not load"
      fi
    fi
  else
    fail "boot 4 did not reach ComfyUI launch"
  fi
else
  fail "boot 4: could not prepare a volume with ${UPGRADE_FROM}"
fi
docker rm -f "cmcp-t4a-$$" "cmcp-t4-$$" >/dev/null 2>&1 || true

say "idle shutdown: every \"never stop\" case, the last-second race, off, and the stop itself…"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if docker run --rm -i --network none --entrypoint python3 "$IMAGE" - < "$HERE/test_idle_harness.py"; then
  pass "idle shutdown: all scenarios (test_idle_harness.py)"
else
  fail "idle shutdown: scenarios failed (see above)"
fi

say "boot 5: a whole pod with real services, left alone behind an open browser tab…"
# A 1-minute limit. A second container feeds it slow downloads that outlast the limit.
docker network create "$NET5" >/dev/null
docker run -d --name "cmcp-t5s-$$" --network "$NET5" --network-alias feeder --entrypoint python3 "$IMAGE" -c '
import http.server, time
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers()
        for _ in range(100):
            self.wfile.write(b"x" * 400000); time.sleep(1)
http.server.ThreadingHTTPServer(("", 8000), H).serve_forever()' >/dev/null
docker run -d --name "cmcp-t5-$$" --network "$NET5" -e MIN_DRIVER=0 -e COMFY_EXTRA_ARGS=--cpu \
  -e PUBLIC_KEY="ssh-ed25519 AAAAtest cmcp-test" \
  -e RUNPOD_POD_ID=cmcptest -e RUNPOD_API_KEY=not-a-key -e RUNPOD_GRAPHQL_ENDPOINT=http://127.0.0.1:18199/graphql \
  -e IDLE_STOP_MINUTES=1 -e IDLE_STOP_TICK_S=5 "$IMAGE" >/dev/null
docker exec -d "cmcp-t5-$$" python3 -c '
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        open("/tmp/stops", "ab").write(body + b"\n")
        out = b"{\"data\":{\"podStop\":{\"id\":\"cmcptest\",\"desiredStatus\":\"EXITED\"}}}"
        self.send_response(200); self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)
http.server.HTTPServer(("127.0.0.1", 18199), H).serve_forever()'
T5="cmcp-t5-$$"
stopped()  { docker exec "$T5" test -s /tmp/stops; }
idle_status() { docker exec "$T5" idle-stop status 2>/dev/null; }
if serving "$T5" "boot 5: ComfyUI serves"; then
  if docker logs "$T5" 2>&1 | grep -q 'idle shutdown is ON: this pod stops itself after 1 min' \
     && docker logs "$T5" 2>&1 | grep -q '^\[comfyui-mcp/pod\] setting: this pod stops after 1 minute without use' \
     && docker exec "$T5" bash -c '
          set -e
          U=http://127.0.0.1:3000/comfyui-mcp/idle-stop
          curl -sf -m 10 $U | grep -q "\"minutes_left\""
          curl -sf -m 10 http://127.0.0.1:3000/comfyui-mcp/pod.json | grep -q "\"armed\": true"
          [ "$(curl -s -m 10 -o /dev/null -w "%{http_code}" -X POST http://127.0.0.1:3000/comfyui-mcp/in-use)" = 400 ]
          [ "$(curl -s -m 10 -o /dev/null -w "%{http_code}" -X POST $U/keep-running)" = 403 ]
          [ "$(curl -s -m 60 -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer $(cat /var/lib/comfyui-mcp/idle-stop-token)" $U/keep-running)" = 200 ]
          [ "$(curl -s -m 10 -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/internal/decision)" = 404 ]
        '; then
    pass "boot 5: announced in the pod log; status is public on :3000, keep-running needs the token"
  else
    fail "boot 5: idle shutdown not announced, or its address is wrong or unprotected"
  fi
  # The forgotten tab: a live websocket that nobody touches, open until the end.
  docker exec -d "$T5" /opt/ComfyUI/venv/bin/python -c '
import aiohttp, asyncio
async def main():
    async with aiohttp.ClientSession() as s, s.ws_connect("ws://127.0.0.1:3000/ws?clientId=forgotten") as ws:
        open("/tmp/tab-open", "w").close()
        async for _ in ws: pass
asyncio.run(main())'
  # A real job, sent the way the page sends it.
  docker exec "$T5" curl -s -m 20 -X POST http://127.0.0.1:3000/api/prompt -H 'content-type: application/json' \
    -d '{"prompt":{"1":{"class_type":"EmptyImage","inputs":{"width":64,"height":64,"batch_size":1,"color":0}},"2":{"class_type":"PreviewImage","inputs":{"images":["1",0]}}}}' >/dev/null
  SAW=""; for _ in $(seq 1 15); do SAW="$SAW$(idle_status)"; sleep 1; done
  case "$SAW" in
    *"a ComfyUI job just ran"*|*"job(s) running or queued"*|*"POST /api/prompt"*) pass "boot 5: a real job counts as activity" ;;
    *) fail "boot 5: a real job was not noticed: $(idle_status)" ;;
  esac
  # Downloads that take 100 seconds each, against a 1-minute limit, nobody at the page.
  long_download() {  # $1 = label; rest = command in the pod
    local label="$1"; shift
    if docker exec "$T5" "$@" >/dev/null 2>&1 && ! stopped; then
      pass "boot 5: $label longer than the limit was not cut off"
    else
      fail "boot 5: the pod stopped during (or could not do) $label: $(idle_status)"
    fi
  }
  long_download "a Manager download" bash -c '
    . /var/lib/comfyui-mcp/aria2-rpc.env
    rpc() { curl -s -m 5 "$COMFYUI_MANAGER_ARIA2_SERVER/jsonrpc" -d "{\"jsonrpc\":\"2.0\",\"id\":\"t\",\"method\":\"$1\",\"params\":[\"token:$COMFYUI_MANAGER_ARIA2_SECRET\"$2]}"; }
    rpc aria2.addUri ",[\"http://feeder:8000/m.bin\"],{\"dir\":\"/tmp\",\"out\":\"m.bin\"}" | grep -q result || exit 1
    sleep 10; rpc aria2.getGlobalStat "" | grep -q "\"numActive\":\"1\"" || exit 1
    while rpc aria2.getGlobalStat "" | grep -q "\"numActive\":\"1\""; do sleep 3; done
    [ "$(stat -c %s /tmp/m.bin)" -ge 40000000 ]'
  long_download "a terminal download" script -qec 'wget -q -O /tmp/w.bin http://feeder:8000/w.bin' /dev/null
  # The agent downloads inside a program that is not a known download tool.
  long_download "a download by another program" /opt/ComfyUI/venv/bin/python -c '
import urllib.request
r = urllib.request.urlopen("http://feeder:8000/")
while r.read(65536): pass'
  # What the pod log says about Manager's list must match what Manager's own log says.
  # (Manager gives up on the whole list when one of its 200-odd pages times out.)
  LISTS="$(docker logs "$T5" 2>&1 | grep '^\[comfyui-mcp/pod\] download: ComfyUI Manager')"
  if docker exec "$T5" grep -q "default cache updated: https://api.comfy.org/nodes" /var/log/comfyui-mcp/comfyui.log; then
    WANT="list of node packs is ready$"
  elif docker exec "$T5" grep -q "Cannot connect to comfyregistry" /var/log/comfyui-mcp/comfyui.log; then
    say "  note: the registry failed this time, so the pod log must say that"
    WANT="could not load the current list of node packs, so it uses an older one$"
  else
    WANT="(Manager's own log says neither)"
  fi
  if printf '%s\n' "$LISTS" | head -1 | grep -q "is loading the current list of node packs.*already works" \
     && printf '%s\n' "$LISTS" | sed -n '2,$p' | grep -q "$WANT" && [ "$(printf '%s\n' "$LISTS" | wc -l)" -eq 2 ]; then
    pass "boot 5: the pod log says that Manager's list is loading, and how that ended"
  else
    fail "boot 5: the pod log does not follow Manager's list (wanted: $WANT): ${LISTS:-nothing}"
  fi
  for _ in $(seq 1 60); do stopped && break; sleep 5; done
  if stopped && docker exec "$T5" test -e /tmp/tab-open && docker exec "$T5" grep -q '"podId":"cmcptest"' /tmp/stops \
     && docker logs "$T5" 2>&1 | grep -q 'nobody has used this pod'; then
    pass "boot 5: warned, then stopped itself, with a tab still open and all services running"
  else
    fail "boot 5: a forgotten pod did not stop itself: $(idle_status)"
    docker logs "$T5" 2>&1 | grep idle-stop | tail -20
  fi
fi
docker rm -f "cmcp-t5-$$" "cmcp-t5s-$$" >/dev/null 2>&1 || true

if [ "$FAILURES" -eq 0 ]; then
  say "ALL CHECKS PASSED — image is safe to push"
else
  say "FAILED: $FAILURES check(s) — DO NOT PUSH THIS IMAGE"
  exit 1
fi
