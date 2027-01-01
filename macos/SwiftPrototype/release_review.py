"""Summarize one installed copy. Never authorize or upload a release."""
import argparse
import hashlib
import json
from pathlib import Path


def summarize(install, audit, smoke):
    if install["gatekeeper"] != audit["gatekeeper"] or not audit["licenseIndexVerified"]:
        raise ValueError("inconsistent installation evidence")
    if audit["missingLicenseCandidates"] or not audit["supplementalNotices"]:
        raise ValueError("missing license files")
    cycles = smoke["serviceCycles"]
    if not (smoke["passed"] and len(cycles) == 3 and smoke["recoveredAfterEOF"]
            and smoke["databaseReused"] and smoke["realAccountsUsed"] == 0):
        raise ValueError("incomplete smoke test")
    for cycle in cycles:
        if cycle["exitCode"] != 0 or cycle["guestMachine"] != "aarch64" or cycle["accelerator"] not in ("hvf", "tcg"):
            raise ValueError("invalid ARM64 guest result")
    if not (install["hvfEntitlement"] and install["jitEntitlement"] and install["verifiedAfterEject"]):
        raise ValueError("missing installed runtime evidence")

    evidence = install["imageChecks"]
    checks = {
        "developerID": install["signature"] == "Developer ID",
        "notaryAccepted": install["notarized"] and evidence["submitted"] and evidence["accepted"],
        "ticketValidated": evidence["ticketValidated"],
        "imageGatekeeper": evidence["gatekeeperAccepted"],
        "appGatekeeper": audit["gatekeeper"]["accepted"],
        "hvfEveryBoot": all(c["accelerator"] == "hvf" for c in cycles),
    }
    packages = {}
    for group, binaries in audit["tools"].items():
        for filename, entry in binaries.items():
            package = "/".join(entry["homebrewSource"].split("/")[:2])
            packages.setdefault(package, []).append(group + "/" + filename)
    if set(packages) != set(audit["homebrew"]):
        raise ValueError("unmatched Homebrew inventory")
    # These are independent checks. File presence, a successful build, and
    # Apple's technical checks cannot decide redistribution authorization.
    review = {
        "homebrew": {"filesByPackage": packages, "verify": "Matching source, patches, build options and notices for the actual linked libraries"},
        "debian": {"packages": audit["debian"], "verify": "Kernel, BusyBox and QEMU corresponding source and build inputs"},
        "go": {"unverified": [m["module"] for m in audit["go"]["modules"]
                              if m.get("reviewRequired", True) or not m.get("sourceDeliveryVerified", False)]},
        "runtime": {"wrapperCommit": audit["wrapperCommit"],
                    "verify": "Wrapper provenance and separate permissions for third-party runtime materials"},
        "policy": audit["policies"],
    }
    return dict(schemaVersion=1, commit=install["commit"], version=install["version"],
                imageSHA256=install["sha256"], publicReleaseAllowed=False,
                checks=checks, technicalBlockers=[name for name, passed in checks.items() if not passed],
                manualChecks=["redistributionReview", "physicalAppleSiliconHVF", "authorizedAccount",
                              "physicalInstallUpgradeUninstall"],
                guest=cycles, simulatedLifecycle=install["lifecycle"], review=review,
                supplementalNotices=audit["supplementalNotices"])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--require-hvf", action="store_true")
    args = parser.parse_args()
    folder = args.directory
    install, audit, smoke = [json.loads((folder / f"{name}.json").read_bytes())
                             for name in ("install", "audit", "smoke")]
    report = summarize(install, audit, smoke)
    image = folder / ("AppleMusicDownloader-" + install["version"] + "-macOS-arm64.dmg")
    if image.name != install["name"] or image.stat().st_size != install["bytes"]:
        raise ValueError("image mismatch")
    digest = hashlib.sha256()
    with image.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != report["imageSHA256"] or image.with_suffix(".dmg.sha256").read_text().split() != [
            digest.hexdigest(), image.name]:
        raise ValueError("image checksum mismatch")
    (folder / "release-review.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
    print("Unresolved technical checks:", ", ".join(report["technicalBlockers"]) or "none")
    print("Manual checks:", ", ".join(report["manualChecks"]))
    if args.require_hvf and not report["checks"]["hvfEveryBoot"]:
        raise SystemExit("HVF required for every boot. Inspect release-review.json for fallback reasons.")


if __name__ == "__main__":
    main()
