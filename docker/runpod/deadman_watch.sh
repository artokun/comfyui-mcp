#!/usr/bin/env bash
# comfyui-mcp dead-man watchdog (pod side) — #269.
# =============================================================================
# Pods created via the runpod tool's create action carry this loop + the heartbeat server
# (deadman_server.py). While comfyui-mcp minds the pod it heartbeats every
# poll; if the beats STOP (orchestrator crash, laptop closed, network gone),
# the in-process idle auto-stop is gone too — so this loop stops the pod
# ITSELF after the grace period instead of letting it bill forever.
#
#   * beat file present + older than DEADMAN_BEAT_GRACE_S  -> stop (lost manager)
#   * NO beat file at all after DEADMAN_BOOT_GRACE_S up    -> stop (never managed:
#     covers a create whose response was lost before anyone started watching)
#
# It NEVER stops a pod set to IDLE_STOP_MINUTES=0, nor one whose own idle shutdown
# (idle_watch.py) works: that one knows whether the pod is in use. This switch acts
# only when that watcher is gone, and then takes one look for itself first.
#
# STOP (not terminate): the /workspace volume survives and the pod can be
# resumed later — same severity as the in-process idle auto-stop.
#
# Requires RUNPOD_POD_ID + DEADMAN_TOKEN in the pod env. The stop itself is
# authorized by RUNPOD_API_KEY — the POD-SCOPED key RunPod auto-injects into
# every pod (docs.runpod.io/pods/templates/environment-variables), NOT the
# owner's account key, which never leaves the orchestrator. Opt out of arming
# with `deadman:false` / RUNPOD_DEADMAN=0 at create time, or DEADMAN_DISABLE=1
# as a pod env any time. RUNPOD_GRAPHQL_ENDPOINT is overridable for tests.
# =============================================================================
set -uo pipefail

LOG_DIR="${LOG_DIR:-/var/log/comfyui-mcp}"
mkdir -p "${LOG_DIR}" 2>/dev/null || true
log() { echo "[comfyui-mcp/deadman] $(date -u +%H:%M:%S) $*" >> "${LOG_DIR}/deadman.log"; }

if [ "${DEADMAN_DISABLE:-0}" = "1" ]; then
  log "disabled (DEADMAN_DISABLE=1) — exiting"
  exit 0
fi
if [ -z "${RUNPOD_API_KEY:-}" ] || [ -z "${RUNPOD_POD_ID:-}" ]; then
  log "RUNPOD_API_KEY/RUNPOD_POD_ID not set (console-deployed pod?) — inert, exiting"
  exit 0
fi

BOOT_GRACE="${DEADMAN_BOOT_GRACE_S:-2700}"   # 45min: boot + connect window
BEAT_GRACE="${DEADMAN_BEAT_GRACE_S:-1200}"   # 20min: poll is 15s — huge slack
TICK="${DEADMAN_TICK_S:-60}"                 # check cadence (env for tests)
BEAT_FILE="${DEADMAN_BEAT_FILE:-/tmp/comfyui-mcp-deadman-beat}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IDLE_URL="${DEADMAN_IDLE_URL:-http://127.0.0.1:${IDLE_STOP_PORT:-8190}}"
UNKNOWN_HOLD="${DEADMAN_UNKNOWN_HOLD_S:-7200}"  # with no watcher: longest that a broken check holds the stop
HOLD=""
UNKNOWN_SINCE=""
START_TS="$(date +%s)"
# The container disk SURVIVES a pod stop/start, so a beat file from the previous
# boot can already be older than BEAT_GRACE — trust it and we'd stop the pod on
# the first tick instead of granting boot grace (codex finding). Always start
# from a clean slate: only beats fresher than THIS watchdog's start count.
rm -f "${BEAT_FILE}"

log "armed: boot grace ${BOOT_GRACE}s, beat grace ${BEAT_GRACE}s, tick ${TICK}s, beat file ${BEAT_FILE}"

# 0 = do not stop the pod now.
#   managed      the idle watcher works, or the pod is set to never stop: its call
#   otherwise    no watcher. Look once:
#     off/busy   set to never stop, in use, or too little can be read to tell: hold
#     unknown    hold, but only for UNKNOWN_HOLD: nothing else ends this bill
#     idle       stop
held() {
  local answer now
  answer="$(curl -s -m 10 "${IDLE_URL}/internal/decision" 2>/dev/null)"
  case "${answer}" in
    managed\ *) ;;
    *)
      answer="$(IDLE_STOP_TICK_S=30 timeout 120 python3 -I "${HERE}/idle_watch.py" check --recent "${BEAT_GRACE}" 2>/dev/null)"
      if [ -z "${answer}" ]; then
        case "${IDLE_STOP_MINUTES:-}" in 0|0.0|off|false|no|none|disabled) answer="off" ;; *) answer="unknown no answer" ;; esac
      fi ;;
  esac
  now="$(date +%s)"
  case "${answer}" in
    managed\ *|off|busy\ *) UNKNOWN_SINCE="" ;;
    unknown\ *)
      UNKNOWN_SINCE="${UNKNOWN_SINCE:-${now}}"
      if [ $(( now - UNKNOWN_SINCE )) -ge "${UNKNOWN_HOLD}" ]; then
        log "could not tell for ${UNKNOWN_HOLD}s whether the pod is in use, not waiting any longer: ${answer}"
        return 1
      fi ;;
    *) return 1 ;;
  esac
  [ "${HOLD}" = "${answer%% *}" ] || log "heartbeats are gone but the pod is not stopped: ${answer}"
  HOLD="${answer%% *}"
  return 0
}

stop_pod() {  # $1 = reason
  held && return 0
  HOLD=""
  # Keep looping on failure (transient API blip must not disarm the guard);
  # once RunPod ACCEPTS the stop the pod goes down and takes us with it.
  if bash "${HERE}/pod_stop.sh" "$1" 2>&1 | while IFS= read -r l; do log "${l}"; done; [ "${PIPESTATUS[0]}" -eq 0 ]; then
    log "stop accepted — watchdog done"
    exit 0
  fi
  log "retrying next cycle (pod still billing!)"
}

while :; do
  sleep "${TICK}"
  now="$(date +%s)"
  if [ -f "${BEAT_FILE}" ]; then
    last_beat="$(stat -c %Y "${BEAT_FILE}" 2>/dev/null || echo "${now}")"
    age=$(( now - last_beat ))
    if [ "${age}" -gt "${BEAT_GRACE}" ]; then
      stop_pod "no heartbeat for ${age}s (> ${BEAT_GRACE}s) — manager is gone"
    fi
  else
    up=$(( now - START_TS ))
    if [ "${up}" -gt "${BOOT_GRACE}" ]; then
      stop_pod "no heartbeat received within ${BOOT_GRACE}s of boot — never managed"
    fi
  fi
done
