#!/bin/bash
set -euo pipefail
work="${1:?Missing build directory}"
app='Apple Music Downloader.app'
version="$(plutil -extract CFBundleShortVersionString raw -o - "$work/$app/Contents/Info.plist")"
revision="$(git rev-parse --short=7 HEAD)"
image="$work/AppleMusicDownloader-$version-macOS-arm64-SwiftUI-$revision.dmg"
mkdir "$work/disk" "$work/installed"
ditto "$work/$app" "$work/disk/$app"
ln -s /Applications "$work/disk/Applications"
hdiutil create -quiet -fs HFS+ -format UDZO -volname 'Apple Music Downloader' -srcfolder "$work/disk" "$image"
codesign --force --sign - "$image"
codesign --verify --strict "$image"
hdiutil verify "$image"
mountpoint="$(mktemp -d)"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mountpoint" "$image"
trap 'hdiutil detach -quiet "$mountpoint" || true' EXIT
test "$(readlink "$mountpoint/Applications")" = /Applications
installed="$work/installed/$app"
ditto "$mountpoint/$app" "$installed"
hdiutil detach -quiet "$mountpoint"
trap - EXIT
codesign --verify --deep --strict "$installed"
res="$installed/Contents/Resources"
plutil -lint "$installed/Contents/Info.plist"
test -s "$res/AMDL.icns"
test ! -e "$res/AudioFixture"
test ! -e "$res/app.asar"
test ! -e "$res/bin/amdl-desktop"
test ! -e "$installed/Contents/Frameworks/Electron Framework.framework"
for exe in "$installed/Contents/MacOS/AMDL" "$res/bin/amdl-service" "$res/bin/audio-tools/ffmpeg" "$res/native-runtime/qemu/qemu-system-aarch64"; do
  test -x "$exe"
  lipo -archs "$exe" | grep -qw arm64
  codesign --verify --strict "$exe"
done
"$res/bin/audio-tools/ffmpeg" -version >/dev/null
python3 - "$image" "$installed" <<'PY'
import hashlib, json, pathlib, plistlib, subprocess, sys
image, app = map(pathlib.Path, sys.argv[1:])
with (app / "Contents/Info.plist").open("rb") as f:
    info = plistlib.load(f)
assert info["CFBundleExecutable"] == "AMDL"
assert info["CFBundleIdentifier"] == "io.github.andrew05213.amdl.swiftui"
digest = hashlib.sha256()
with image.open("rb") as f:
    for block in iter(lambda: f.read(1024 * 1024), b""):
        digest.update(block)
result = dict(commit=subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip(),
              name=image.name, sha256=digest.hexdigest(), bytes=image.stat().st_size,
              build=info["CFBundleVersion"], version=info["CFBundleShortVersionString"],
              bundleID=info["CFBundleIdentifier"], arch="arm64", signature="ad-hoc",
              notarized=False, mountedAndCopied=True, verifiedAfterEject=True,
              electron=False, bundledFixtures=False)
(image.parent / "install.json").write_text(json.dumps(result, indent=2) + "\n")
print(json.dumps(result))
PY
