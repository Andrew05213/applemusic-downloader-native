"""Exercise replacement and removal only inside the fresh packaging sandbox."""
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile


def verify(app):
    subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    if info["CFBundleIdentifier"] != "io.github.andrew05213.amdl.swiftui":
        raise ValueError("unexpected app")
    return info


def install(source, target):
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        incoming = Path(tmp) / target.name
        subprocess.run(["ditto", source, incoming], check=True)
        verify(incoming)
        backup = Path(tmp) / "old.app"
        if target.exists():
            verify(target)
            target.rename(backup)
        try:
            incoming.rename(target)
            verify(target)
        except Exception:
            if target.exists():
                target.rename(incoming)
            if backup.exists():
                backup.rename(target)
            raise


def exercise(source, target):
    profile = os.getenv("AMDL_READ_BASELINE")
    if not profile:
        install(source, target)
        return {"cleanInstall": True}
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        home = Path(tmp)
        shutil.copytree(profile, home / "profile")
        (home / "Downloads").mkdir()
        (home / "Downloads/sample.m4a").write_bytes(b"retained download")

        def snapshot():
            return {path.relative_to(home): path.read_bytes()
                    for path in home.rglob("*") if path.is_file()}

        before = snapshot()
        old = Path(os.environ["AMDL_OLD_BINARY"])
        (target / "Contents/MacOS").mkdir(parents=True)
        shutil.copy2(old, target / "Contents/MacOS/AMDL")
        old_project = Path(profile).parent / "macos/SwiftPrototype"
        shutil.copy2(old_project / "Info.plist", target / "Contents")
        obsolete = target / "Contents/Resources/obsolete"
        obsolete.parent.mkdir()
        obsolete.write_text("old resource")
        subprocess.run(["codesign", "--force", "--sign", "-", target], check=True)
        previous = verify(target)["CFBundleShortVersionString"]
        install(source, target)
        if previous != "1.0.5" or obsolete.exists() or snapshot() != before:
            raise ValueError("upgrade failed")
        shutil.rmtree(target)
        if target.exists() or snapshot() != before:
            raise ValueError("uninstall changed user files")
        install(source, target)
        if snapshot() != before:
            raise ValueError("reinstall changed user files")
        return dict(upgradedFrom=previous, previousDebugExecutable=True,
                    staleFilesRemoved=True, uninstallRetainedData=True,
                    reinstallRetainedData=True, retainedFiles=sorted(map(str, before)))


if __name__ == "__main__":
    source, work = map(Path, sys.argv[1:])
    target = work / "installed" / "Apple Music Downloader.app"
    if target.exists() or target.is_symlink() or not work.name.startswith("probe."):
        raise ValueError("expected empty package test location")
    (work / "lifecycle.json").write_text(json.dumps(exercise(source, target)))
