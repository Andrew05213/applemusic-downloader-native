#!/usr/bin/env bash
set -euo pipefail
umask 022
export LC_ALL=C TZ=UTC
: "${SOURCE_DATE_EPOCH:?}"
release=6.12.118+deb13-arm64
stage=/native-build/guest-root
system=/native-build/system-root
source=/native-build/source
armroot=/native-build/arm64-rootfs
kernel_root=/native-build/kernel-root
busybox_root=/native-build/busybox-root
rm -rf "$stage" "$system" "$kernel_root" "$busybox_root" /out
mkdir -p "$stage"/{bin,dev,proc,sys,data,system,tmp,run,etc,usr/local/android,lib/modules} /out/guest /out/notices /out/evidence
chmod 1777 "$stage/tmp"

test "$(dpkg-deb -f /native-build/kernel.deb Package)" = linux-image-6.12.118+deb13-arm64
test "$(dpkg-deb -f /native-build/kernel.deb Version)" = 6.12.118-1
test "$(dpkg-deb -f /native-build/kernel.deb Architecture)" = arm64
test "$(dpkg-deb -f /native-build/busybox.deb Package)" = busybox-static
test "$(dpkg-deb -f /native-build/busybox.deb Version)" = 1:1.37.0-6+b9
test "$(dpkg-deb -f /native-build/busybox.deb Architecture)" = arm64
dpkg-deb -x /native-build/kernel.deb "$kernel_root"
dpkg-deb -x /native-build/busybox.deb "$busybox_root"
test -d "$kernel_root/usr/lib"
test -e "$kernel_root/lib" || ln -s usr/lib "$kernel_root/lib"
busybox="$busybox_root/usr/bin/busybox"
test -x "$busybox"

test -x "$armroot/system/bin/linker64"
test -x "$armroot/system/bin/lite"
cp -a "$armroot/system" "$system"
rm -f "$system/bin/main"
install -d "$system/etc/security" "$system/usr/share/zoneinfo"
install -m 0644 "$source/rootfs/system/etc/security/cacert.pem" "$system/etc/security/cacert.pem"
install -m 0644 "$source/rootfs/system/usr/share/zoneinfo/tzdata" "$system/usr/share/zoneinfo/tzdata"
test -z "$(find "$stage/data" -mindepth 1 -print -quit)"

install -m 0755 "$busybox" "$stage/bin/busybox"
ln -s busybox "$stage/bin/sh"
install -m 0755 /native-build/init-arm64 "$stage/init"
install -m 0755 /native-build/amdl-guest "$stage/bin/amdl-guest"
install -m 0644 "$system/etc/security/cacert.pem" "$stage/usr/local/android/cert.pem"
printf 'nameserver 10.0.2.3\n' > "$stage/etc/resolv.conf"
grep -a -q '/usr/local/android/cert.pem' "$system/lib64/libcurl.so"

module_dir="$kernel_root/lib/modules/$release"
test -f "$kernel_root/boot/vmlinuz-$release"
test -f "$kernel_root/boot/config-$release"
test -d "$module_dir"
depmod -a -b "$kernel_root" "$release"
install -d "$stage/lib/modules/$release"
for metadata in modules.builtin modules.builtin.modinfo modules.order; do
  if test -f "$module_dir/$metadata"; then cp "$module_dir/$metadata" "$stage/lib/modules/$release/"; fi
done
: > /native-build/module-files
for module in virtio_mmio virtio_blk virtio_net crc32c_generic ext4 qemu_fw_cfg; do
  modprobe -d "$kernel_root" -S "$release" --show-depends "$module"
