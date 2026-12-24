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
git config --global include.path "$T/offline"
FAILED=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; sed 's/^/      | /' out; FAILED=1; fi; }

# The two sections as they are in post_start.sh, up to the panel's self-heal.
{ echo 'set -uo pipefail; log() { echo "$*"; }; step() { echo "STEP $*"; }; free_mb() { echo 1; }; WORKSPACE=.; PANEL_REPO=file:///nowhere; PANEL_REF='
  sed -n '/^NODE_UPDATE_TIMEOUT_S=/,/^# 1\. Volume prep/p' "$P" | sed 's/^NODE_UPDATE_TIMEOUT_S=.*/NODE_UPDATE_TIMEOUT_S=${LIMIT:-30}/'
  sed -n '/^if \[ -n "\${NODE_UPDATE_PID}" \]; then/,/^# Zero-byte sweep/p' "$P"; } > run.sh
sed -i "s|^WORKSPACE=.*||; s|WORKSPACE=\.;|WORKSPACE='$T';|" run.sh; grep -q seed_nodes run.sh && grep -q ff_baked_node run.sh || { echo "the sections were not found in $P"; exit 1; }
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
  : > offline; rm -rf built; mkdir -p built/idle; echo i > built/idle/i
  for p in $PANEL $OTHER; do git clone -q --depth 1 "file://$T/up/$p" "built/$p"; done
}
boot() { rm -rf seed offline; : > offline; cp -a built seed; }     # a stopped pod starts with the image's files again
redirect() { git config --file "$T/offline" "url.$1.insteadOf" "file://$T/up/"; }     # the packs' addresses stay the same
offline() { rm -f offline; redirect "file://$T/nowhere/"; }
version() { cat "$1/version"; }
wrote() { grep -q ": $1 files written" out; }
same() { diff -r -x .git -x mine.js "$S" "$V" >/dev/null; }

head_of() { git -C "$1" rev-parse HEAD; }
fresh() { rm -rf vol node-pack-backups; mkdir vol; boot; start; }                 # a volume with the image's version
older() { rm -rf vol node-pack-backups; mkdir vol; boot; offline; start; boot; }   # a volume with the image's built-in version
withdraw() { NOW=$((NOW + 5)); git -C "up/$PANEL" reset -q --hard "$1"; }         # main set back
backups() { ls node-pack-backups 2>/dev/null | wc -l; }
clean() { [ -z "$(ls -A .cache/comfyui-mcp/new)" ] && [ ! -e $V/.git/cmcp-update ] && [ ! -e $V/.git/index.lock ]; }

image; fresh
check "first start: everything is copied" 'same && [ -d vol/idle ] && diff -r seed/$OTHER vol/$OTHER >/dev/null && clean'
boot; start; check "restart without changes: 0 files written" 'wrote 0'

sleep 2   # versions made in the same second look alike; real ones are days apart
V1=$(head_of up/$PANEL)
(cd up/$PANEL; git rm -q dropped.py; git rm -rq folder; echo f > folder; echo n > new.js); release $PANEL v2; V2=$(head_of up/$PANEL)
echo mine > $V/mine.js; : > $V/web/7.js
boot; start
check "update: new files there, dropped files gone, the user's own file kept, an empty file repaired" \
  '[ $(version $V) = v2 ] && [ ! -e $V/dropped.py ] && [ -f $V/folder ] && [ -e $V/mine.js ] && same && clean'
check "only the changed files were written" 'wrote 4'
check "git on the volume agrees" '[ "$(git -C $V status --porcelain)" = "?? mine.js" ] && [ $(git -C $V symbolic-ref --short HEAD) = main ] && [ $(git -C $V rev-parse origin/main) = $V2 ] && git -C $V fsck >/dev/null 2>&1'
sleep 2; boot; start; check "restart after the update: 0 files written" 'wrote 0 && ! grep -q WARN out'

echo "-- the check gives no answer"
boot; offline; start
check "newer on the volume, check fails: the newer one stays" '[ $(version $V) = v2 ] && grep -q "keeping the volume.s newer version" out'
boot; AUTO=0 start
check "newer on the volume, updates switched off: the newer one stays" '[ $(version $V) = v2 ] && grep -q "auto-update disabled" out && ! grep -q checking out'
: > $V/web/js/comfyui-mcp-panel.js; rm $V/web/9.js; boot; offline; start
check "newer on the volume with an empty and a missing file: repaired, still the newer one" 'same_as_v2() { [ -z "$(git -C $V status --porcelain -uno)" ]; }; [ $(version $V) = v2 ] && same_as_v2'
rm -rf $V/.git; boot; offline; start
check "pack without git: left alone" '[ $(version $V) = v2 ] && grep -q "$PANEL: the version on the volume cannot be read" out && [ $(backups) = 0 ]'
: > $V/__init__.py; boot; offline; start
check "pack without git and damaged: replaced, the old folder is kept" '[ $(version $V) = v1 ] && same && [ -e node-pack-backups/$PANEL-*/mine.js ]'

