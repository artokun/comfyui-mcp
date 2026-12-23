#!/usr/bin/env bash
#
# deploy-dockerhub.sh — gated push of ONE version tag of the comfyui-mcp RunPod
# image. Refuses to push anything that hasn't passed test_image.sh (static +
# boot suite), then verifies what the registry ACTUALLY serves post-push.
#
#   ./deploy-dockerhub.sh <version> [<local-image-ref>]
#
#   <version>          e.g. 1.15. Must not exist on Docker Hub yet.
#   <local-image-ref>  default: artokun/comfyui-mcp-runpod:build-<version>
#
# It does NOT touch :latest or the RunPod template. Both wait until this tag has
# passed on a real GPU pod: see scripts/runpod-release.mjs, whose `push` stage
# calls this script.
set -euo pipefail

VERSION="${1:?usage: deploy-dockerhub.sh <version> [<local-image-ref>]}"
[[ "${VERSION}" =~ ^[0-9]+\.[0-9]+$ ]] || { echo "[deploy] version must look like 1.15" >&2; exit 2; }
REPO="artokun/comfyui-mcp-runpod"
SRC="${2:-${REPO}:build-${VERSION}}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Find a Python that RUNS before pushing anything. On Windows `python3` is often
# the Microsoft Store stub, which is on PATH but only prints an error.
PY=""
for c in python3 python py; do
  if "$c" -c 'import sys; sys.exit(sys.version_info < (3, 8))' >/dev/null 2>&1; then PY="$c"; break; fi
done
[ -n "${PY}" ] || { echo "[deploy] no working Python 3 for the registry check" >&2; exit 1; }

# A released tag is immutable: RunPod hosts cache per tag, so pushing new bits
# under an old tag serves two different images.
if FOUND="$(docker buildx imagetools inspect "${REPO}:${VERSION}" 2>&1)"; then
  echo "[deploy] refusing: ${REPO}:${VERSION} already exists on Docker Hub" >&2; exit 1
elif ! grep -qi 'not found' <<<"${FOUND}"; then
  echo "[deploy] could not check whether ${REPO}:${VERSION} exists: ${FOUND}" >&2; exit 1
fi

# From here on use the image's id: the tag could move to another build meanwhile.
SRC="$(docker image inspect --format '{{.Id}}' "${SRC}")"

echo "[deploy] gate 1/3: idle stop and passwords in two fresh containers…"
node "${HERE}/../../scripts/runpod-release.mjs" image-gate "${VERSION}" --image "${SRC}"

echo "[deploy] gate 2/3: test_image.sh (static + boot suite) on ${SRC}…"
"${HERE}/test_image.sh" "${SRC}"

echo "[deploy] pushing ${REPO}:${VERSION}…"
docker tag "${SRC}" "${REPO}:${VERSION}"
docker push "${REPO}:${VERSION}"

echo "[deploy] gate 3/3: verifying what the registry actually serves…"
"${PY}" "${HERE}/verify_image_remote.py" "docker.io/${REPO}:${VERSION}"

cat <<EOF
[deploy] DONE: ${REPO}:${VERSION} pushed and registry-verified. :latest is unchanged.
[deploy] NEXT, on the machine with the RunPod key:
[deploy]   node scripts/runpod-release.mjs pod-test ${VERSION} --cuda-versions 13.0,13.1,...
EOF
