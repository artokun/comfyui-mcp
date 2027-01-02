#!/usr/bin/env bash
# Tests how post_start.sh updates the image's node packs (section 0.5) and puts them on
# the volume (4.5 b), with small git repositories in a scratch folder — NOT shipped.
# Needs bash, git, rsync and python3 on Linux; no container, no network. Volumes of image
# 1.17 are made with its own start script, from this repository's history or, outside a
# checkout, from the file in $START_117.
#
#   ./test_node_packs.sh
set -u
P="$(cd "$(dirname "$0")" && pwd)/post_start.sh"
T="$(mktemp -d)"
if [ -n "${START_117:-}" ]; then cp "$START_117" "$T/start117"; else git -C "$(dirname "$P")" show f7812b2f:./post_start.sh > "$T/start117"; fi || exit 1
cd "$T" || exit 1; SRV=""
trap '[ -n "$SRV" ] && kill "$SRV" 2>/dev/null; rm -rf "$T"' EXIT
export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.email t@t; git config --global user.name t
git config --global init.defaultBranch main; git config --global advice.detachedHead false
git config --global include.path "$T/offline"
FAILED=0
bad() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; sed 's/^/      | /' out; FAILED=1; fi; }

# The two sections as they are in post_start.sh, up to the panel's self-heal.
{ echo 'set -uo pipefail; log() { echo "$*"; }; step() { echo "STEP $*"; }; free_mb() { echo "${FREE:-100000}"; }; mv() { case "${SWAP:-}$*" in fail*/new/*) return 1 ;; kill*/new/*|late*/old/*-previous) kill -9 $$ ;; esac; command mv "$@"; }; rsync() { command rsync "$@"; local rc=$?; [ -z "${EDIT:-}" ] || echo edit > "$EDIT"; return $rc; }; WORKSPACE=.; PANEL_REPO=${REPO:-file:///nowhere}; PANEL_REF='
  sed -n '/^NODE_UPDATE_TIMEOUT_S=/,/^# 1\. Volume prep/p' "$P" | sed 's/^NODE_UPDATE_TIMEOUT_S=.*/NODE_UPDATE_TIMEOUT_S=${LIMIT:-30}/'
  sed -n '/^if \[ -n "\${NODE_UPDATE_PID}" \]; then/,/^# Zero-byte sweep/p' "$P"; } > run.sh
sed -i "s|^WORKSPACE=.*||; s|WORKSPACE=\.;|WORKSPACE='$T';|" run.sh; grep -q seed_nodes run.sh && grep -q ff_baked_node run.sh || { echo "the sections were not found in $P"; exit 1; }
{ echo 'set -uo pipefail; log() { echo "$*"; }; free_mb() { echo 1; }'; sed -n '/^# (b) Seed\/refresh the baked/,/^# (b\.2)/p' start117; } > run117.sh
grep -q 'cp -rf "${CN_SEED}/." "${CN_VOL}/"' run117.sh && grep -q 'reset --hard' run117.sh || { echo "1.17's copy step was not found"; exit 1; }
mkdir log
start117() { LOG_DIR="$T/log" CN_SEED="$T/seed" CN_VOL="$T/vol" WORKSPACE="$T" PANEL_AUTO_UPDATE=1 bash run117.sh > out117 2>&1; }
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
same() { diff -r -x .git -x __pycache__ "$S" "$V" >/dev/null; }

