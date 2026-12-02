#!/usr/bin/env python3
"""Check the Linux arm64 boot header and record the guest's exact inputs."""
import gzip
import hashlib
import json
from pathlib import Path
import subprocess
import sys


def sha(path):
    with path.open("rb") as stream:
        result = hashlib.sha256()
        for data in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(data)
    return result.hexdigest()


def kernel(source, destination):
    image = source.read_bytes()
    if image.startswith(b"\x1f\x8b"):
        image = gzip.decompress(image)
    if image[0x38:0x3c] != b"ARM\x64":
        raise ValueError("kernel has no Linux arm64 Image header")
    destination.write_bytes(image)


def seal(upstream, root, output):
    recipe = Path(__file__).resolve().parent
    result = {
        "schemaVersion": 1, "guestArchitecture": "arm64", "machine": "aarch64",
        "upstreamCommit": json.loads((upstream / "guest-export.json").read_text())["commit"],
        "upstreamExportSHA256": sha(upstream / "guest-export.json"),
        "upstreamInitramfsSHA256": sha(upstream / "guest/initramfs.cpio.gz"),
        "debianInputs": json.loads((recipe / "packages.json").read_text()),
        "recipe": {p.name: sha(p) for p in sorted(recipe.iterdir()) if p.is_file()},
        "goVersion": subprocess.check_output(["go", "version"], text=True).strip(),
        "tools": {s: sha(root / s) for s in (
            "bin/busybox", "bin/qemu-x86_64", "bin/amdl-guest", "bin/probe-x86_64",
            "bin/probe-android", "system/bin/linker64", "system/bin/lite", "usr/local/android/cert.pem")},
        "guest": {p.name: {"sha256": sha(p), "size": p.stat().st_size}
                  for p in sorted((output / "guest").iterdir())},
        "modules": (root / "etc/boot-modules").read_text().splitlines(),
    }
    if result["guest"]["data.img"]["sha256"] != sha(upstream / "guest/data.img"):
        raise ValueError("pristine data template changed")
    (output / "evidence/arm-guest.json").write_text(json.dumps(result, sort_keys=True, indent=2) + "\n")


if __name__ == "__main__":
    command, *paths = sys.argv[1:]
    {"kernel": kernel, "seal": seal}[command](*(Path(p) for p in paths))
