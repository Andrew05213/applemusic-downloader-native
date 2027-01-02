#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
if [[ "$(uname -sm)" != 'Darwin arm64' ]]; then
  echo "Requires an Apple Silicon Mac with macOS 15+ and Xcode 16+." >&2
  exit 1
fi
mode=interactive
case "${1:-}" in
  --smoke) mode=smoke; shift ;;
  --dmg) mode=dmg; shift ;;
esac
cd "$here"
python3 -B "$here/signing.py" preflight
mkdir -p .build
work="$(mktemp -d "$here/.build/probe.XXXXXXXX")"
assets="${1:-$here/.build/arm64-runtime}"
if [[ -d "$assets/Contents/Resources" ]]; then
  bash "$here/prepare-runtime.sh" "$assets" "$work/runtime"
  assets="$work/runtime"
fi
[[ -x "$assets/bin/audio-tools/ffmpeg" && -x "$assets/native-runtime/qemu/qemu-system-aarch64" ]] || {
  echo "Provide the staged ARM64 runtime directory." >&2
  exit 2
}
if [[ "$mode" == smoke ]]; then
  PATH="$assets/bin/audio-tools:$PATH" python3 "$here/fixture.py"
  fixture="$here/.build/AudioFixture"
  swift test 2>&1 | tee "$work/xctest.log"
fi
swift build -c release --product AMDLPrototype
binary="$(swift build -c release --show-bin-path)/AMDLPrototype"
root="$(git -C "$here" rev-parse --show-toplevel)"
module="$root/apple-music-downloader"
version="$(python3 "$here/version.py")"
if [[ "$mode" == smoke ]]; then
  if [[ "${AMDL_SOAK_SAMPLES:-12}" == 180 ]]; then
    python3 -B "$here/regression.py" suites "$work" "$module" "$assets/bin/audio-tools"
  else
    go -C "$module" test -mod=readonly -count=1 ./internal/nativeruntime ./internal/transfer ./internal/config ./utils/task
    go -C "$module" test -mod=readonly -count=1 -run 'Folder|DownloadPreferences|Filename|Preview|NativePlayer|HistoryPages|Summary|ItemPage|Diagnostic|Retry|SingleSong|PlaylistMetadata|MetadataLanguage|RestartRecovery' ./internal/motionartwork .
  fi
fi
app="$work/Apple Music Downloader.app"
resources="$app/Contents/Resources"
mkdir -p "$resources/bin" "$app/Contents/MacOS" "$work/AMDL.iconset"
cp "$binary" "$app/Contents/MacOS/AMDL"
cp "$here/Info.plist" "$app/Contents/Info.plist"
plutil -replace CFBundleVersion -string "${GITHUB_RUN_NUMBER:-1}.${GITHUB_RUN_ATTEMPT:-1}" "$app/Contents/Info.plist"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    suffix=""; if [[ "$scale" = 2 ]]; then suffix='@2x'; fi
    sips -z "$((size * scale))" "$((size * scale))" "$root/src/assets/app-icon.png" \
      --out "$work/AMDL.iconset/icon_${size}x${size}${suffix}.png" >/dev/null
  done
done
iconutil -c icns "$work/AMDL.iconset" -o "$resources/AMDL.icns"
ditto "$assets/bin/audio-tools" "$resources/bin/audio-tools"
go -C "$module" build -mod=readonly -trimpath -buildvcs=false \
    -ldflags="-s -w -X github.com/Andrew05213/applemusic_downloader/internal/buildinfo.Version=$version" \
    -o "$resources/bin/amdl-service" .
python3 "$here/signing.py" sign "$resources/bin/amdl-service"
ditto "$assets/native-runtime" "$resources/native-runtime"
ditto "$assets/third-party-licenses" "$resources/third-party-licenses"
for notice in LICENSE NOTICE NATIVE-LOCAL-NOTICE.md native-release-policy.json release-policy.json; do
  cp "$assets/$notice" "$resources/"
done
mkdir -p "$root/.artifacts"
licenses="$(mktemp -d "$root/.artifacts/mac-go.XXXXXXXX")"
GOMODCACHE="$(go -C "$module" env GOMODCACHE)" node "$root/native-runtime/collect-go-licenses.js" \
  "$licenses/service-go" "$resources/bin/amdl-service"
ditto "$licenses/service-go" "$resources/service-go"
cp "$here/MAC-NOTICE.txt" "$resources/MAC-NOTICE.txt"
python3 -B "$here/notices.py" "$resources"
# Sign the outer app only. Re-signing QEMU or its libraries changes manifest hashes.
python3 "$here/signing.py" sign "$app"
codesign --verify --deep --strict "$app"
echo "App: $app"
if [[ "$mode" == interactive ]]; then
  open -n "$app"
else
  bash "$here/package.sh" "$work"
  if [[ "$mode" == smoke ]]; then
    installed="$work/installed/Apple Music Downloader.app"
    AMDL_CAPTURE_DIR="$work" AMDL_FIXTURE_DIR="$fixture" \
      "$installed/Contents/MacOS/AMDL" --smoke | tee "$work/smoke.json"
    [[ "$(plutil -extract passed raw -o - "$work/smoke.json")" == true ]]
    if [[ "${AMDL_REQUIRE_HVF:-0}" == 1 ]]; then
      python3 -B "$here/release_review.py" "$work" --require-hvf
    else
      python3 -B "$here/release_review.py" "$work"
    fi
  fi
fi