head_of() { git -C "$1" rev-parse HEAD; }
fresh() { rm -rf vol node-pack-backups; mkdir vol; boot; start; }                 # a volume with the image's version
older() { rm -rf vol node-pack-backups; mkdir vol; boot; offline; start; boot; }   # a volume with the image's built-in version
withdraw() { NOW=$((NOW + 5)); git -C "up/$PANEL" reset -q --hard "$1"; }         # main set back
backups() { ls node-pack-backups 2>/dev/null | grep -vc -- '-previous$'; }        # folders that are never deleted
PREV=node-pack-backups/$PANEL-previous
note() { git -C "${1:-$V}" config --local cmcp.installed; }
clean() { [ -z "$(ls -A .cache/comfyui-mcp/new .cache/comfyui-mcp/old 2>/dev/null | grep -v :)" ] && [ ! -e $V/.git/index.lock ]; }
own() { release $PANEL "$1"; boot; start; }                                       # a newer release, then a start
snap() { (cd "${1:-$V}" && find . -printf '%p %y %l\n' | sort && find . -type f -print0 | sort -z | xargs -0 sha1sum) | sha1sum; }
N=100
kept() {  # $1 = name, $2 = the reason in the log. After a new release, nothing in the pack has changed
  local before; before="$(snap)"; N=$((N + 1)); own "r$N"
  AFTER="$(snap)" BEFORE="$before" WHY="$2"
  check "$1: left alone" '[ "$BEFORE" = "$AFTER" ] && [ "$(version $S)" = r$N ] && grep -q "^$PANEL is NOT updated.*$WHY.*To update it, move $T/$V out of custom_nodes" out && [ $(grep -c "^$PANEL" out) = 1 ] && [ $(backups) = 0 ] && clean'
}
updated() {  # the same, but the pack is replaced, and the old folder is kept: as the previous one, or ($2 = own) in a folder of its own
  local before; before="$(snap)"; N=$((N + 1)); own "r$N"
  BEFORE="$before" KEPT="$PREV"; [ "${2:-}" != own ] || KEPT="$(ls -d node-pack-backups/$PANEL-2* | tail -1)"
  check "$1: updated" '[ "$(version $V)" = r$N ] && same && grep -q "^$PANEL on the volume is now" out && [ "$(note)" = "$(head_of $S)" ] && [ "$(snap "$KEPT")" = "$BEFORE" ] && clean'
}
start_117() { rm -rf vol node-pack-backups; mkdir vol; image; boot; offline; start117; }   # a 1.17 volume with the built-in version
# A 1.17 volume whose last start had no network: the built-in version, plus add.js of a later one.
# $1 = what a person did after the first start. $2 = true: with network. Some versions of git
# then fail to update, others manage it; both must end well.
leftover() {
  git -C up/$PANEL rm -q add.js 2>/dev/null; release $PANEL "a$N"; rm -rf vol node-pack-backups; mkdir vol; image
  release $PANEL "b$N"; echo "add $N" > up/$PANEL/add.js; release $PANEL "c$N"; boot; start117
  [ "$(version $V)" = "c$N" ] || bad "the first 1.17 start did not update"
  eval "${1:-:}"; release $PANEL "d$N"; boot; ${2:-offline}; start117; : > offline
  [ -n "${2:-}" ] || { [ "$(version $V)" = "a$N" ] && [ "$(git -C $V status --porcelain add.js)" = "?? add.js" ] || bad "add.js is not left over"; }
}

image; fresh
check "first start: everything is copied" 'same && [ -d vol/idle ] && diff -r -x config seed/$OTHER vol/$OTHER >/dev/null && [ "$(note)" = "$(head_of $V)" ] && clean'
boot; start; check "restart without changes: 0 files written" 'wrote 0'

V1=$(head_of up/$PANEL)
(cd up/$PANEL; git rm -q dropped.py; git rm -rq folder; echo f > folder; echo n > new.js; printf '__pycache__/\n*.cfg\n' > .gitignore; : > empty.py); release $PANEL v2; V2=$(head_of up/$PANEL)
boot; start
check "update: new files there, dropped files gone" '[ $(version $V) = v2 ] && [ ! -e $V/dropped.py ] && [ -f $V/folder ] && same && clean && [ $(backups) = 0 ]'
check "git on the volume agrees" '[ -z "$(git -C $V status --porcelain)" ] && [ $(git -C $V symbolic-ref --short HEAD) = main ] && [ $(git -C $V rev-parse origin/main) = $V2 ] && git -C $V fsck >/dev/null 2>&1'
boot; start; check "restart after the update: 0 files written" 'wrote 0 && ! grep -q WARN out'

echo "-- the check gives no answer"
boot; offline; start
check "newer on the volume, check fails: the newer one stays" '[ $(version $V) = v2 ] && grep -q "keeping the volume.s newer version" out'
boot; AUTO=0 start
check "newer on the volume, updates switched off: the newer one stays" '[ $(version $V) = v2 ] && grep -q "auto-update disabled" out && ! grep -q checking out'
: > $V/web/js/comfyui-mcp-panel.js; rm $V/web/9.js; boot; offline; start
check "newer on the volume with an empty and a missing file: repaired, still the newer one" '[ -z "$(git -C $V status --porcelain)" ] && [ $(version $V) = v2 ] && [ $(backups) = 1 ] && clean'
rm -rf node-pack-backups $V/.git; boot; offline; start
check "pack without git: left alone" '[ $(version $V) = v2 ] && grep -q "$PANEL is NOT updated.*git data is missing" out && [ $(backups) = 0 ]'
boot; start; check "the same after a successful check" '[ ! -e $V/.git ] && grep -q "$PANEL is NOT updated.*git data is missing" out && [ $(backups) = 0 ]'
echo mine > $V/mine.js; : > $V/__init__.py; boot; offline; start
check "pack without git and damaged: replaced, the old folder is kept" '[ $(version $V) = v1 ] && same && [ -e node-pack-backups/$PANEL-*/mine.js ]'

