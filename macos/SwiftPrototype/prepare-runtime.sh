#!/bin/bash
# Export only portable dependencies once. A previous standalone SwiftUI app also works.
set -euo pipefail
app="${1:?Pass an installed Apple Silicon app}"
out="${2:?Pass a new directory for the runtime}"
codesign --verify --deep --strict "$app"
src="$app/Contents/Resources"
test -x "$src/native-runtime/qemu/qemu-system-aarch64"
test -x "$src/bin/audio-tools/ffmpeg"
test -f "$src/native-runtime/bundle.json"
mkdir "$out"
mkdir "$out/bin"
for name in native-runtime bin/audio-tools third-party-licenses; do
  ditto "$src/$name" "$out/$name"
done
for name in LICENSE NOTICE NATIVE-LOCAL-NOTICE.md native-release-policy.json release-policy.json; do
  cp "$src/$name" "$out/"
done
