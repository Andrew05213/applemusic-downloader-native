#!/bin/bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
test "$(uname -sm)" = 'Darwin arm64'
work="$PWD/.artifacts/mac-trial"
resources="$work/resources"
release="$work/delivery"
name='Apple Music Downloader Native'
mkdir -p "$work/app.iconset" "$release"

python3 scripts/mac-trial/runtime-tools.py --output "$work/tools"
node scripts/mac-trial/stage.cjs
version="$(node -p 'require("./package.json").version')"
go -C apple-music-downloader build -mod=readonly -trimpath -buildvcs=false \
  -ldflags="-s -w -X github.com/Andrew05213/applemusic_downloader/internal/buildinfo.Version=$version" \
  -o "$resources/bin/amdl-service" .
go -C apple-music-downloader build -mod=readonly -trimpath -buildvcs=false \
  -ldflags="-s -w -X main.version=$version" -o "$resources/bin/amdl-desktop" ./cmd/amdl-desktop
for binary in "$resources/bin/amdl-service" "$resources/bin/amdl-desktop"; do
  codesign --force --sign - "$binary"
done

for size in 16 32 128 256 512; do
  for scale in 1 2; do
    suffix=""; if [[ "$scale" = 2 ]]; then suffix='@2x'; fi
    sips -z "$((size * scale))" "$((size * scale))" src/assets/app-icon.png \
      --out "$work/app.iconset/icon_${size}x${size}${suffix}.png" >/dev/null
  done
done
iconutil -c icns "$work/app.iconset" -o "$work/app.icns"
node node_modules/electron/install.js
node_modules/.bin/electron-builder --mac dir --arm64 --config scripts/mac-trial/builder.cjs --publish never

app="$work/app/mac-arm64/$name.app"
codesign --verify --deep --strict "$app"
mkdir "$work/disk"
ditto "$app" "$work/disk/$name.app"
ln -s /Applications "$work/disk/Applications"
cp scripts/mac-trial/试用说明.txt "$work/disk/"
cp scripts/mac-trial/试用说明.txt "$release/"
build_id="${GITHUB_RUN_NUMBER:-local}.${GITHUB_RUN_ATTEMPT:-1}"
image="AppleMusicDownloader-$version-macOS-arm64-guest-$build_id.dmg"
hdiutil create -quiet -fs HFS+ -format UDZO -volname 'AMDL Mac Trial' -srcfolder "$work/disk" "$release/$image"
hdiutil verify "$release/$image"
mountpoint="$(mktemp -d)"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mountpoint" "$release/$image"
trap 'hdiutil detach -quiet "$mountpoint" || true' EXIT
test "$(readlink "$mountpoint/Applications")" = '/Applications'
mkdir "$work/installed"
installed="$work/installed/$name.app"
ditto "$mountpoint/$name.app" "$installed"
hdiutil detach -quiet "$mountpoint"
trap - EXIT
codesign --verify --deep --strict "$installed"
res="$installed/Contents/Resources"
cp "$res/native-runtime/evidence/linux-smoke.json" "$release/linux-smoke.json"
"$res/bin/amdl-desktop" --check-only --manifest "$res/native-runtime/bundle.json"
mkdir -p electron/bin
ln -s "$res/bin/audio-tools" electron/bin/audio-tools
go -C apple-music-downloader test -count=1 -json -run '^TestBundledAudioExportRoundTrip$' . > "$work/export-test.jsonl" || { cat "$work/export-test.jsonl"; exit 1; }
node - "$work/export-test.jsonl" "$release/audio-exports.json" <<'JS'
const fs = require('node:fs');
const events = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
for (const rate of [44100, 96000]) {
  if (!events.some(e => e.Action === 'pass' && e.Test === 'TestBundledAudioExportRoundTrip/' + rate)) {
    throw new Error('Installed tools were not verified at ' + rate + ' Hz');
  }
  console.log('Installed FLAC/MP3 round trip passed at ' + rate + ' Hz');
}
fs.writeFileSync(process.argv[3], JSON.stringify({
  test: 'TestBundledAudioExportRoundTrip', inputsHz: [44100, 96000],
  formats: ['flac', 'mp3'], passed: true
}, null, 2) + '\n');
JS
node scripts/mac-trial/smoke.cjs "$installed/Contents/MacOS/$name" - "$release/smoke.json"
(cd "$release" && shasum -a 256 "$image" > "$image.sha256")
