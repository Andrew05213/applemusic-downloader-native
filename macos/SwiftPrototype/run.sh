#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
if [[ "$(uname -sm)" != 'Darwin arm64' ]]; then
  echo "Requires an Apple Silicon Mac with macOS 15+ and Xcode 16+." >&2
  exit 1
fi
mode=interactive
if [[ "${1:-}" == '--smoke' ]]; then mode=smoke; shift; fi
if [[ $# != 1 || ! -d "$1/Contents/Resources" ]]; then
  echo 'Usage: bash run.sh [--smoke] "/path/to/Apple Music Downloader Native.app"' >&2
  exit 2
fi
sourceApp="$(cd "$1" && pwd -P)"
cd "$here"
assets="$sourceApp/Contents/Resources"
codesign --verify --deep --strict "$sourceApp"
[[ -x "$assets/bin/amdl-service" && -x "$assets/native-runtime/qemu/qemu-system-aarch64" ]] || {
  echo "Use the ARM64 guest build, not trial-2.1." >&2
  exit 1
}
fixture="$here/AudioFixture"
if [[ ! -f "$fixture/study-4/receipt.json" ]]; then
  PATH="$assets/bin/audio-tools:$PATH" python3 "$here/fixture.py"
  fixture="$here/.build/AudioFixture"
fi
swift test
swift build --product AMDLPrototype
binary="$(swift build --show-bin-path)/AMDLPrototype"
work="$(mktemp -d "$here/.build/probe.XXXXXXXX")"
app="$work/AMDL Prototype.app"
resources="$app/Contents/Resources"
mkdir -p "$resources" "$app/Contents/MacOS"
cp "$binary" "$app/Contents/MacOS/AMDLPrototype"
cp "$here/Info.plist" "$app/Contents/Info.plist"
ditto "$fixture" "$resources/AudioFixture"
ditto "$assets/bin" "$resources/bin"
ditto "$assets/native-runtime" "$resources/native-runtime"
ditto "$assets/third-party-licenses" "$resources/third-party-licenses"
for notice in LICENSE NOTICE NATIVE-LOCAL-NOTICE.md native-release-policy.json release-policy.json; do
  cp "$assets/$notice" "$resources/"
done
# Sign the outer prototype only. Re-signing QEMU or its libraries changes manifest hashes.
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
echo "App: $app"
if [[ "$mode" == smoke ]]; then
  echo "Report: $work/smoke.json"
  AMDL_CAPTURE_DIR="$work" "$app/Contents/MacOS/AMDLPrototype" --smoke | tee "$work/smoke.json"
  [[ "$(plutil -extract passed raw -o - "$work/smoke.json")" == true ]]
else
  open -n "$app"
fi
