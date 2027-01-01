"""Sign inside out. Developer ID is opt-in and restricted to local builds."""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile


def identity():
    name = os.getenv("AMDL_DEVELOPER_ID", "")
    if name and (os.getenv("CI") or not re.fullmatch(r"Developer ID Application: [^\r\n]+ \([A-Z0-9]{10}\)", name)):
        raise ValueError("expected a local Developer ID Application identity")
    return name


def sign(path, entitlements=None):
    name = identity()
    args = ["codesign", "--force", "--sign", name or "-"]
    if name:
        args += ["--timestamp"]
        if path.suffix != ".dmg":
            args += ["--options", "runtime"]
    if entitlements:
        args += ["--entitlements", entitlements]
    subprocess.run([*args, path], check=True)
    subprocess.run(["codesign", "--verify", "--strict", path], check=True)
    if name:
        verify_identity(path)


def verify_identity(path):
    details = subprocess.check_output(["codesign", "-dv", "--verbose=4", path],
                                      stderr=subprocess.STDOUT, text=True)
    if "Authority=" + identity() not in details.splitlines() or "Timestamp=" not in details:
        raise ValueError("unexpected signing authority or missing timestamp")
    if "TeamIdentifier=" + identity()[-11:-1] not in details.splitlines():
        raise ValueError("unexpected signing team")
    if path.suffix != ".dmg" and not re.search(r"flags=0x[0-9a-fA-F]+\([^)]*\bruntime\b", details):
        raise ValueError("hardened runtime required")


def sign_tools(root):
    if not identity():
        return
    manifest = root / "runtime-tools.json"
    data = json.loads(manifest.read_bytes())
    with tempfile.TemporaryDirectory() as tmp:
        entitlement = Path(tmp) / "hypervisor.plist"
        entitlement.write_bytes(plistlib.dumps({"com.apple.security.hypervisor": True,
                                               "com.apple.security.cs.allow-jit": True}))
        for folder, records in data["tools"].items():
            for relative in sorted(records, key=lambda key: not key.startswith("lib/")):
                tool = (root / folder / relative).resolve(strict=True)
                tool.relative_to(root.resolve())
                if hashlib.sha256(tool.read_bytes()).hexdigest() != records[relative]["sha256"]:
                    raise ValueError("changed staging input")
                sign(tool, entitlement if relative == "qemu-system-aarch64" else None)
                records[relative]["sha256"] = hashlib.sha256(tool.read_bytes()).hexdigest()
    manifest.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")


def preflight():
    name = identity()
    if os.getenv("AMDL_NOTARY_PROFILE") and not name:
        raise ValueError("notarization requires Developer ID")
    if name:
        available = subprocess.check_output(["security", "find-identity", "-v", "-p", "codesigning"], text=True)
        if sum(f'"{name}"' in line for line in available.splitlines()) != 1:
            raise ValueError("expected one matching valid Developer ID identity in local keychain")


def finish_image(target):
    preflight()
    sign(target)
    if identity():
        verify_identity(target)
    profile = os.getenv("AMDL_NOTARY_PROFILE")
    evidence = dict(submitted=False, accepted=False, ticketValidated=False, gatekeeperAccepted=False)
    if profile:
        reply = subprocess.check_output(["xcrun", "notarytool", "submit", target,
                                         "--keychain-profile", profile, "--wait", "--output-format", "json"])
        if json.loads(reply)["status"] != "Accepted":
            raise ValueError("notarization was not accepted")
        for action in ("staple", "validate"):
            subprocess.run(["xcrun", "stapler", action, target], check=True)
        subprocess.run(["spctl", "--assess", "--type", "open", "--context",
                        "context:primary-signature", target], check=True)
        evidence = dict.fromkeys(evidence, True)
    return evidence


if __name__ == "__main__":
    operation = sys.argv[1]
    if operation == "preflight":
        preflight()
    elif operation == "tools":
        sign_tools(Path(sys.argv[2]))
    elif operation == "sign":
        sign(Path(sys.argv[2]))
    elif operation == "image":
        result = finish_image(Path(sys.argv[2]))
        Path(sys.argv[3]).write_text(json.dumps(result) + "\n")
    else:
        raise ValueError("unknown signing stage")