echo "-- the check succeeds, or the image is pinned"
fresh; withdraw $V1; boot; start
check "main set back: the volume follows it to the older version" '[ $(version $V) = v1 ] && [ $(head_of $V) = $V1 ] && [ -e $V/dropped.py ] && [ -e $V/folder/x ] && [ ! -e $V/new.js ] && same'
withdraw $V2; boot; start; boot; git -C $S checkout -q --detach; start
check "image pinned to an older version: the volume gets it" '[ $(version $V) = v1 ] && same && grep -q pinned out && ! git -C $V symbolic-ref -q HEAD'
boot; start; check "and back to main with an image that is not pinned" '[ $(version $V) = v2 ] && [ $(git -C $V symbolic-ref --short HEAD) = main ] && same'

echo "-- exactly what the start put there"
fresh; updated "nothing touched"
fresh; mkdir -p $V/__pycache__ $V/web/__pycache__; echo x > $V/__pycache__/a.pyc; echo x > $V/web/__pycache__/b.pyc; updated "only __pycache__ added"
fresh; git -C $V remote set-url origin "git@example.com:UP/$PANEL.git"; updated "the same repository, written differently"
fresh; find $V -type f -exec touch {} +; updated "only the files' dates differ"
for l in index HEAD shallow packed-refs refs/heads/main refs/remotes/origin/main; do
  fresh; : > $V/.git/$l.lock; updated "leftover $l.lock"
done

