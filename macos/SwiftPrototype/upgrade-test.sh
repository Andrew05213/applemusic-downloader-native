#!/bin/bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
previous=3554293f28c41b532a87d198da8afeee9e17d1fb
stage="$(mktemp -d)"
git archive "$previous" macos/SwiftPrototype | tar -C "$stage" -xf -
old="$stage/macos/SwiftPrototype"
current="$PWD/macos/SwiftPrototype"
for key in CFBundleIdentifier CFBundleExecutable; do
  test "$(plutil -extract "$key" raw -o - "$old/Info.plist")" = "$(plutil -extract "$key" raw -o - "$current/Info.plist")"
done
test "$(plutil -extract CFBundleShortVersionString raw -o - "$old/Info.plist")" = 1.0.5
mkdir "$stage/profile"
cp "$current/Tests/AMDLPrototypeTests/UpgradeTests.swift" "$old/Tests/AMDLPrototypeTests/"
AMDL_WRITE_BASELINE="$stage/profile" swift test --package-path "$old" --filter UpgradeTests.testPreviousProfile
test -s "$stage/profile/library.json"
test -s "$stage/profile/downloadPlan.v1"
oldbin="$(swift build --package-path "$old" --show-bin-path)/AMDLPrototype"
test -x "$oldbin"
echo "AMDL_OLD_BINARY=$oldbin" >> "$GITHUB_ENV"
echo "AMDL_READ_BASELINE=$stage/profile" >> "$GITHUB_ENV"
