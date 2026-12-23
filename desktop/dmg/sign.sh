#!/bin/bash
# Signs the .dmg with the certificate in APPLE_CERTIFICATE and APPLE_CERTIFICATE_PASSWORD:  sign.sh <.dmg>
# Tauri removes its own keychain when the app is done, so this makes one. For a build machine only.
set -euo pipefail
work="$(mktemp -d)"
keychain="$work/dmg.keychain-db"
trap 'security delete-keychain "$keychain" 2>/dev/null || true; rm -rf "$work"' EXIT
password="$(openssl rand -hex 16)"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings "$keychain"
security unlock-keychain -p "$password" "$keychain"
(umask 077 && printf '%s' "$APPLE_CERTIFICATE" | base64 --decode > "$work/certificate.p12")
security import "$work/certificate.p12" -k "$keychain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign > /dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" > /dev/null
# codesign looks for the certificate's issuers in the listed keychains only. The list can be
# empty, which this bash (3.2) calls unset.
eval "others=($(security list-keychains -d user | tr '\n' ' '))"
security list-keychains -d user -s "$keychain" ${others[@]+"${others[@]}"}
identity="$(security find-identity -v -p codesigning "$keychain" | awk '$1 == "1)" { print $2 }')"
[ -n "$identity" ] || { echo "::error::No usable signing certificate"; exit 1; }
codesign --sign "$identity" --keychain "$keychain" --timestamp "$1"
codesign --verify --strict "$1"
