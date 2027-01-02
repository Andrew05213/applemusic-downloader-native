#!/bin/bash
set -euo pipefail
work="${1:?Missing build directory}"
app='Apple Music Downloader.app'
version="$(plutil -extract AMDLVersion raw -o - "$work/$app/Contents/Info.plist")"
image="$work/AppleMusicDownloader-$version-macOS-arm64.dmg"
here="$(cd "$(dirname "$0")" && pwd -P)"
mkdir "$work/installed"
python3 -m venv "$work/dmg-tools"
"$work/dmg-tools/bin/python" -m pip install --disable-pip-version-check --only-binary=:all: 'dmgbuild==1.6.5'
swift "$here/Installer.swift" "$work/background.png"
AMDL_APP="$work/$app" AMDL_BACKGROUND="$work/background.png" \
  "$work/dmg-tools/bin/dmgbuild" -s "$here/disk-layout.py" 'Apple Music Downloader' "$image"
python3 "$here/signing.py" image "$image" "$work/notary.json"
codesign --verify --strict "$image"
hdiutil verify "$image"
mountpoint="$(mktemp -d)"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mountpoint" "$image"
trap 'hdiutil detach -quiet "$mountpoint" || true' EXIT
test "$(readlink "$mountpoint/Applications")" = /Applications
test -s "$mountpoint/.DS_Store"
test -s "$mountpoint/.background.png" || test -s "$mountpoint/.background.tiff" || find "$mountpoint" -maxdepth 2 -iname '*background*' -type f | grep -q .
installed="$work/installed/$app"
python3 "$here/lifecycle.py" "$mountpoint/$app" "$work"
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
qemu="$res/native-runtime/qemu/qemu-system-aarch64"
codesign -d --entitlements :- "$qemu" > "$work/installed-entitlements.plist"
test "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.hypervisor' "$work/installed-entitlements.plist")" = true
test "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.cs.allow-jit' "$work/installed-entitlements.plist")" = true
accelerators="$("$qemu" -accel help)"
grep -qw hvf <<< "$accelerators"
grep -qw tcg <<< "$accelerators"
"$res/bin/audio-tools/ffmpeg" -version >/dev/null
python3 -B "$here/audit.py" "$installed" "$work/audit.json"
python3 - "$image" "$installed" <<'PY'
import hashlib, json, os, pathlib, plistlib, subprocess, sys
image, app = map(pathlib.Path, sys.argv[1:])
with (app / "Contents/Info.plist").open("rb") as f:
    info = plistlib.load(f)
assert info["CFBundleExecutable"] == "AMDL"
assert info["CFBundleIdentifier"] == "io.github.andrew05213.amdl.swiftui"
digest = hashlib.sha256()
with image.open("rb") as f:
    for block in iter(lambda: f.read(1024 * 1024), b""):
        digest.update(block)
notary = json.loads((image.parent / "notary.json").read_bytes())
result = dict(commit=subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip(),
              name=image.name, sha256=digest.hexdigest(), bytes=image.stat().st_size,
              build=info["CFBundleVersion"], version=info["AMDLVersion"],
              hvfEntitlement=True, jitEntitlement=True, finderLayout=True, accelerators=["hvf","tcg"],
              bundleID=info["CFBundleIdentifier"], arch="arm64", signature="Developer ID" if os.getenv("AMDL_DEVELOPER_ID") else "ad-hoc",
              lifecycle=json.loads((image.parent / "lifecycle.json").read_bytes()),
              gatekeeper=json.loads((image.parent / "audit.json").read_bytes())["gatekeeper"],
              notarized=notary["accepted"], imageChecks=notary, mountedAndCopied=True, verifiedAfterEject=True,
              electron=False, bundledFixtures=False)
(image.parent / "install.json").write_text(json.dumps(result, indent=2) + "\n")
image.with_suffix(".dmg.sha256").write_text(digest.hexdigest() + "  " + image.name + "\n")
print(json.dumps(result))
PY