echo "-- the check succeeds, or the image is pinned"
fresh; withdraw $V1; boot; start
check "main set back: the volume follows it to the older version" '[ $(version $V) = v1 ] && [ $(head_of $V) = $V1 ] && [ -e $V/dropped.py ] && [ -e $V/folder/x ] && [ ! -e $V/new.js ] && same'
withdraw $V2; boot; start; boot; git -C $S checkout -q --detach; start
check "image pinned to an older version: the volume gets it" '[ $(version $V) = v1 ] && same && grep -q pinned out && ! git -C $V symbolic-ref -q HEAD'
boot; start; check "and back to main with an image that is not pinned" '[ $(version $V) = v2 ] && [ $(git -C $V symbolic-ref --short HEAD) = main ] && same'
rm -rf $V/.git; echo old > $V/version; echo mine > $V/mine.js; boot; start
check "pack without git: updated, the old folder is kept" '[ $(version $V) = v2 ] && same && [ -e node-pack-backups/$PANEL-*/mine.js ]'

echo "-- a person's own files"
own() { release $PANEL "$1"; boot; start; }                                       # a newer release, then a start
fresh; echo edit > $V/web/8.js; own v3
check "edited file that the release does not change: kept, and updated around it" '[ $(version $V) = v3 ] && [ $(cat $V/web/8.js) = edit ] && grep -q "1 file(s) on the volume were changed by hand" out'
echo edit > $V/version; own v4
check "edited file that the release changes: the pack stays" '[ $(cat $V/version) = edit ] && [ $(cat $V/web/1.js) = v3 ] && grep -q "would overwrite" out'
fresh; echo mine > $V/added.txt; git -C $V add added.txt; own v5
check "file added with git add: kept, and updated" '[ $(version $V) = v5 ] && [ $(cat $V/added.txt) = mine ]'
echo mine > $V/later.js; echo theirs > up/$PANEL/later.js; own v6
check "own file with the name of a new one: the pack stays" '[ $(cat $V/later.js) = mine ] && [ $(version $V) = v5 ] && grep -q "would overwrite" out'
fresh; (cd $V; echo own > own.txt; git add own.txt; git commit -qm own); OWN=$(head_of $V); own v7
check "own commit on main, then a newer release: the pack stays" '[ $(head_of $V) = $OWN ] && [ -e $V/own.txt ] && grep -q "commits that are not in" out'
fresh; (cd $V; git checkout -q -b own; echo own > own.txt; git add own.txt; git commit -qm own); OWN=$(head_of $V); own v8
check "own commit on its own branch: the pack stays" '[ $(head_of $V) = $OWN ] && [ -e $V/own.txt ]'
git -C $V checkout -q main; own v9
check "own branch, but main in use: updated, the branch is still complete" '[ $(version $V) = v9 ] && [ $(git -C $V show own:own.txt) = own ] && git -C $V fsck >/dev/null 2>&1'
rm -rf work; mv $V work; ln -s ../work $V; echo x > work/mine.js; B=$(head_of work); own v10
check "the folder is a link: nothing in it changes" '[ -L $V ] && [ $(head_of work) = $B ] && [ -e work/mine.js ] && grep -q "is a link" out'

