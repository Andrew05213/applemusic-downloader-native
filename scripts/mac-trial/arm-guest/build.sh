#!/usr/bin/env bash
set -euo pipefail
umask 022
export LC_ALL=C TZ=UTC
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
cd "$repo"
if [[ $# != 2 ]]; then echo 'usage: build.sh VERIFIED_GUEST_EXPORT NEW_OUTPUT' >&2; exit 2; fi
old=$(realpath "$1")
out=$(realpath -m "$2")
[[ ! -e "$out" ]] || { echo "output already exists: $out" >&2; exit 1; }
mkdir -p "$(dirname "$out")"
work=$(mktemp -d)
delivery=$(mktemp -d "$(dirname "$out")/arm-guest.XXXXXXXX")
trap 'rm -rf -- "$work" "$delivery"' EXIT
root=$work/root
pkgs=$work/packages
kernel=6.1.0-51-arm64
mkdir -p "$root"/{bin,dev,proc,sys,data,run,tmp,etc,usr/local/android} "$pkgs" "$delivery"/{guest,notices,evidence}
chmod 1777 "$root/tmp"

# The caller verifies the Actions archive digest before extracting it. Check
# every entry in its source receipt again before admitting any upstream bytes.
node - "$old" <<'JS'
const dir=process.argv[2], path=require('node:path');
const {verifyGuestExport}=require('./electron/native-cloud-guest');
const {hash}=require('./electron/native-package');
const expected=process.env.AMDL_INPUT_COMMIT ?? '62b53de797fed594f23a47695f9db5eba5be6941';
verifyGuestExport(dir,expected,hash(path.join(dir,'guest-export.json')));
JS
jq -r '.[] | [.name,.version,.sha256,.url] | @tsv' "$here/packages.json" > "$work/packages.tsv"
while IFS=$'\t' read -r name version sha url; do
  deb="$work/$name.deb"
  curl --fail --location --retry 4 --retry-all-errors --max-time 480 --output "$deb" "$url"
  echo "$sha  $deb" | sha256sum --check -
  test "$(dpkg-deb -f "$deb" Architecture)" = arm64
  test "$(dpkg-deb -f "$deb" Version)" = "$version"
  test "$(dpkg-deb -f "$deb" Package)" = "$name"
  dpkg-deb -x "$deb" "$pkgs"
  dpkg-deb -f "$deb" > "$delivery/evidence/$name.control"
  copyright="$pkgs/usr/share/doc/$name/copyright"
  if [[ -f "$copyright" ]]; then install -m 0644 "$copyright" "$delivery/notices/$name.copyright"; fi
done < "$work/packages.tsv"
cp "$here/packages.json" "$delivery/evidence/debian-inputs.json"
cp -R "$old/notices/." "$delivery/notices/"
install -m 0644 "$old/guest/data.img" "$delivery/guest/data.img"
# Extract only the read-only x86 userspace; none of the old kernel, drivers,
# agent, init, state or devices belongs in this ARM guest.
(cd "$root"; gzip -dc "$old/guest/initramfs.cpio.gz" | cpio --quiet -idm --no-absolute-filenames 'system' 'system/*' 'etc/resolv.conf' 'usr/local/android/cert.pem')
test -s "$root/system/bin/linker64" && test -s "$root/system/bin/lite" && test -s "$root/usr/local/android/cert.pem"
test -z "$(find "$root/data" -mindepth 1 -print -quit)"
install -m 0755 "$pkgs/bin/busybox" "$root/bin/busybox"
ln -s busybox "$root/bin/sh"
install -m 0755 "$pkgs/usr/bin/qemu-x86_64-static" "$root/bin/qemu-x86_64"
# Reuse Debian's exact x86_64 magic/mask. Only the interpreter's guest path
# changes. The executable is always opened by name, without credential flags.
sed -E 's@:[^:]+:[A-Z]*$@:/bin/qemu-x86_64:F@' "$pkgs/usr/lib/binfmt.d/qemu-x86_64.conf" |
  grep '^:qemu-x86_64:.*:/bin/qemu-x86_64:F$' > "$root/etc/binfmt-x86_64"
install -m 0755 "$here/init.sh" "$root/init"
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go -C apple-music-downloader build -mod=readonly -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o "$root/bin/amdl-guest" ./cmd/amdl-guest
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o "$root/bin/probe-x86_64" "$here/probe.go"
x86_64-linux-gnu-as "$here/probe-android.S" -o "$work/probe.o"
x86_64-linux-gnu-ld -pie -e _start --hash-style=both --export-dynamic --dynamic-linker /system/bin/linker64 \
  --allow-shlib-undefined "$work/probe.o" -L"$root/system/lib64" -l:libc.so -o "$root/bin/probe-android"
readelf -l "$root/bin/probe-android" | grep 'interpreter: /system/bin/linker64'
readelf -d "$root/bin/probe-android" | grep 'Shared library: \[libc.so\]'
readelf -h "$root/bin/amdl-guest" | grep AArch64

# Resolve from this specific kernel, independent of the runner kernel. insmod
# in this order avoids relying on BusyBox's compressed module index support.
depmod -b "$pkgs" "$kernel"
for mod in virtio_pci virtio_mmio virtio_blk virtio_net qemu_fw_cfg ext4 binfmt_misc crc32c_generic; do
  modprobe -d "$pkgs" -S "$kernel" --show-depends "$mod"
done > "$work/depends"
awk '$1 == "insmod" && !seen[$2]++ {print $2}' "$work/depends" > "$work/modules"
: > "$root/etc/boot-modules"
while IFS= read -r file; do
  [[ "$file" = "$pkgs/lib/modules/$kernel/"* ]] || { echo "unexpected module: $file" >&2; exit 1; }
  rel=${file#"$pkgs"}; target="$root$rel"
  mkdir -p "$(dirname "$target")"
  case "$file" in
    *.xz) rel=${rel%.xz}; xz -dc "$file" > "$root$rel" ;;
    *.zst) rel=${rel%.zst}; zstd -qdc "$file" > "$root$rel" ;;
    *.gz) rel=${rel%.gz}; gzip -dc "$file" > "$root$rel" ;;
    *.ko) cp "$file" "$target" ;;
    *) echo "unexpected module suffix: $file" >&2; exit 1 ;;
  esac
  echo "$rel" >> "$root/etc/boot-modules"
done < "$work/modules"

python3 "$here/receipt.py" kernel "$pkgs/boot/vmlinuz-$kernel" "$delivery/guest/vmlinuz"
epoch=$(jq -r '.sourceDateEpoch' native-runtime/inputs.lock.json)
find "$root" -exec touch -h -d "@$epoch" '{}' +
(cd "$root"; find . -print0 | sort -z | cpio --null -o -H newc --reproducible --owner=0:0 --quiet | gzip -n -6) > "$delivery/guest/initramfs.cpio.gz"
python3 "$here/receipt.py" seal "$old" "$root" "$delivery"
mv -T "$delivery" "$out"
