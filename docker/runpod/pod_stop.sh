#!/usr/bin/env bash
# comfyui-mcp — the ONE place that stops this pod. Used by deadman_watch.sh
# (heartbeats lost) and idle_watch.py (nobody is using the pod).
#
#   pod_stop.sh "<reason>"   exit 0 = RunPod ACCEPTED the stop; 1 = still running
#
# STOP, never terminate. Authorized by RUNPOD_API_KEY, the POD-SCOPED key RunPod
# injects into every pod, not the owner's account key. RUNPOD_GRAPHQL_ENDPOINT is
# overridable for tests. Prints what happened; the caller owns the log.
set -uo pipefail

if [ -z "${RUNPOD_API_KEY:-}" ] || [ -z "${RUNPOD_POD_ID:-}" ]; then
  echo "cannot stop: RUNPOD_API_KEY/RUNPOD_POD_ID not set"
  exit 1
fi

# Both watchers can decide at the same moment; only one request goes out at a time.
if command -v flock >/dev/null 2>&1; then
  exec 9>"${POD_STOP_LOCK:-/tmp/comfyui-mcp-pod-stop.lock}"
  flock -n 9 || { echo "another stop request is already in progress"; exit 1; }
fi

ENDPOINT="${RUNPOD_GRAPHQL_ENDPOINT:-https://api.runpod.io/graphql}"
# JSON parsing for the podStop verdict — grep can false-positive on
# {"data":{"podStop":null}} / errors[].path (codex finding); parse for real.
PYBIN="$([ -x "${COMFY_HOME:-/opt/ComfyUI}/venv/bin/python" ] && echo "${COMFY_HOME:-/opt/ComfyUI}/venv/bin/python" || command -v python3)"

# True only for a PARSED, non-null podStop result with no GraphQL errors —
# anything else (HTTP error, {"podStop":null}, errors[].path) means the pod is
# still running and the caller must keep guarding (codex finding).
stop_accepted() {  # $1 = raw GraphQL response body
  [ -n "${PYBIN}" ] || return 1
  printf '%s' "$1" | "${PYBIN}" -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
ps = (d.get("data") or {}).get("podStop")
sys.exit(0 if (not d.get("errors") and isinstance(ps, dict) and ps.get("id")) else 1)
'
}

echo "STOPPING POD ${RUNPOD_POD_ID}: ${1:-no reason given}"
out="$(curl -sS -m 20 -X POST "${ENDPOINT}" \
  -H 'content-type: application/json' \
  -H "authorization: Bearer ${RUNPOD_API_KEY}" \
  -d "{\"query\":\"mutation Stop(\$input: PodStopInput!) { podStop(input: \$input) { id desiredStatus } }\",\"variables\":{\"input\":{\"podId\":\"${RUNPOD_POD_ID}\"}}}" 2>&1)"
rc=$?
echo "podStop rc=${rc}: ${out}"
if [ "${rc}" -eq 0 ] && stop_accepted "${out}"; then
  echo "stop accepted"
  exit 0
fi
echo "stop FAILED or unconfirmed (pod still billing!)"
exit 1
