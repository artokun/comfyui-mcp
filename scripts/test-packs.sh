#!/usr/bin/env bash
# Dry-run validator for every pack's install-runpod.sh (git/curl stubbed — no
# real clones or downloads) plus the LTX kornia fix. The first run identifies
# missing weights. Stage sparse fixtures and verify a rerun needs no work.
# Used by CI (.github/workflows/packs.yml); also runnable locally on any bash
# (Linux / WSL / Git Bash). Set PYTHON to override the interpreter.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKS="$REPO/packs"
PYBIN="${PYTHON:-python3}"
fail=0

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# --- stub git + curl so nothing is fetched for real ---
BIN="$WORK/bin"; mkdir -p "$BIN"
cat > "$BIN/git" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "clone" ]; then
  dest=""; for a in "$@"; do dest="$a"; done
  mkdir -p "$dest/.git"; echo "[git] cloned $dest"
fi
exit 0
EOF
cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
echo "[curl] unexpected transfer" >&2
exit 1
EOF
# Never install a pack's extra pip dependencies into the caller's Python.
cat > "$BIN/python" <<'EOF'
#!/usr/bin/env bash
[ "$1" = "-m" ] && [ "$2" = "pip" ] && [ "$3" = "install" ]
EOF
chmod +x "$BIN/git" "$BIN/curl" "$BIN/python"

for dir in "$PACKS"/*/; do
  sh="${dir%/}/install-runpod.sh"
  [ -f "$sh" ] || continue
  name="$(basename "$dir")"
  root="$WORK/$name"; mkdir -p "$root/custom_nodes" "$root/models"

  echo "== $name: first run =="
  if ( cd "$root" && PATH="$BIN:$PATH" PYTHON="$BIN/python" bash "$sh" ) > "$WORK/r1.log" 2>&1; then
    echo "   [FAIL] reported success with missing weights"; fail=1
  fi
  nodes=$(find "$root/custom_nodes" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
  models=$(find "$root/models" -type f | wc -l | tr -d ' ')
  # Expected node count is derived from the generated installer itself (one
  # `clone` invocation per custom_nodes entry). A pack may legitimately declare
  # zero custom nodes (all nodes native to core ComfyUI) — assert the installer
  # staged exactly what it declares rather than a blanket >=1.
  want_nodes=$(grep -cE '^clone ' "$sh" || true)
  want_models=$(grep -cE '^check_model ' "$sh" || true)
  missing=$(grep -cF '[NEEDED]' "$WORK/r1.log" || true)
  echo "   nodes=$nodes/$want_nodes missing=$missing/$want_models"
  if [ "$nodes" -ne "$want_nodes" ] || [ "$models" -ne 0 ] || [ "$missing" -ne "$want_models" ] ||
      grep -qF '[curl]' "$WORK/r1.log" || ! grep -qF "apply_manifest with {\"pack\":\"$name\"}" "$WORK/r1.log"; then
    cat "$WORK/r1.log"
    echo "   [FAIL] expected node setup + model discovery only"; fail=1
  fi

  # Simulate the requested MCP install without network access or disk usage.
  "$PYBIN" - "$root" "$WORK/r1.log" <<'PYTHON'
import pathlib, sys
root = pathlib.Path(sys.argv[1])
for line in pathlib.Path(sys.argv[2]).read_text().splitlines():
    if line.startswith("[NEEDED] "):
        path = root / line[len("[NEEDED] "):]
        assert path.resolve().is_relative_to((root / "models").resolve())
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as model:
            model.truncate(104857600)
PYTHON

  echo "== $name: second run (idempotency) =="
  ( cd "$root" && PATH="$BIN:$PATH" PYTHON="$BIN/python" bash "$sh" ) > "$WORK/r2.log" 2>&1
  redo=$(grep -cE '^\[(git|curl)\]' "$WORK/r2.log" || true)
  if [ "$redo" -ne 0 ]; then
    echo "   [FAIL] second run re-did $redo actions (expected 0)"; fail=1
  else
    echo "   OK no-op"
  fi
done

# --- LTX kornia fix ---
fix="$PACKS/ltx-2.3/fix-ltxvideo-kornia.sh"
if [ -f "$fix" ]; then
  echo "== ltx-2.3 kornia fix =="
  ltx="$WORK/kornia/custom_nodes/ComfyUI-LTXVideo"; mkdir -p "$ltx"
  cat > "$ltx/pyramid_blending.py" <<'EOF'
import torch
import torch.nn.functional as F
from kornia.geometry.transform.pyramid import (
    build_pyramid,
    pad,
    upscale_double,
)
EOF
  ( cd "$WORK/kornia" && PYTHON="$PYBIN" bash "$fix" ) > /dev/null
  if ! grep -q 'pad = F.pad' "$ltx/pyramid_blending.py"; then
    echo "   [FAIL] pad = F.pad not added"; fail=1
  fi
  if grep -qE '^[[:space:]]*pad,[[:space:]]*$' "$ltx/pyramid_blending.py"; then
    echo "   [FAIL] broken kornia pad import still present"; fail=1
  fi
  ( cd "$WORK/kornia" && PYTHON="$PYBIN" bash "$fix" ) > /dev/null  # must be idempotent
  echo "   OK"
fi

if [ "$fail" -ne 0 ]; then echo "PACK TESTS FAILED"; exit 1; fi
echo "ALL PACK TESTS PASSED"
