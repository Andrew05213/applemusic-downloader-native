"""Read the Mac version or explicitly sync it from a main package.json."""
import argparse
import json
from pathlib import Path
import plistlib
import re

metadata = Path(__file__).with_name("Info.plist")
component = r"(?:0|[1-9][0-9]{0,8})"


def version_parts(value):
    if not re.fullmatch(rf"1\.[01]\.{component}(?:-beta\.[1-9][0-9]{{0,8}})?", value):
        raise ValueError("invalid desktop version")
    return value.split("-")[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sync", type=Path, help="main package.json")
    args = parser.parse_args()
    info = plistlib.loads(metadata.read_bytes())
    if args.sync:
        package = json.loads(args.sync.read_text(encoding="utf-8-sig"))
        if package["name"] != "applemusic-downloader-native":
            raise ValueError("unexpected source package")
        version = package["version"]
        short = version_parts(version)
        raw = metadata.read_text(encoding="utf-8")
        for key, value in (("AMDLVersion", version), ("CFBundleShortVersionString", short)):
            old = f"<key>{key}</key><string>{info[key]}</string>"
            if raw.count(old) != 1:
                raise ValueError("unexpected Info.plist layout")
            raw = raw.replace(old, f"<key>{key}</key><string>{value}</string>")
        info = plistlib.loads(raw.encode())
        metadata.write_text(raw, encoding="utf-8")
    if info["CFBundleShortVersionString"] != version_parts(info["AMDLVersion"]):
        raise ValueError("inconsistent Mac marketing version")
    print(info["AMDLVersion"])


if __name__ == "__main__":
    main()