fork() { rm -rf fork; mkdir fork; git clone -q --bare up/$PANEL fork/$PANEL; git -C $V remote set-url origin "file://$T/fork/$PANEL"; }
fresh; fork; (cd $V; echo own > own.txt; git add own.txt; git commit -qm own; git push -q -f origin main; git fetch -q origin main:refs/remotes/origin/main 2>/dev/null); OWN=$(head_of $V); own v10a
check "own fork with a pushed commit: nothing changes" '[ $(head_of $V) = $OWN ] && [ -e $V/own.txt ] && [ $(git -C $V rev-parse main) = $OWN ] && grep -q "another repository (fork/" out'
fresh; git -C $V remote set-url origin "git@example.com:UP/$PANEL.git"; own v10b
check "the same repository, written differently: updated" '[ $(version $V) = v10b ]'
fresh; (cd $V; echo own > own.txt; git add own.txt; git commit -qm own; git tag mine; git tag v1.2.3; git pack-refs --all); OWN=$(head_of $V); own v10c
check "own commit with own tags: the pack stays" '[ $(head_of $V) = $OWN ] && [ -e $V/own.txt ]'
fresh; echo "*.cfg" >> $V/.git/info/exclude; echo mine > $V/my.cfg; echo theirs > up/$PANEL/my.cfg; own v10d
check "an ignored file with the name of a new one: the pack stays" '[ $(cat $V/my.cfg) = mine ] && [ $(version $V) != v10d ] && grep -q "would overwrite" out'
fresh; echo v10e > $V/version; git -C $V add version; echo more > $V/version; own v10e
check "staged like the release, then edited: the pack stays" '[ $(cat $V/version) = more ] && [ $(cat $V/web/1.js) != v10e ]'
fresh; echo mine > $V/spot; mkdir up/$PANEL/spot; echo a > up/$PANEL/spot/a; own v10f
check "own file where the release has a folder: the pack stays" '[ $(cat $V/spot) = mine ]'
fresh; mkdir $V/place; echo mine > $V/place/a; echo x > up/$PANEL/place; own v10g
check "own folder where the release has a file: the pack stays" '[ $(cat $V/place/a) = mine ]'
for what in panel other; do
  p=$PANEL; [ $what = panel ] || p=$OTHER
  fresh; rm -rf vol/$p/.git; echo old > vol/$p/version; rm -rf .cache/comfyui-mcp/new; : > .cache/comfyui-mcp/new; boot; start
  check "pack without git, the new copy fails ($what): the old one stays in use" '[ $(version vol/$p) = old ] && [ $(backups) = 0 ] && grep -q "had errors" out'
  rm -f .cache/comfyui-mcp/new
done

echo "-- another copy of the panel"
printf '[project]\nname = "comfyui-agent-panel"\n' > up/$PANEL/pyproject.toml; release $PANEL v11; image; fresh
mkdir away; mv $V away/; cp -r away/$PANEL vol/comfyui-agent-panel; rm -rf vol/comfyui-agent-panel/.git; boot; start
check "folder moved away, panel installed through Manager: exactly one panel" '[ ! -e $V ] && [ -s vol/comfyui-agent-panel/__init__.py ] && [ $(grep -l "comfyui-agent-panel" vol/*/pyproject.toml | wc -l) = 1 ] && grep -q "not added" out'
rm -rf seed; mkdir seed; start; check "the same without the image's copy" '[ ! -e $V ] && ! grep -q self-healing out'
mv vol/comfyui-agent-panel vol/comfyui-agent-panel.disabled; boot; start; check "the other one is disabled: the image's is added" 'same'
mv vol/comfyui-agent-panel.disabled vol/other; own v12
check "two panels already there: neither changes, and the log says so" '[ $(version $V) = v11 ] && grep -q "on the volume twice" out'

echo "-- interrupted, blocked, damaged"
fresh; release $PANEL v13; boot; start; T13=$(head_of $V)
git -C $V reset -q --hard HEAD; B=$(git -C built/$PANEL rev-parse HEAD); echo "$B $T13 main" > $V/.git/cmcp-update; printf v1 > $V/version; : > $V/web/1.js
git -C $V update-ref refs/heads/main $B; for l in index HEAD shallow refs/heads/main refs/cmcp/image; do : > $V/.git/$l.lock; done; echo edit > $V/web/8.js; boot; offline; start
check "update was interrupted, now without an answer: finished, an edit elsewhere is kept" '[ $(version $V) = v13 ] && [ $(cat $V/web/1.js) = v13 ] && [ $(cat $V/web/8.js) = edit ] && clean'
resume() {  # an update from the built-in version to v13 that stopped halfway
  rm -rf vol; cp -a half vol; }
