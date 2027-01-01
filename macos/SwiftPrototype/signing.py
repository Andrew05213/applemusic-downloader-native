"""Sign inside out. Developer ID is opt-in and restricted to local builds."""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile


def identity():
    name = os.getenv("AMDL_DEVELOPER_ID", "")
    if name and (os.getenv("CI") or not name.startswith("Developer ID Application: ")):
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
    if path.suffix != ".dmg" and "runtime" not in details:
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


if __name__ == "__main__":
    operation, target = sys.argv[1], Path(sys.argv[2])
    if operation == "tools":
        sign_tools(target)
    elif operation == "sign":
        sign(target)
    elif operation == "image":
        profile = os.getenv("AMDL_NOTARY_PROFILE")
        if profile and not identity():
            raise ValueError("notarization requires Developer ID")
        sign(target)
        if profile:
            reply = subprocess.check_output(["xcrun", "notarytool", "submit", target,
                                             "--keychain-profile", profile, "--wait", "--output-format", "json"])
            if json.loads(reply)["status"] != "Accepted":
                raise ValueError("notarization was not accepted")
            for action in ("staple", "validate"):
                subprocess.run(["xcrun", "stapler", action, target], check=True)
            subprocess.run(["spctl", "--assess", "--type", "open", "--context",
                            "context:primary-signature", target], check=True)
    else:
        raise ValueError("unknown signing stage")
