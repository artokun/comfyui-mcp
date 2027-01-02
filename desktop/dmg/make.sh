#!/bin/bash
# Puts the finished app in the .dmg people download:  make.sh <ComfyUI MCP.app> <new .dmg>
# It uses only what every Mac has, because it runs where Apple's signing keys are. Finder isn't
# needed: background.tiff and layout.DS_Store already hold the window's picture and layout.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'hdiutil detach -quiet -force "$work/disk" 2>/dev/null || true; rm -rf "$work"' EXIT
stage="$work/stage"
mkdir "$stage"
ditto "$1" "$stage/ComfyUI MCP.app"
ln -s /Applications "$stage/Applications"
cp "$here/background.tiff" "$stage/.background.tiff"
cp "$here/layout.DS_Store" "$stage/.DS_Store"
cp "$here/../src-tauri/icons/icon.icns" "$stage/.VolumeIcon.icns"
mkdir -p "$(dirname "$2")"

# On GitHub's Macs hdiutil sometimes reports "Resource busy" and works a moment later.
again() { for wait in 5 10 20 40; do "$@" && return; sleep $wait; done; "$@"; }
again hdiutil create -quiet -srcfolder "$stage" -volname "ComfyUI MCP" -fs HFS+ -format UDRW -ov "$work/draft.dmg"
# This flag makes the disk show .VolumeIcon.icns. It can only be set on the disk itself.
mkdir "$work/disk"
again hdiutil attach -quiet -nobrowse -noautoopen -mountpoint "$work/disk" "$work/draft.dmg"
xattr -wx com.apple.FinderInfo "0000000000000000040000000000000000000000000000000000000000000000" "$work/disk"
again hdiutil detach -quiet "$work/disk"
again hdiutil convert -quiet "$work/draft.dmg" -format UDZO -ov -o "$2"
