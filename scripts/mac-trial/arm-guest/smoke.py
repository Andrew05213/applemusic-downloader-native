#!/usr/bin/env python3
"""Boot an isolated ARM64 guest and check the account-free local status."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


def check(stage, qemu, accel):
    guest = stage / "guest"
    input_hash = hashlib.sha256((stage / "evidence/arm-guest.json").read_bytes()).hexdigest()
    with tempfile.TemporaryDirectory(prefix="amdl-arm-smoke-") as tmp:
        work = Path(tmp)
        token = secrets.token_hex(32)
        (work / "control.secret").write_text(token)
        (work / "control.secret").chmod(0o600)
        shutil.copyfile(guest / "data.img", work / "blank.img")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        markers = ("machine=aarch64", "compat=x86_64-elf-ok", "compat=x86_64-android-loader-ok",
                   "lite=help-ok", "modules_ready", "network_ready", "state_mounted", "service_start")
        command = [qemu, "-machine", "virt,gic-version=3", "-accel", accel, "-cpu",
                   "host" if accel == "hvf" else "max", "-m", "768", "-smp", "2",
                   "-display", "none", "-monitor", "none", "-serial", "stdio", "-no-reboot",
                   "-kernel", guest / "vmlinuz", "-initrd", guest / "initramfs.cpio.gz",
                   "-append", "console=ttyAMA0 quiet rdinit=/init net.ifnames=0 amdl_offline_probe=1",
                   "-drive", "if=none,id=state,file=blank.img,format=raw",
                   "-device", "virtio-blk-device,drive=state", "-device", "virtio-net-device,netdev=net0",
                   "-netdev", f"user,id=net0,restrict=on,hostfwd=tcp:127.0.0.1:{port}-:12340",
                   "-fw_cfg", "name=opt/amdl/control,file=control.secret"]
        log = work / "serial.log"
        start = time.monotonic()
        request = urllib.request.Request(f"http://127.0.0.1:{port}/status",
                                         headers={"Authorization": "Bearer " + token})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with log.open("wb") as serial:
            proc = subprocess.Popen(command, cwd=work, stdout=serial, stderr=subprocess.STDOUT,
                                    stdin=subprocess.DEVNULL)
            try:
                while proc.poll() is None and time.monotonic() - start < 240:
                    try:
                        with opener.open(request, timeout=1) as response:
                            state = json.load(response)
                    except (OSError, ValueError):
                        time.sleep(0.5)
                        continue
                    data = state.get("data", {})
                    if state.get("code") != 0 or data.get("controlProtocol") != 1 or data.get("regions") != []:
                        raise ValueError("unexpected guest status for a pristine offline image")
                    events = log.read_text(errors="replace").splitlines()
                    missing = [item for item in markers if f"[amdl-guest] {item}" not in events]
                    if missing:
                        raise ValueError("serial evidence missing: " + ", ".join(missing))
                    return {"accelerator": accel, "machine": "virt", "statusHTTP": 200,
                            "controlProtocol": 1, "markers": list(markers), "network": "restricted",
                            "buildReceiptSHA256": input_hash, "readySeconds": round(time.monotonic() - start, 2)}
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
        # Only diagnostic boot messages and emulator errors can occur before this
        # account-free check, but redact the synthetic capability in any case.
        raise RuntimeError(log.read_text(errors="replace")[-4000:].replace(token, "[redacted]"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("--qemu", default="qemu-system-aarch64")
    parser.add_argument("--accelerator", choices=("tcg", "hvf"), default="tcg")
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    exe = shutil.which(args.qemu)
    if not exe:
        parser.error(f"QEMU is missing: {args.qemu}")
    result = check(args.stage.resolve(), os.path.abspath(exe), args.accelerator)
    record = json.dumps(result, sort_keys=True, indent=2) + "\n"
    args.evidence.parent.mkdir(parents=True, exist_ok=True)
    args.evidence.write_text(record)
    print(record, end="")


if __name__ == "__main__":
    main()
