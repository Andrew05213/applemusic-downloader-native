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
  swift test
fi
swift build -c release --product AMDLPrototype
binary="$(swift build -c release --show-bin-path)/AMDLPrototype"
# Guest 4.4 predates the mainline folder and motion-cover options. Apply only
# those changes in an isolated source copy; leave the signed source app intact.
root="$(git -C "$here" rev-parse --show-toplevel)"
stage="macos/SwiftPrototype/.build/$(basename "$work")"
git -C "$root" archive HEAD apple-music-downloader | tar -xf - -C "$work"
git -C "$root" apply --directory="$stage" "$here/SettingsSupport.patch"
git -C "$root" apply --directory="$stage" "$here/LibraryCovers.patch"
git -C "$root" apply --unidiff-zero --directory="$stage" "$here/HistoryLyrics.patch"
module="$work/apple-music-downloader"
go -C "$module" test -mod=readonly -run 'Folder|DownloadPreferences|Filename|Preview|NativePlayer|HistoryPages|Summary|ItemPage' ./internal/config ./internal/motionartwork .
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
    -ldflags="-s -w -X github.com/Andrew05213/applemusic_downloader/internal/buildinfo.Version=1.0.5" \
    -o "$resources/bin/amdl-service" .
codesign --force --sign - "$resources/bin/amdl-service"
ditto "$assets/native-runtime" "$resources/native-runtime"
ditto "$assets/third-party-licenses" "$resources/third-party-licenses"
for notice in LICENSE NOTICE NATIVE-LOCAL-NOTICE.md native-release-policy.json release-policy.json; do
  cp "$assets/$notice" "$resources/"
done
# Sign the outer app only. Re-signing QEMU or its libraries changes manifest hashes.
codesign --force --sign - "$app"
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
  fi
fi
