#!/usr/bin/env python3
"""Stage relocatable arm64 QEMU and audio tools from installed Homebrew bottles."""

import argparse
import hashlib
import json
import os
import platform
import plistlib
import re
import shutil
import subprocess
import tempfile
from pathlib import Path


SYSTEM_PATHS = ("/System/Library/", "/usr/lib/")
DYLIB_COMMANDS = {
    "LC_LOAD_DYLIB", "LC_LOAD_WEAK_DYLIB", "LC_REEXPORT_DYLIB",
    "LC_LOAD_UPWARD_DYLIB", "LC_LAZY_LOAD_DYLIB",
}


def run(*args):
    return subprocess.check_output([str(a) for a in args], text=True).strip()


def digest(path):
    with path.open("rb") as stream:
        hasher = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


def load_commands(path):
    output = run("/usr/bin/otool", "-arch", "arm64", "-l", path)
    result = []
    for block in re.split(r"(?m)^Load command \d+\s*$", output)[1:]:
        command = re.search(r"(?m)^\s*cmd (\S+)$", block)
        value = re.search(r"(?m)^\s*(?:name|path) (.+) \(offset \d+\)$", block)
        if command and value:
            result.append((command[1], value[1]))
    if not result:
        raise ValueError(f"missing arm64 Mach-O load commands: {path}")
    return result


def local_path(value, binary, executable):
    for prefix, parent in (("@loader_path", binary.parent), ("@executable_path", executable.parent)):
        if value == prefix or value.startswith(prefix + "/"):
            return parent / value[len(prefix):].lstrip("/")
    if value.startswith("/"):
        return Path(value)
    raise ValueError(f"unhandled Mach-O path {value} in {binary}")


def resolve_dependency(value, binary, executable, search):
    if value.startswith("@rpath/"):
        for directory in search:
            candidate = directory / value[len("@rpath/"):]
            if candidate.is_file():
                return candidate.resolve()
        raise ValueError(f"unresolved {value} in {binary}")
    return local_path(value, binary, executable).resolve(strict=True)


def bundle_machos(folder, binaries, cellar, jit_entitlement):
    # The run-path stack follows dyld's current loader and then its ancestors.
    pending = [(source.resolve(strict=True), source.resolve(strict=True), (), name)
               for name, source in binaries.items()]
    seen = {}
    records = {}
    kegs = set()
    while pending:
        source, executable, inherited, relative = pending.pop()
        if relative in seen:
            if seen[relative] != source:
                raise ValueError(f"two libraries claim {relative}: {source}, {seen[relative]}")
            continue
        seen[relative] = source
        keg_path = source.relative_to(cellar)
        keg = cellar.joinpath(*keg_path.parts[:2])
        kegs.add(keg)
        target = folder / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        archs = run("/usr/bin/lipo", "-archs", source).split()
        if "arm64" not in archs:
            raise ValueError(f"missing arm64 slice in {source}")
        if len(archs) > 1:
            run("/usr/bin/lipo", source, "-thin", "arm64", "-output", target)
        else:
            shutil.copyfile(source, target)
        target.chmod(0o755)
        commands = load_commands(source)
        rpaths = [value for cmd, value in commands if cmd == "LC_RPATH"]
        search = tuple(local_path(p, source, executable) for p in rpaths) + inherited
        edits = []
        for cmd, value in commands:
            if cmd == "LC_RPATH":
                edits.extend(("-delete_rpath", value))
            elif cmd == "LC_ID_DYLIB":
                edits.extend(("-id", "@loader_path/" + target.name))
            elif cmd in DYLIB_COMMANDS and not value.startswith(SYSTEM_PATHS):
                library = resolve_dependency(value, source, executable, search)
                location = "lib/" + library.name
                pending.append((library, executable, search, location))
                link = "@loader_path/" + os.path.relpath(folder / location, target.parent)
                if link != value:
                    edits.extend(("-change", value, link))
        if edits:
            run("/usr/bin/install_name_tool", *edits, target)
        records[relative] = {"homebrewSource": keg_path.as_posix(), "inputSHA256": digest(source),
                             "inputArchitectures": archs}

    # Sign after the last install-name edit. Never copy existing Homebrew entitlements.
    for relative in sorted(records, key=lambda name: name in binaries):
        target = folder / relative
        options = ["--entitlements", jit_entitlement] if relative == "qemu-system-x86_64" else []
        run("/usr/bin/codesign", "--force", "--sign", "-", *options, target)
        run("/usr/bin/codesign", "--verify", "--strict", target)
        dependencies = []
        for cmd, value in load_commands(target):
            if cmd == "LC_RPATH":
                raise ValueError(f"source rpath remains in {target}: {value}")
            if cmd in DYLIB_COMMANDS or cmd == "LC_ID_DYLIB":
                dependencies.append(value)
                if value.startswith(SYSTEM_PATHS):
                    continue
                if not value.startswith("@loader_path/"):
                    raise ValueError(f"nonportable dependency {value} in {target}")
                linked = local_path(value, target, target).resolve(strict=True)
                linked.relative_to(folder)
        records[relative].update(sha256=digest(target), dependencies=dependencies)
    return records, kegs


def firmware(source, destination):
    # The fixed Linux guest uses the PC machine, standard VGA, e1000, virtio disk
    # and direct kernel boot. Omit the unrelated ARM/PowerPC/UEFI images.
    patterns = ("bios*.bin", "vgabios*.bin", "linuxboot*.bin", "kvmvapic.bin",
                "multiboot*.bin", "pvh*.bin", "*e1000*.rom", "*virtio*.rom")
    destination.mkdir()
    files = sorted({p for pattern in patterns for p in source.glob(pattern) if p.is_file()})
    for path in files:
        shutil.copyfile(path, destination / path.name)
    for required in ("bios-256k.bin", "linuxboot_dma.bin", "vgabios-stdvga.bin"):
        if not (destination / required).is_file():
            raise FileNotFoundError(f"missing QEMU PC firmware {required}")
    return {p.name: digest(destination / p.name) for p in files}


