#!/usr/bin/env python3
"""Extract only the hash-pinned AArch64 Android runtime needed by Lite."""

from __future__ import annotations

import os
from pathlib import Path, PurePosixPath
import stat
import sys
import zipfile


def fail(message: str) -> "NoReturn":
    raise SystemExit(f"arm64_rootfs_invalid: {message}")


def extract(archive_name: str, destination_name: str) -> None:
    archive_path = Path(archive_name)
    destination = Path(destination_name)
    if destination.exists() or destination.is_symlink():
        fail("output exists")
    destination.mkdir(parents=True)
    count = 0
    try:
        with zipfile.ZipFile(archive_path) as archive:
            for member in archive.infolist():
                name = member.filename
                if name.endswith("/"):
                    continue
                if name != "rootfs/system/bin/linker64" and not name.startswith("rootfs/system/lib64/"):
                    continue
                pure = PurePosixPath(name)
                if pure.is_absolute() or ".." in pure.parts or len(pure.parts) < 4 or pure.parts[:3] != ("rootfs", "system", "lib64") and name != "rootfs/system/bin/linker64":
                    fail(f"unsafe path {name!r}")
                relative = PurePosixPath(*pure.parts[1:])
                target = destination.joinpath(*relative.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                mode = (member.external_attr >> 16) & 0xFFFF
                if stat.S_ISLNK(mode):
                    link = archive.read(member).decode("utf-8")
                    if "\x00" in link:
                        fail(f"invalid link {name!r}")
                    link_path = PurePosixPath(link)
                    if link_path.is_absolute():
                        if not link.startswith("/system/"):
                            fail(f"link escapes system {name!r}")
                    else:
                        resolved = os.path.normpath(str(relative.parent / link_path)).replace("\\", "/")
                        if resolved != "system" and not resolved.startswith("system/"):
                            fail(f"link escapes system {name!r}")
                    os.symlink(link, target)
                else:
                    with archive.open(member) as source, target.open("xb") as output:
                        while block := source.read(1024 * 1024):
                            output.write(block)
                    if mode:
                        target.chmod(stat.S_IMODE(mode))
                count += 1
    except Exception:
        import shutil
        shutil.rmtree(destination, ignore_errors=True)
        raise
    if count < 2 or not (destination / "system/bin/linker64").is_file():
        fail("linker64 missing")
    (destination / "system/bin/linker64").chmod(0o755)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: extract-arm64-rootfs.py ARCHIVE DESTINATION")
    extract(sys.argv[1], sys.argv[2])
