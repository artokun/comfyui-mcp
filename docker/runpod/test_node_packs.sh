#!/usr/bin/env bash
# Tests how post_start.sh updates the image's node packs (section 0.5) and puts them on
# the volume (4.5 b), with small git repositories in a scratch folder — NOT shipped.
# Needs bash, git, rsync and python3 on Linux; no container, no network.
#
#   ./test_node_packs.sh
set -u
P="$(cd "$(dirname "$0")" && pwd)/post_start.sh"
T="$(mktemp -d)"; cd "$T" || exit 1; SRV=""
trap '[ -n "$SRV" ] && kill "$SRV" 2>/dev/null; rm -rf "$T"' EXIT
export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.email t@t; git config --global user.name t
git config --global init.defaultBranch main; git config --global advice.detachedHead false
FAILED=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; sed 's/^/      | /' out; FAILED=1; fi; }

# The two sections as they are in post_start.sh, up to the panel's self-heal.
{ echo 'set -uo pipefail; log() { echo "$*"; }; step() { echo "STEP $*"; }; free_mb() { echo 1; }; WORKSPACE=x'
  sed -n '/^NODE_UPDATE_TIMEOUT_S=/,/^# 1\. Volume prep/p' "$P" | sed 's/^NODE_UPDATE_TIMEOUT_S=.*/NODE_UPDATE_TIMEOUT_S=${LIMIT:-30}/'
  sed -n '/^if \[ -n "\${NODE_UPDATE_PID}" \]; then/,/^PANEL_DIR=/p' "$P"; } > run.sh
grep -q seed_nodes run.sh && grep -q ff_baked_node run.sh || { echo "the sections were not found in $P"; exit 1; }
mkdir log
start() { LOG_DIR="$T/log" CN_SEED="$T/seed" CN_VOL="$T/vol" PANEL_AUTO_UPDATE="${AUTO:-1}" bash run.sh > out 2>&1; }

PANEL=comfyui-mcp-panel; OTHER=ComfyUI-Crystools; V=vol/$PANEL; S=seed/$PANEL; NOW=1700000000
release() {  # $1 = pack, $2 = version: a commit upstream, one day after the last one
  NOW=$((NOW + 86400))
  (cd "up/$1" && echo "$2" > version && echo "$2" > web/1.js && git add -A \
    && GIT_COMMITTER_DATE="$NOW +0000" GIT_AUTHOR_DATE="$NOW +0000" git commit -qm "$2")
}
for p in $PANEL $OTHER; do
  git init -q "up/$p"; mkdir -p "up/$p/web/js" "up/$p/folder"
  (cd "up/$p"; for i in $(seq 200); do echo "$p $i" > "web/$i.js"; done
   echo a > __init__.py; echo a > pyproject.toml; echo a > web/js/comfyui-mcp-panel.js; echo a > dropped.py; echo a > folder/x)
  release "$p" v1
done
image() {  # the image as built with the current upstream version
  rm -rf built; mkdir -p built/idle; echo i > built/idle/i
  for p in $PANEL $OTHER; do git clone -q --depth 1 "file://$T/up/$p" "built/$p"; done
}
boot() { rm -rf seed; cp -a built seed; }     # a stopped pod starts with the image's files again
offline() { for p in $PANEL $OTHER; do git -C "seed/$p" remote set-url origin "file://$T/nowhere"; done; }
version() { cat "$1/version"; }
wrote() { grep -q ": $1 files written" out; }
same() { diff -r -x .git -x mine.js "$S" "$V" >/dev/null; }

image; boot; mkdir vol; start
check "first start: everything is copied" 'same && [ -d vol/idle ] && diff -r seed/$OTHER vol/$OTHER >/dev/null && [ -z "$(ls -A vol | grep copying)" ]'
boot; start; check "restart without changes: 0 files written" 'wrote 0'

sleep 2   # versions made in the same second look alike to rsync; real ones are days apart
(cd up/$PANEL; git rm -q dropped.py; git rm -rq folder; echo f > folder; echo n > new.js); release $PANEL v2
echo mine > $V/mine.js; : > $V/web/7.js
boot; start
check "update: new files there, dropped files gone, the user's own file kept, an empty file repaired" \
  '[ $(version $V) = v2 ] && [ ! -e $V/dropped.py ] && [ -f $V/folder ] && [ -e $V/mine.js ] && same'