def notices(kegs, cellar, output):
    formulas = {}
    for keg in sorted(kegs):
        package = keg.relative_to(cellar)
        receipt = json.loads((keg / "INSTALL_RECEIPT.json").read_text())
        if not receipt.get("poured_from_bottle"):
            raise ValueError(f"{package} was not installed from a Homebrew bottle")
        dest = output / package
        dest.mkdir(parents=True)
        files = [keg / "INSTALL_RECEIPT.json", *sorted((keg / ".brew").glob("*.rb"))]
        for base in (keg, keg / "share" / "licenses" / package.parts[0]):
            if base.exists():
                files.extend(p for p in base.iterdir() if p.is_file() and
                             p.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE", "COPYRIGHT")))
        (dest / "licenses").mkdir()
        for path in files:
            if path.parent == keg or path.suffix == ".rb":
                shutil.copyfile(path, dest / path.name)
            else:
                shutil.copyfile(path, dest / "licenses" / path.name)
        formulas[package.as_posix()] = {
            "tapGitHead": receipt.get("source", {}).get("tap_git_head"),
            "files": {p.relative_to(dest).as_posix(): digest(p)
                      for p in sorted(dest.rglob("*")) if p.is_file()},
        }
    return formulas


def smoke(stage, temporary, brew_prefix):
    # No Homebrew on PATH. Run the same restricted user network and firmware
    # as the real guest, without mounting a user's disk or contacting a service.
    env = {"PATH": "/usr/bin:/bin", "HOME": str(temporary), "LC_ALL": "C",
           "DYLD_PRINT_LIBRARIES": "1"}

    def invoke(args, payload=None):
        result = subprocess.run(args, input=payload, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=60, env=env, cwd=temporary)
        diagnostics = result.stderr.decode(errors="replace")
        if result.returncode:
            raise RuntimeError(f"{args[0]} failed: {diagnostics[-3000:]}")
        loaded_from_brew = [line for line in diagnostics.splitlines()
                            if re.match(r"dyld(?:\[\d+\])?:", line) and str(brew_prefix) + "/" in line]
        if loaded_from_brew:
            raise ValueError(f"{args[0]} loaded libraries from the build host: {loaded_from_brew}")
        return result.stdout
    qemu = stage / "qemu"
    qmp = b'{"execute":"qmp_capabilities"}\n{"execute":"query-status"}\n{"execute":"quit"}\n'
    options = [qemu / "qemu-system-x86_64", "-L", qemu / "share", "-accel", "tcg,tb-size=64",
               "-cpu", "max", "-m", "128", "-nic", "user,model=e1000,restrict=on",
               "-display", "none", "-serial", "none", "-monitor", "none", "-qmp", "stdio"]
    result = invoke(options, qmp)
    if not any("status" in item.get("return", {}) for item in map(json.loads, result.splitlines())):
        raise ValueError("relocated QEMU did not return running status")
    audio = stage / "audio-tools"
    for codec, ext in (("flac", "flac"), ("libmp3lame", "mp3")):
        sample = temporary / ("sample." + ext)
        invoke([audio / "ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi",
                "-i", "sine=frequency=440:duration=0.1", "-c:a", codec, sample])
        data = invoke([audio / "ffprobe", "-v", "error", "-show_entries",
                       "stream=codec_name", "-of", "json", sample])
        if json.loads(data)["streams"][0]["codec_name"] != ext:
            raise ValueError(f"bundled audio codec failed: {ext}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="new staging directory")
    args = parser.parse_args()
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        parser.error("requires a native arm64 macOS Python and Homebrew")
    output = args.output.resolve()
    if output.exists():
        parser.error("output already exists")
    output.parent.mkdir(parents=True, exist_ok=True)
    cellar = Path(run("brew", "--cellar")).resolve()
    qemu = Path(run("brew", "--prefix", "qemu"))
    ffmpeg = Path(run("brew", "--prefix", "ffmpeg"))
    with tempfile.TemporaryDirectory(dir=output.parent, prefix="mac-tools-") as work:
        temporary = Path(work)
        stage = temporary / "portable"
        plist = temporary / "qemu-tcg.plist"
        plist.write_bytes(plistlib.dumps({"com.apple.security.cs.allow-jit": True}))
        tools = {"qemu": {"qemu-system-x86_64": qemu / "bin/qemu-system-x86_64"},
                 "audio-tools": {name: ffmpeg / "bin" / name for name in ("ffmpeg", "ffprobe")}}
        record = {"schemaVersion": 1, "host": "darwin-arm64", "tools": {}}
        kegs = set()
        for directory, binaries in tools.items():
            binaries_record, used = bundle_machos(stage / directory, binaries, cellar, plist)
            record["tools"][directory] = binaries_record
            kegs.update(used)
        record["firmware"] = firmware(qemu / "share/qemu", stage / "qemu/share")
        record["homebrew"] = notices(kegs, cellar, stage / "notices")
        smoke(stage, temporary, Path(run("brew", "--prefix")).resolve())
        (stage / "runtime-tools.json").write_text(json.dumps(record, indent=2, sort_keys=True) + "\n")
        stage.rename(output)


if __name__ == "__main__":
    main()