rm -rf half; older; git -C $V fetch -q --depth 1 origin main; B=$(head_of $V); echo "$B $T13 main" > $V/.git/cmcp-update; [ "$B" != "$T13" ] || echo "FAIL  the resume cases start from the wrong version"
printf v1 > $V/version; echo v13 > $V/web/1.js; mv vol half
resume; (cd $V; echo own > own.txt; git add own.txt; git commit -qm own); OWN=$(head_of $V); boot; start
check "interrupted, then an own commit: it stays" '[ $(head_of $V) = $OWN ] && [ -e $V/own.txt ] && [ ! -e $V/.git/cmcp-update ]'
resume; (cd $V; git checkout -q -b tmp; echo own > own.txt; git add own.txt; git commit -qm own; git branch -f main tmp; git checkout -q --detach $B 2>/dev/null); boot; start
check "interrupted, then main moved to an own commit: main stays" '[ $(git -C $V rev-parse main) = $(git -C $V rev-parse tmp) ]'
resume; (cd $V; git checkout -q -b own; echo own > own.txt; git add own.txt; git commit -qm own); OWN=$(head_of $V); boot; start
check "interrupted, then an own commit on its own branch: still on that branch" '[ $(git -C $V symbolic-ref --short HEAD) = own ] && [ $(head_of $V) = $OWN ]'
resume; echo edit > $V/web/1.js; boot; start
check "interrupted, then an edit to a file of the release: it stays" '[ $(cat $V/web/1.js) = edit ] && grep -q "cannot be finished, because web/1.js" out'
resume; echo staged > $V/web/1.js; git -C $V add web/1.js; echo v13 > $V/web/1.js; boot; start
check "interrupted, then other content staged: it stays" '[ "$(git -C $V show :web/1.js)" = staged ]'
resume; echo "$B 1234567890123456789012345678901234567890 main" > $V/.git/cmcp-update; git -C $V checkout -q -- .; boot; start
check "the note names a commit that is missing: normal update" '[ $(version $V) = v13 ] && same && clean'
for l in index HEAD shallow packed-refs refs/heads/main refs/remotes/origin/main refs/cmcp/image; do
  older; mkdir -p $V/.git/${l%/*} 2>/dev/null; mkdir -p $V/.git/refs/cmcp; : > $V/.git/$l.lock; boot; start
  check "leftover $l.lock: updated" '[ $(version $V) = v13 ] && grep -q "is now" out && same && clean'
done
rm -rf vol; mkdir -p vol .cache/comfyui-mcp/new/$PANEL/web; echo half > .cache/comfyui-mcp/new/$PANEL/web/3.js; echo x > .cache/comfyui-mcp/new/$PANEL/extra; boot; start
check "first copy was interrupted: complete at the next start" 'same && [ ! -e $V/extra ] && clean'
fresh; rm vol/idle/i; mkdir -p vol/idle/i/full; release $PANEL v14; boot; start    # a folder where a file must go
check "a failure in another folder: reported, both packs are complete" 'grep -q "had errors" out && [ $(version $V) = v14 ] && clean'
rm -rf $V; cp -r up/$PANEL $V; rm -rf $V/.git; echo manager > $V/version; boot; offline; start
check "then the panel is replaced by hand: it stays" '[ $(version $V) = manager ]'
rm -rf vol/idle
fresh; find $V -type f -exec truncate -s 0 {} + 2>/dev/null; chmod -R u+w $V; find $V -type f -exec truncate -s 0 {} +; boot; offline; start
check "every file is empty, git's too: replaced by the image's" 'same'
image; fresh; release $PANEL v15; boot
git config --global --add safe.directory "$T/$S"; git config --global --add safe.directory "$T/$S/.git"; git config --global --add safe.directory "$T/seed/$OTHER"; git config --global --add safe.directory "$T/seed/$OTHER/.git"
for p in $PANEL $OTHER; do git config --global --add safe.directory "$T/up/$p/.git"; git config --global --add safe.directory "$T/up/$p"; done
export GIT_TEST_ASSUME_DIFFERENT_OWNER=1; git -C $V status >/dev/null 2>&1 && echo "note: this git ignores the owner test"; start
unset GIT_TEST_ASSUME_DIFFERENT_OWNER
check "the volume's files belong to another user: updated in place" '[ $(version $V) = v15 ] && same && [ $(backups) = 0 ]'

python3 - "$T/port" <<'PY' >/dev/null 2>&1 &
import socket, sys
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(5); open(sys.argv[1], "w").write(str(s.getsockname()[1])); held = []
while True: held.append(s.accept())
PY
SRV=$!; until [ -s port ]; do sleep 0.2; done
boot; redirect "http://127.0.0.1:$(cat port)/"; B=$(date +%s); LIMIT=4 start; TOOK=$(($(date +%s) - B))
check "a download that hangs is dropped at its limit (${TOOK} s of 4)" '[ $TOOK -le 8 ] && grep -q "took longer than 4 s" out && grep -q "STEP Checking for updates" out && [ $(version $V) = v15 ] && [ ! -e $S/.git/index.lock ]'
[ "$FAILED" = 0 ] && echo "all passed" || { echo "FAILED"; exit 1; }