check "git on the volume agrees" '[ "$(git -C $V status --porcelain)" = "?? mine.js" ]'
sleep 2; boot; start   # the image's copy is updated again, so its files are newer
check "restart after the update: 0 files written" 'wrote 0 && ! grep -q WARN out'
echo cut > $V/web/6.js; boot; start; check "same version, one file cut short: repaired" 'wrote 1 && same'

boot; offline; start
check "newer on the volume, check fails: the newer one stays" '[ $(version $V) = v2 ] && [ -e $V/new.js ] && [ ! -e $V/dropped.py ] && grep -q "keeping the volume.s newer version" out'
boot; AUTO=0 start
check "newer on the volume, updates switched off: the newer one stays" '[ $(version $V) = v2 ] && grep -q "auto-update disabled" out && ! grep -q checking out'
boot; git -C $S checkout -q --detach; start
check "newer on the volume, image pinned to an older one: the newer one stays" '[ $(version $V) = v2 ] && grep -q pinned out'

: > $V/web/js/comfyui-mcp-panel.js; rm $V/web/9.js; echo changed > $V/web/8.js
boot; offline; start
check "newer on the volume with an empty and a missing file, check fails: repaired, still the newer one" \
  '[ $(version $V) = v2 ] && [ -s $V/web/js/comfyui-mcp-panel.js ] && [ -s $V/web/9.js ] && [ $(cat $V/web/8.js) = changed ]'
git -C $V checkout -q -- web/8.js

echo half > $V/web/3.js; : > vol/.$PANEL.copying
boot; offline; start
check "newer on the volume, a later update was interrupted, check fails: back to its own complete version" \
  '[ $(version $V) = v2 ] && [ "$(git -C $V status --porcelain)" = "?? mine.js" ] && [ ! -e vol/.$PANEL.copying ]'

cp -a vol keep; find $V/.git/objects -type f -exec chmod u+w {} + ; find $V/.git/objects -name '*.pack' -exec truncate -s 0 {} +; find $V/.git/objects -type f ! -path '*/pack/*' -delete
boot; offline; start
check "version on the volume cannot be read: left alone" '[ $(version $V) = v2 ] && grep -q "$PANEL: the version on the volume cannot be read" out'
: > $V/__init__.py; boot; offline; start
check "cannot be read and damaged: replaced by the image's" 'same && git -C $V log -1 >/dev/null'
rm -rf $V/.git; echo own > $V/version; boot; start
check "installed without git: left alone, even with an update" '[ $(version $V) = own ]'
rm -rf vol; mv keep vol

rm -rf $V/.git; rm $V/web/5.js; : > vol/.$PANEL.copying; boot; start
check "first copy was interrupted: finished by the next start" 'same && [ $(version $V) = v2 ] && [ ! -e vol/.$PANEL.copying ]'

sleep 2; image; boot; rm -rf vol; mkdir vol; start; release $PANEL v3; release $OTHER v3; sleep 1; image; boot; offline; start
check "older on the volume, check fails: the image's newer one replaces it" '[ $(version $V) = v3 ] && [ $(version vol/$OTHER) = v3 ] && same'

(cd $V; git checkout -q -b own; echo own > own.txt; git add own.txt; git commit -qm own); OWN=$(git -C $V rev-parse HEAD)
boot; start; check "someone's own newer commit in a pack stays" '[ $(git -C $V rev-parse HEAD) = $OWN ] && [ -e $V/own.txt ]'
git -C $V checkout -q main; git -C $V branch -qD own

python3 - "$T/port" <<'PY' >/dev/null 2>&1 &
import socket, sys
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(5); open(sys.argv[1], "w").write(str(s.getsockname()[1])); held = []
while True: held.append(s.accept())
PY
SRV=$!; until [ -s port ]; do sleep 0.2; done
boot; git -C $S remote set-url origin "http://127.0.0.1:$(cat port)/x"; B=$(date +%s); LIMIT=4 start; TOOK=$(($(date +%s) - B))
check "a download that hangs is dropped at its limit (${TOOK} s of 4)" '[ $TOOK -le 8 ] && grep -q "took longer than 4 s" out && grep -q "STEP Checking for updates" out && same && [ ! -e $S/.git/index.lock ]'
[ "$FAILED" = 0 ] && echo "all passed" || { echo "FAILED"; exit 1; }
