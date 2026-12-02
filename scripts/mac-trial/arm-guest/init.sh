#!/bin/busybox sh
set -eu
export PATH=/bin:/system/bin TZ=UTC
bb=/bin/busybox
fail() {
  echo "[amdl-guest] $1" >&2
  $bb sync
  $bb poweroff -f
  exit 1
}
$bb mount -t devtmpfs devtmpfs /dev
exec </dev/console >/dev/console 2>&1
echo '[amdl-guest] init_start'
machine=$($bb uname -m)
echo "[amdl-guest] machine=$machine"
test "$machine" = aarch64 || fail machine_mismatch
$bb mount -t proc proc /proc || fail proc_mount_failed
$bb mount -t sysfs sysfs /sys || fail sys_mount_failed
$bb mount -t tmpfs tmpfs /run || fail run_mount_failed
$bb hostname amdl-native
while IFS= read -r module; do
  $bb insmod "$module" || fail module_load_failed
done </etc/boot-modules
echo '[amdl-guest] modules_ready'

$bb mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc || fail binfmt_mount_failed
$bb cat /etc/binfmt-x86_64 >/proc/sys/fs/binfmt_misc/register || fail binfmt_register_failed
test "$(/bin/probe-x86_64 2>&1)" = 'guest-elf:amd64' || fail x86_probe_failed
echo '[amdl-guest] compat=x86_64-elf-ok'
case " $($bb cat /proc/cmdline) " in
  *" amdl_offline_probe=1 "*)
    # Exercise the original Android ELF interpreter and command before bringing
    # networking up. The original CLI returns immediately on --help.
    export ANDROID_DATA=/data ANDROID_ROOT=/system LD_LIBRARY_PATH=/system/lib64
    test "$(/bin/probe-android)" = android-loader-ok || fail android_loader_probe_failed
    echo '[amdl-guest] compat=x86_64-android-loader-ok'
    $bb timeout 90 /system/bin/lite --help >/run/lite-help 2>&1 || fail lite_help_failed
    $bb grep -iq 'usage' /run/lite-help || fail lite_help_output_invalid
    $bb rm -f /run/lite-help
    echo '[amdl-guest] lite=help-ok'
    ;;
esac

$bb ip link set lo up || fail loopback_failed
$bb ip link set eth0 up || fail network_device_missing
$bb ip addr add 10.0.2.15/24 dev eth0 || fail network_address_failed
$bb ip route add default via 10.0.2.2 dev eth0 || fail network_route_failed
echo '[amdl-guest] network_ready'
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  test -b /dev/vda && break
  $bb sleep 1
done
test -b /dev/vda || fail state_device_missing
$bb mount -t ext4 /dev/vda /data || fail data_mount_failed
echo '[amdl-guest] state_mounted'
export ANDROID_DATA=/data ANDROID_ROOT=/system LD_LIBRARY_PATH=/system/lib64
test -r /usr/local/android/cert.pem || fail ca_bundle_missing
bootstrap=/sys/firmware/qemu_fw_cfg/by_name/opt/amdl/control/raw
test -r "$bootstrap" || fail control_capability_missing
$bb cp "$bootstrap" /run/control.secret || fail control_capability_copy_failed
$bb chmod 600 /run/control.secret || fail control_capability_permissions_failed
if test -r /sys/firmware/qemu_fw_cfg/by_name/opt/amdl/lite-batch/raw; then
  export AMDL_EXPERIMENTAL_LITE_BATCH=1
fi
echo '[amdl-guest] service_start'
set +e
/bin/amdl-guest --base-dir /data --capability-file /run/control.secret
status=$?
$bb sync
echo '[amdl-guest] service_exited'
$bb umount /data
$bb poweroff -f
exit "$status"
