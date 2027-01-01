#!/bin/bash
set -euo pipefail
archive="${1:?Verified ARM64 guest archive required}"
out="${2:?New staging directory required}"
cd "$(git rev-parse --show-toplevel)"
test "$(uname -sm)" = 'Darwin arm64'
work="$PWD/.artifacts/mac-trial"
test ! -e "$out"
mkdir -p "$work"
mkdir "$work/arm-guest"
tar -C "$work/arm-guest" -xzf "$archive"
python3 scripts/mac-trial/runtime-tools.py --output "$work/tools"
python3 macos/SwiftPrototype/signing.py tools "$work/tools"
node scripts/mac-trial/stage.cjs
res="$work/resources"
cp LICENSE NOTICE NATIVE-LOCAL-NOTICE.md "$res/"
cp appliance/release-policy.json "$res/release-policy.json"
cp native-runtime/release-policy.json "$res/native-release-policy.json"
cp apple-music-downloader/utils/runv2/LICENSE "$res/third-party-licenses/runv2-LICENSE"
cp third-party-licenses/*-LICENSE "$res/third-party-licenses/"
ditto "$res" "$out"
qemu="$out/native-runtime/qemu/qemu-system-aarch64"
codesign --verify --strict "$qemu"
codesign -d --entitlements :- "$qemu" > "$work/entitlements.plist"
test "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.hypervisor' "$work/entitlements.plist")" = true
"$qemu" -accel help | grep -w hvf
