#!/usr/bin/env bash
# pod-passwords: each pod's own passwords for JupyterLab, code-server and File Browser.
#
#   pod-passwords        print them (run it in the pod's terminal)
#   pod-passwords init   at boot: make the missing ones, write the ones in use to ENV_FILE
#
# Made once per pod and kept on the volume, because the container disk is wiped
# when a pod stops. JUPYTER_PASSWORD, CODE_SERVER_PASSWORD and FILEBROWSER_PASSWORD
# on the pod win. Nothing here writes a password to the pod log.
set -uo pipefail
umask 077

STORE_DIR="${WORKSPACE:-/workspace}/.comfyui-mcp"
ENV_FILE="${POD_PASSWORDS_ENV:-/var/lib/comfyui-mcp/passwords.env}"

if [ "${1:-}" != "init" ]; then
  [ -r "${ENV_FILE}" ] || { echo "No passwords yet: the pod is still starting. Try again in a minute."; exit 1; }
  # shellcheck disable=SC1090
  . "${ENV_FILE}"
  echo "JupyterLab    (port 8888)  password: ${JUPYTER_PW}"
  echo "VS Code       (port 8081)  password: ${CODE_SERVER_PW}"
  echo "File Browser  (port 8083)  username: admin  password: ${FILEBROWSER_PW}"
  exit 0
fi

POD="$(printf '%s' "${RUNPOD_POD_ID:-local}" | tr -cd 'A-Za-z0-9_-')"
STORE="${STORE_DIR}/passwords-${POD:-local}"
mkdir -p "${STORE_DIR}" "$(dirname "${ENV_FILE}")"
chmod 700 "${STORE_DIR}" 2>/dev/null || true

stored() { sed -n "s/^$1=\([0-9a-f]\{24\}\)\$/\1/p" "${STORE}" 2>/dev/null | head -1; }
random() { od -An -N12 -tx1 /dev/urandom | tr -d ' \n'; }

J="$(stored JUPYTER)"; C="$(stored CODE_SERVER)"; F="$(stored FILEBROWSER)"
if [ -z "${J}" ] || [ -z "${C}" ] || [ -z "${F}" ]; then
  J="${J:-$(random)}"; C="${C:-$(random)}"; F="${F:-$(random)}"
  for p in "${J}" "${C}" "${F}"; do
    [ "${#p}" -eq 24 ] || { echo "could not make random passwords"; exit 1; }
  done
  # A full volume can leave an empty file, so check what was really written.
  printf 'JUPYTER=%s\nCODE_SERVER=%s\nFILEBROWSER=%s\n' "${J}" "${C}" "${F}" >"${STORE}.tmp" 2>/dev/null \
    && mv -f "${STORE}.tmp" "${STORE}" && [ "$(stored FILEBROWSER)" = "${F}" ] \
    || echo "could not save the passwords on ${STORE_DIR}; they will change at the next start"
fi

{
  printf 'JUPYTER_PW=%q\n'     "${JUPYTER_PASSWORD:-${J}}"
  printf 'CODE_SERVER_PW=%q\n' "${CODE_SERVER_PASSWORD:-${C}}"
  printf 'FILEBROWSER_PW=%q\n' "${FILEBROWSER_PASSWORD:-${F}}"
} >"${ENV_FILE}"
chmod 600 "${ENV_FILE}"