done | awk '$1 == "insmod" { print $2 }' | awk '!seen[$0]++' > /native-build/module-files
test -s /native-build/module-files
while IFS= read -r module; do
  case "$module" in "$module_dir"/*) ;; *) echo native_guest_module_mismatch >&2; exit 1 ;; esac
  relative="${module#"$kernel_root"}"
  case "$module" in
    *.xz) uncompressed="${relative%.xz}"; mkdir -p "$(dirname "$stage$uncompressed")"; xz -dc "$module" > "$stage$uncompressed" ;;
    *.zst) uncompressed="${relative%.zst}"; mkdir -p "$(dirname "$stage$uncompressed")"; zstd -qdc "$module" > "$stage$uncompressed" ;;
    *.gz) uncompressed="${relative%.gz}"; mkdir -p "$(dirname "$stage$uncompressed")"; gzip -dc "$module" > "$stage$uncompressed" ;;
    *.ko) uncompressed="$relative"; mkdir -p "$(dirname "$stage$uncompressed")"; cp "$module" "$stage$uncompressed" ;;
    *) echo native_guest_module_suffix_invalid >&2; exit 1 ;;
  esac
  chmod 0644 "$stage$uncompressed"
done < /native-build/module-files
depmod -a -b "$stage" "$release"

find "$system" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
raw=/out/guest/system.raw
system_mib=$(du -sm --apparent-size "$system" | cut -f1)
image_mib=$((system_mib + system_mib / 4 + 16))
truncate -s "${image_mib}M" "$raw"
export E2FSPROGS_FAKE_TIME="$SOURCE_DATE_EPOCH"
mke2fs -q -F -t ext4 -m 0 -O ^has_journal -L AMDL_SYSTEM \
  -U 0d3f89ae-1776-47a2-8a5b-8b70d194e0a1 \
  -E lazy_itable_init=0,hash_seed=0d3f89ae-1776-47a2-8a5b-8b70d194e0a1 \
  -d "$system" "$raw"
inodes=$(dumpe2fs -h "$raw" 2>/dev/null | awk '/^Inode count:/ {n=$3} /^Free inodes:/ {print n-$3}')
test "$inodes" -gt 11
for ((i=12; i<=inodes; i++)); do
  printf 'set_inode_field <%d> ctime @%s\n' "$i" "$SOURCE_DATE_EPOCH"
done | debugfs -w -f - "$raw" >/dev/null
e2fsck -fn "$raw"

grep -qx 'CONFIG_RD_ZSTD=y' "$kernel_root/boot/config-$release"
find "$stage" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
(cd "$stage"; find . -print0 | sort -z | cpio --null -o -H newc --reproducible --owner=0:0 --quiet | zstd -q -3 -T1) > /out/guest/initramfs.cpio.zst
install -m 0644 "$kernel_root/boot/vmlinuz-$release" /out/guest/vmlinuz
truncate -s 64M /out/guest/data.img
E2FSPROGS_FAKE_TIME="$SOURCE_DATE_EPOCH" mke2fs -q -F -t ext4 -L AMDLV2 \
  -U 5d3be526-4926-4d35-b4f5-2b8ec0784c02 \
  -E lazy_itable_init=0,lazy_journal_init=0,hash_seed=5d3be526-4926-4d35-b4f5-2b8ec0784c02 \
  /out/guest/data.img

install -m 0644 "$source/LICENSE" /out/notices/wrapper-LICENSE
install -m 0644 /native-build/inputs.lock.json /out/evidence/inputs.lock.json
install -m 0644 /native-build/guest-agent.lock.json /native-build/guest-agent-source.json /out/evidence/
dpkg-query -W -f='${Package}=${Version}\n' | sort > /out/evidence/packages.resolved.lock
sha256sum "$system/bin/lite" "$stage/usr/local/android/cert.pem" "$system/etc/security/cacert.pem" "$stage/bin/busybox" "$kernel_root/boot/vmlinuz-$release" > /out/evidence/guest-components.sha256
sha256sum /native-build/wrapper.tar.gz /native-build/wrapper-arm64-rootfs.zip /native-build/kernel.deb /native-build/busybox.deb > /out/evidence/arm64-inputs.sha256
find /out -type f -exec touch -d "@$SOURCE_DATE_EPOCH" {} +
