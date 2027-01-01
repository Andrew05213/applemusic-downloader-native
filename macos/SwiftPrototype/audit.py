"""Check the installed copy against build inventories. No permission to distribute is implied."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

from signing import identity, verify_identity
from notices import supplement, index


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def checked(root, name, sha):
    path = (root / name).resolve(strict=True)
    path.relative_to(root.resolve())
    if digest(path) != sha:
        raise ValueError("digest mismatch: " + name)
    return path


def read_json(path):
    return json.loads(path.read_bytes())


def audit(app):
    resources = app / "Contents/Resources"
    runtime = resources / "native-runtime"
    licenses = resources / "third-party-licenses"
    go = resources / "service-go"
    service = resources / "bin/amdl-service"
    executable = app / "Contents/MacOS/AMDL"
    required = ["LICENSE", "NOTICE", "NATIVE-LOCAL-NOTICE.md", "native-release-policy.json",
                "release-policy.json", "third-party-licenses/cJSON-LICENSE",
                "third-party-licenses/Dobby-LICENSE", "third-party-licenses/runv2-LICENSE",
                "MAC-NOTICE.txt", "THIRD-PARTY.html"]
    if any(not (resources / name).stat().st_size for name in required):
        raise ValueError("empty license or policy")
    manifest = read_json(runtime / "bundle.json")
    files = manifest["files"]
    actual = {str(p.relative_to(runtime)) for folder in ("qemu", "guest", "notices")
              for p in (runtime / folder).rglob("*") if p.is_file()}
    if set(files) != actual or manifest["guestArch"] != "arm64":
        raise ValueError("runtime manifest coverage")
    for name, item in files.items():
        if checked(runtime, name, item["sha256"]).stat().st_size != item["size"]:
            raise ValueError("runtime file length")
    tools = read_json(runtime / "evidence/runtime-tools.json")
    supplements = supplement(licenses / "mac-tools", tools["homebrew"])
    origins = set()
    binaries = {service.resolve(), executable.resolve()}
    for folder, base in [("qemu", runtime / "qemu"), ("audio-tools", resources / "bin/audio-tools")]:
        records = tools["tools"][folder]
        if {str(p.relative_to(base)) for p in base.rglob("*") if p.is_file()} != set(records):
            raise ValueError("untracked tool")
        for name, item in records.items():
            source = item["homebrewSource"].split("/")
            if len(source) < 3 or "/".join(source[:2]) not in tools["homebrew"]:
                raise ValueError("binary with no Homebrew receipt: " + name)
            origins.add("/".join(source[:2]))
            binary = checked(base, name, item["sha256"])
            binaries.add(binary)
            for dep in item["dependencies"]:
                if dep.startswith(("/System/Library/", "/usr/lib/")):
                    continue
                if not dep.startswith("@loader_path/"):
                    raise ValueError("unexpected library")
                linked = (binary.parent / dep.split("/", 1)[1]).resolve(strict=True)
                if str(linked.relative_to(base.resolve())) not in records:
                    raise ValueError("missing library")
    if origins != set(tools["homebrew"]):
        raise ValueError("tool origin inventory mismatch")
    for binary in sorted(binaries):
        subprocess.run(["codesign", "--verify", "--strict", binary], check=True)
        if identity():
            verify_identity(binary)
        if "arm64" not in subprocess.check_output(["lipo", "-archs", binary], text=True).split():
            raise ValueError("missing ARM64 architecture")
    for binary in [service, executable]:
        listing = subprocess.check_output(["otool", "-L", binary], text=True)
        for entry in listing.splitlines()[1:]:
            dep = entry.strip().split(" (compatibility version")[0]
            if not dep.startswith(("/System/Library/", "/usr/lib/", "@rpath/libswift")):
                raise ValueError("non-system app dependency: " + dep)

    missing = []
    for package, item in tools["homebrew"].items():
        texts = []
        for name, sha in item["files"].items():
            path = checked(licenses / "mac-tools", package + "/" + name, sha)
            if path.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "COPYRIGHT", "NOTICE")):
                texts.append(name)
        if not texts:
            missing.append("brew:" + package)
    inventory = read_json(go / "inventory.json")
    if len(inventory["inputs"]) != 1 or inventory["inputs"][0]["sha256"] != digest(service):
        raise ValueError("service inventory mismatch")
    stdlib = inventory["standardLibraryLicense"]
    checked(go, stdlib["path"], stdlib["sha256"])
    for item in inventory["modules"]:
        if not item["licenseCandidates"]:
            missing.append("go:" + item["module"])
        for doc in item["licenseCandidates"]:
            checked(go, doc["path"], doc["sha256"])
    debian = sorted(path.stem for path in (runtime / "evidence").glob("*.control"))
    for package in debian:
        if "notices/" + package + ".copyright" not in files:
            missing.append("debian:" + package)
    if not debian or not inventory["modules"] or not tools["homebrew"]:
        raise ValueError("missing dependency inventory")

    if missing:
        raise ValueError("missing license candidates: " + ", ".join(missing))
    if index(resources, tools, inventory) != (resources / "THIRD-PARTY.html").read_bytes():
        raise ValueError("installed license index differs from inventory")
    gate = subprocess.run(["spctl", "--assess", "--type", "execute", "--verbose=4", app],
                          capture_output=True, text=True, timeout=90)
    if os.getenv("AMDL_NOTARY_PROFILE") and gate.returncode != 0:
        raise ValueError("Gatekeeper did not accept the installed app")
    return dict(verifiedMachO=len(binaries), runtimeFiles=len(files),
                goModules=len(inventory["modules"]), homebrewPackages=len(tools["homebrew"]),
                debianPackages=len(debian), missingLicenseCandidates=missing,
                gatekeeper=dict(exitCode=gate.returncode, accepted=gate.returncode == 0,
                                detail=(gate.stdout + gate.stderr).replace(str(app), app.name).strip()[:400]),
                publicReleaseAllowed=False, reviewRequired=True,
                supplementalNotices=supplements, licenseIndexVerified=True,
                wrapperCommit=manifest["wrapperCommit"],
                policies={name: read_json(resources / name) for name in required[3:5]},
                go=inventory, homebrew=tools["homebrew"], tools=tools["tools"], debian=debian,
                documents={str(path.relative_to(resources)): digest(path)
                           for directory in (licenses, runtime / "notices", go)
                           for path in sorted(directory.rglob("*")) if path.is_file()},
                project={name: digest(resources / name) for name in required})


if __name__ == "__main__":
    report = audit(Path(sys.argv[1]))
    Path(sys.argv[2]).write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({k: v for k, v in report.items()
                      if k not in ("go", "homebrew", "tools", "debian", "documents", "project", "policies")}))