echo "-- a person's own work"
COMMIT='echo own > own.txt; git add own.txt; git commit -qm own'
fresh; echo edit > $V/web/8.js; kept "edited file" "1 file(s) in it were changed or added (web/8.js)"
fresh; F=$V/web/8.js; touch -r $F stamp; sed -i 's/8/9/' $F; touch -r stamp $F; kept "edit that keeps the file's size and date" "web/8.js"
fresh; echo mine > $V/mine.js; kept "own new file" "(mine.js)"
fresh; mkdir $V/mine; echo mine > $V/mine/a; kept "own new folder" "(mine/a)"
fresh; echo mine > $V/added.txt; git -C $V add added.txt; kept "file added with git add" "(added.txt)"
fresh; echo x > $V/version; git -C $V add version; echo more > $V/version; kept "staged, then edited" "(version)"
fresh; echo x > $V/web/8.js; git -C $V add web/8.js; git -C $V show HEAD:web/8.js > $V/web/8.js; kept "staged, then changed back" "(web/8.js)"
fresh; echo mine > $V/my.cfg; kept "a file the pack's .gitignore names" "(my.cfg)"
fresh; echo "*.own" >> $V/.git/info/exclude; echo mine > $V/my.own; kept "a file the person's own exclude list names" "(my.own)"
fresh; : > $V/web/8.js; git -C $V add web/8.js; kept "emptied on purpose and staged" "(web/8.js)"
fresh; echo mine > $V/web/8.js; git -C $V add web/8.js; : > $V/web/8.js; kept "staged, then emptied" "(web/8.js)"
fresh; echo edit > $V/web/8.js; git -C $V update-index --assume-unchanged web/8.js; kept "edit hidden with assume-unchanged" "hidden from git"
fresh; echo edit > $V/web/8.js; git -C $V update-index --skip-worktree web/8.js; kept "edit hidden with skip-worktree" "hidden from git"
fresh; echo edit > $V/web/8.js; git -C $V stash -q; kept "stashed edit" "commits of its own (stash)"
fresh; (cd $V; eval "$COMMIT"); kept "own commit on main" "not on the repository.s main"
fresh; (cd $V; git checkout -q -b own; eval "$COMMIT"); kept "own commit on its own branch" "not on the repository.s main"
fresh; (cd $V; git checkout -q -b own; eval "$COMMIT"; git checkout -q main); kept "own branch, but main in use" "commits of its own (heads/own)"
fresh; (cd $V; eval "$COMMIT"; git reset -q --hard HEAD~1); kept "own commit, then set back" "commits were made in it"
fresh; (cd $V; eval "$COMMIT"; git tag mine; git tag v1.2.3; git pack-refs --all); kept "own commit with own tags" "not on the repository.s main"
fresh; (cd $V; git checkout -q --detach; eval "$COMMIT"; git tag mine; git checkout -q main; rm .git/logs/HEAD); kept "own commit that only a tag holds" "commits of its own (tags/mine)"
fresh; git -C $V worktree add -q --detach "$T/tree" 2>/dev/null; kept "a second work folder" "git worktree"; rm -rf tree
fresh; git -C $V remote add me "file://$T/me"; kept "a remote of its own" "another git remote"
rm -rf fork; mkdir fork; git clone -q --bare up/$PANEL fork/$PANEL; git -C fork/$PANEL config receive.shallowUpdate true
fresh; git -C $V remote set-url origin "file://$T/fork/$PANEL"; kept "a fork without own commits" "another repository (fork/$PANEL)"
fresh; (cd $V; git remote set-url origin "file://$T/fork/$PANEL"; eval "$COMMIT"; git push -q -f origin main && git fetch -q origin && [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || bad "the fork does not have the commit"); kept "a fork with a pushed commit" "another repository (fork/$PANEL)"
start_117; git -C $V remote set-url origin "file://$T/fork/$PANEL"; kept "a fork on a volume from 1.17" "another repository (fork/$PANEL)"
fresh; (cd $V; eval "$COMMIT"; git stash list; echo x > web/8.js; git stash -q; git reset -q --hard HEAD~1); echo 1234567890123456789012345678901234567890 > $V/.git/refs/heads/gone; kept "a stash, and a branch whose commit is missing" "git reports an error"
fresh; echo x > $V/web/8.js; git -C $V stash -q; : > $V/.git/refs/stash; kept "a stash whose file is empty" "git reports an error"
for u in https://SECRET@host/repo https://me:SECRET@host/o/repo https://me:SEC@SECRET@host/repo SECRET@host:repo "https://host/o/repo?token=SECRET"; do
  fresh; git -C $V remote set-url origin "$u"; own "s$((N += 1))"
  check "no login data in the log (${u})" 'grep -q "NOT updated.*it comes from another repository (" out && ! grep -qi secret out log/*'
done

echo "-- updated by hand"
fresh; release $PANEL m1; git -C $V pull -q origin main; [ "$(version $V)" = m1 ] || bad "pull"; updated "git pull"
fresh; release $PANEL m2; (cd $V; git fetch -q; git merge -q origin/main); [ "$(version $V)" = m2 ] || bad "merge"; updated "fetch and merge, as fast-forward"
fresh; release $PANEL m3; (cd $V; git pull -q origin main; git checkout -q --detach HEAD~1); updated "an older official commit checked out"
fresh; release $PANEL m4; (cd $V; eval "$COMMIT"; git pull -q --no-rebase --no-edit origin main); kept "an own commit, then git pull" "not on the repository.s main"
fresh; release $PANEL m5; (cd $V; eval "$COMMIT"; git reset -q --hard HEAD~1; git pull -q origin main); kept "an own commit, set back, then git pull" "commits were made in it"
fresh; release $PANEL m6; (cd $V; git pull -q origin main; echo edit > web/8.js); kept "git pull, then an edit" "(web/8.js)"
fresh; rm -rf work; mv $V work; ln -s ../work $V; B=$(snap work); own link
check "the folder is a link: nothing in it changes" '[ -L $V ] && [ "$(snap work)" = "$B" ] && grep -q "is a link" out'

echo "-- volumes from 1.17, made with its own start script"
start_117; updated "never updated there" own
check "and the folder of its own is not deleted by later updates" '[ $(backups) = 1 ]'
updated "the next release"; check "both copies are there" '[ $(backups) = 1 ] && [ -d $PREV ]'
start_117; release $PANEL "u$N"; boot; start117; [ "$(version $V)" = "u$N" ] || bad "1.17 did not update"; updated "updated there" own
start_117; : > offline; release $PANEL "f$N"; git -C $V fetch -q --depth 1 origin main; [ "$(git -C $V rev-parse origin/main)" = "$(head_of up/$PANEL)" ] || bad "nothing was fetched"; updated "the last update stopped after the download" own
leftover; updated "a file of a later version is left over" own
leftover : true; updated "two releases between the starts, with network" own
leftover; echo mine > $V/mine.js; kept "a leftover file and an own one" "1 file(s) in it were changed or added (mine.js)"
leftover; echo edit >> $V/add.js; kept "an edited leftover file" "(add.js)"
leftover '(cd $V; eval "$COMMIT")'; kept "a leftover file and one of an own commit that 1.17 lost sight of" "(own.txt)"
leftover '(cd $V; echo own > web/8.js; git commit -qam own); OWN=$(head_of $V)'; ! grep -rq $OWN $V/.git/refs $V/.git/packed-refs $V/.git/logs && git -C $V cat-file -e $OWN || bad "the commit still has a name"
updated "an own commit to a file of the pack, which 1.17 undid" own; check "its commit is in the kept folder" '[ "$(git -C node-pack-backups/$PANEL-2* show $OWN:web/8.js)" = own ]'
image; fresh; (cd $V; echo own > web/8.js; git commit -qam own); OWN=$(head_of $V); boot; start117; updated "from 1.18 back to 1.17 and again to 1.18, with an own commit" own
check "its commit is in the kept folder" '[ "$(git -C node-pack-backups/$PANEL-2* show $OWN:web/8.js)" = own ]'
start_117; echo edit > $V/web/8.js; kept "with an edited file" "(web/8.js)"
start_117; (cd $V; eval "$COMMIT"); kept "with an own commit" "not on the repository.s main"

echo "-- another copy of the panel"
printf '[project]\nname = "comfyui-agent-panel"\n' > up/$PANEL/pyproject.toml; release $PANEL v11; image; fresh
rm -rf away; mkdir away; mv $V away/; cp -r away/$PANEL vol/comfyui-agent-panel; rm -rf vol/comfyui-agent-panel/.git; boot; start
check "folder moved away, panel installed through Manager: exactly one panel" '[ ! -e $V ] && [ -s vol/comfyui-agent-panel/__init__.py ] && [ $(grep -l "comfyui-agent-panel" vol/*/pyproject.toml | wc -l) = 1 ] && grep -q "not added" out'
rm -rf seed; mkdir seed; start; check "the same without the image's copy" '[ ! -e $V ] && ! grep -q self-healing out'
mv vol/comfyui-agent-panel vol/comfyui-agent-panel.disabled; boot; start; check "the other one is disabled: the image's is added" 'same'
mv vol/comfyui-agent-panel.disabled vol/other; own v12
check "two panels already there: neither changes, and the log says so" '[ $(version $V) = v11 ] && grep -q "on the volume twice" out'

echo "-- the new copy cannot be made or put in place"
image; older; B=$(snap); release $PANEL v13; T13=$(head_of up/$PANEL)
boot; FREE=50 start; check "no space: the old one stays" '[ "$(snap)" = "$B" ] && grep -q "needs 1.. MB free on the volume, there are 50 MB" out && grep -q "had errors" out && clean'
boot; SWAP=fail start; check "the swap fails: the old one is back" '[ "$(snap)" = "$B" ] && grep -q "had errors" out && clean'
boot; SWAP=kill start; check "the pod stops in the middle of the swap (test: the pack is away)" '[ ! -e $V ] && [ -d .cache/comfyui-mcp/old/$PANEL ]'
boot; offline; start; check "and the next start brings it back" '[ "$(snap)" = "$B" ] && clean'
boot; start; check "then it is updated" '[ $(version $V) = v13 ] && same && clean'
older; boot; start; B=$(snap $PREV); own v13c; B2=$(snap $PREV); check "only the last replaced copy is kept" '[ "$B" != "$B2" ] && [ "$(version $PREV)" = v13 ] && [ $(backups) = 0 ] && [ $(ls node-pack-backups | wc -l) = 1 ]'
B=$(snap $PREV); release $PANEL v13d; boot; SWAP=fail start; check "the swap fails: the last replaced copy stays too" '[ "$(snap $PREV)" = "$B" ]'
B=$(snap); boot; SWAP=late start; check "the pod stops after the swap, before the old folder is filed (test)" '[ $(version $V) = v13d ] && [ -d .cache/comfyui-mcp/old/$PANEL ]'
boot; start; check "the next start files it" '[ "$(snap $PREV)" = "$B" ] && clean'
older; mkdir -p .cache/comfyui-mcp/new/$PANEL/.git .cache/comfyui-mcp/new/$PANEL/web; echo half > .cache/comfyui-mcp/new/$PANEL/web/3.js; echo x > .cache/comfyui-mcp/new/$PANEL/extra; : > .cache/comfyui-mcp/new/$PANEL/.git/index.lock; boot; start
check "a new copy was interrupted: thrown away and made again" '[ $(version $V) = v13d ] && same && [ ! -e $V/extra ] && clean'
older; echo edit > $V/web/8.js; mkdir -p .cache/comfyui-mcp/new/$PANEL; cp -a up/$PANEL/. .cache/comfyui-mcp/new/$PANEL/; kept "interrupted, then an edit" "(web/8.js)"
older; (cd $V; eval "$COMMIT"); mkdir -p .cache/comfyui-mcp/new/$PANEL; kept "interrupted, then an own commit" "not on the repository.s main"
older; B=$(snap); boot; : > $S/web/5.js; git -C $S config remote.origin.url "file://$T/up/$PANEL"; offline; git -C $S -c user.name=x commit -qam broken; echo wrong > $S/web/6.js; touch .cache/none; git -C $S checkout -q --detach; start
check "the image's copy is not what its git says: the old one stays" '[ "$(snap)" = "$B" ] && grep -q "the new copy is not complete" out && clean'
older; release $PANEL v13b; boot; EDIT=$V/web/8.js start
check "a file is edited while the new copy is made: the old one stays" '[ $(version $V) != v13b ] && [ $(cat $V/web/8.js) = edit ] && grep -q "NOT updated.*(web/8.js)" out && clean'
for p in $PANEL $OTHER; do
  older; : > vol/$p/__init__.py; B=$(snap vol/$p); boot; FREE=50 start
  [ $p = $PANEL ] || check "damaged pack, no space ($p): the old folder stays where it is" '[ "$(snap vol/$p)" = "$B" ] && [ $(backups) = 0 ]'
  boot; start; check "damaged pack ($p): replaced, the old folder is kept" '[ -s vol/$p/__init__.py ] && [ $(ls -d node-pack-backups/$p-2* | wc -l) = 1 ] && clean'
done
older; : > $V/web/8.js; rm $V/web/9.js; echo mine > $V/mine.js; kept "damaged small files and an own one" "(mine.js), and 2 are missing or empty"
older; : > $V/__init__.py; echo mine > $V/mine.js; (cd $V; eval "$COMMIT"); boot; start
check "damaged main file and own work: replaced, the work is in the backup" '[ $(version $V) = r$N ] && same && [ -e node-pack-backups/$PANEL-*/mine.js ] && [ "$(git -C node-pack-backups/$PANEL-* show HEAD:own.txt)" = own ]'
fresh; rm vol/idle/i; mkdir -p vol/idle/i/full; release $PANEL v14; boot; start    # a folder where a file must go
check "a failure in another folder: reported, both packs are complete" 'grep -q "had errors" out && [ $(version $V) = v14 ] && clean'
rm -rf vol/idle
fresh; chmod -R u+w $V; find $V -type f -exec truncate -s 0 {} +; boot; offline; start
check "every file is empty, git's too: replaced by the image's" 'same && [ $(backups) = 1 ]'
rm -rf vol node-pack-backups seed; mkdir vol seed; : > offline; REPO="file://$T/up/$PANEL" start; check "panel cloned by the self-heal: its commit is noted" '[ -n "$(note)" ] && [ "$(note)" = "$(head_of $V)" ]'
image; fresh; release $PANEL v15; boot
for p in "$S" "seed/$OTHER" "up/$PANEL" "up/$OTHER"; do git config --global --add safe.directory "$T/$p"; git config --global --add safe.directory "$T/$p/.git"; done
export GIT_TEST_ASSUME_DIFFERENT_OWNER=1; git -C $V status >/dev/null 2>&1 && echo "note: this git ignores the owner test"; start
unset GIT_TEST_ASSUME_DIFFERENT_OWNER
check "the volume's files belong to another user: updated" '[ $(version $V) = v15 ] && same && [ $(backups) = 0 ]'

python3 - "$T/port" <<'PY' >/dev/null 2>&1 &
import socket, sys
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(5); open(sys.argv[1], "w").write(str(s.getsockname()[1])); held = []
while True: held.append(s.accept())
PY
SRV=$!; until [ -s port ]; do sleep 0.2; done
boot; redirect "http://127.0.0.1:$(cat port)/"; B=$(date +%s); LIMIT=4 start; TOOK=$(($(date +%s) - B))
check "a download that hangs is dropped at its limit (${TOOK} s of 4)" '[ $TOOK -le 8 ] && grep -q "took longer than 4 s" out && grep -q "STEP Checking for updates" out && [ $(version $V) = v15 ] && [ ! -e $S/.git/index.lock ]'
[ "$FAILED" = 0 ] && echo "all passed" || { echo "FAILED"; exit 1; }
