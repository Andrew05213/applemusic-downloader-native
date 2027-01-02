"""Mac regression evidence. Inputs come from the same checkout and installed image."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys
import tempfile


def require(condition, message):
    if not condition:
        raise ValueError(message)


def save(path, value):
    data = json.dumps(value, indent=2, sort_keys=True)
    path.write_text(data + "\n", encoding="utf-8")
    print(data, flush=True)


def go_summary(lines):
    results, tests, skipped, failed = {}, 0, [], []
    for line in lines:
        event = json.loads(line)
        package, name, action = event.get("Package"), event.get("Test"), event.get("Action")
        if not package or action not in ("pass", "skip", "fail"):
            continue
        if not name:
            results[package] = action
        elif "/" not in name:
            if action == "skip":
                skipped.append(package + ":" + name)
            elif action == "pass":
                tests += 1
            else:
                failed.append(package + ":" + name)
    return {"packages": len(results), "testedPackages": list(results.values()).count("pass"),
            "passed": tests, "skipped": skipped, "failed": failed,
            "packageFailures": [k for k, v in results.items() if v == "fail"]}


def suites(work, module, tools):
    # The Go audio test looks for a sibling desktop tools folder. Never modify the checkout.
    with tempfile.TemporaryDirectory(prefix="amdl-regression-") as temp:
        root = Path(temp)
        copy = root / module.name
        shutil.copytree(module, copy, ignore=shutil.ignore_patterns(".git", ".build", "node_modules"))
        subprocess.run(["ditto", tools, root / "electron" / "bin" / "audio-tools"], check=True)
        subprocess.run(["go", "vet", "-mod=readonly", "./..."], cwd=copy, check=True)
        artwork = root / "generated-artwork"
        artwork.mkdir()
        movie = root / "artwork.mp4"
        ffmpeg = [tools / "ffmpeg", "-nostdin", "-v", "error"]
        subprocess.run(ffmpeg + ["-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30", "-t", "4",
                                "-c:v", "libx264", "-bf", "2", "-g", "30", "-f", "hls", "-hls_time", "1",
                                "-hls_list_size", "0", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4",
                                "-hls_fmp4_init_filename", "init.mp4", artwork / "index.m3u8"], check=True)
        # macOS aliases /var to /private/var. t.TempDir and os.Getwd must agree after chdir.
        env = dict(os.environ, TMPDIR=str(Path(tempfile.gettempdir()).resolve(strict=True)),
                   AMDL_ARTWORK_FIXTURE=str(artwork), AMDL_ARTWORK_OUTPUT=str(movie))
        result = subprocess.run(["go", "test", "-json", "-mod=readonly", "-count=1", "./..."],
                                cwd=copy, env=env, stdout=subprocess.PIPE, text=True, errors="replace")
        lines = result.stdout.splitlines()
        summary = go_summary(lines)
        if result.returncode:
            save(work / "test-summary.json", {"go": summary, "goVet": True, "complete": False})
            for line in lines:
                event = json.loads(line)
                if event.get("Package") in summary["packageFailures"] and "Output" in event:
                    print(event["Output"], end="")
        result.check_returncode()
        subprocess.run(ffmpeg + ["-xerror", "-i", movie, "-map", "0:v:0", "-f", "null", "-"], check=True)
    require(summary["testedPackages"] and summary["passed"] and not summary["failed"]
            and not summary["packageFailures"], "Incomplete Go test run")
    require(not any(s.endswith(":TestBundledAudioExportRoundTrip") for s in summary["skipped"]),
            "Bundled audio tools skipped")
    swift = (work / "xctest.log").read_text(encoding="utf-8", errors="replace")
    totals = re.findall(r"Executed (\d+) tests?, (?:with )?(?:(\d+) tests? skipped and )?(\d+) failures?", swift)
    require(totals, "Missing XCTest summary")
    total, skipped, failures = map(lambda n: int(n or 0), totals[-1])
    require(total > 0 and failures == 0, "XCTest failed")
    save(work / "test-summary.json", {"go": summary, "goVet": True, "artworkDecode": True,
                                      "swift": {"total": total, "skipped": skipped, "failures": failures}})


def summarize(trace, result, expected):
    require(expected in (12, 180) and len(trace) == result["samples"] == expected, "Wrong sample count")
    require(result["seconds"] >= 10 * expected and result["pages"] == 6
            and result["loads"] == result["resumes"] == result["seeks"] == expected // 2,
            "Incomplete playback or navigation exercise")
    previous = 0
    for i, row in enumerate(trace, 1):
        elapsed = row["elapsedMS"]
        require(previous < elapsed and 10000 * i - 100 <= elapsed <= 10000 * i + 9000,
                "Stalled sampling clock")
        require(0 <= row["requestMS"] <= 8000 and row["positionMS"] > 0, "Unresponsive service or player")
        previous = elapsed
    times = sorted(r["requestMS"] for r in trace)
    stats = {"samples": len(trace), "elapsedMS": previous, "maxRequestMS": times[-1],
             "p95RequestMS": times[math.ceil(0.95 * len(times)) - 1]}
    # Compare whole rotation windows so the same six pages and fixtures are represented.
    width = 12 if expected == 180 else 3
    for key in ("appKiB", "serviceKiB", "guestKiB"):
        data = [r[key] for r in trace]
        require(min(data) > 0, "Missing resident memory sample")
        first, last = statistics.median(data[:width]), statistics.median(data[-width:])
        stats[key] = {"firstMedian": first, "lastMedian": last, "growth": last-first, "peak": max(data)}
    return stats


def check_image(work, install):
    image = work / install["name"]
    require(image.parent == work and image.name.endswith("-macOS-arm64.dmg")
            and not image.is_symlink() and image.stat().st_size == install["bytes"], "DMG size or path mismatch")
    digest = hashlib.sha256()
    with image.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    checksum = image.with_suffix(".dmg.sha256").read_text(encoding="utf-8").strip()
    require(digest.hexdigest() == install["sha256"] and checksum == digest.hexdigest() + "  " + image.name,
            "Final DMG changed after installation")
    return digest.hexdigest()


def verify(work):
    def read(name):
        return json.loads((work / (name + ".json")).read_bytes())

    report, install = read("smoke"), read("install")
    count = int(os.environ.get("AMDL_SOAK_SAMPLES", "12"))
    require(report["passed"] and not report["errors"] and report["realAccountsUsed"] == 0
            and report["online"]["jobs"] == 0 and report["recoveredAfterEOF"], "Regression incomplete")
    require(install["commit"] == os.environ["GITHUB_SHA"] and install["hvfEntitlement"]
            and install["jitEntitlement"] and install["accelerators"] == ["hvf", "tcg"], "Package mismatch")
    trace = read("stability")
    stats = summarize(trace, report["soak"], count)
    starts = [row["startMS"] for row in trace if "startMS" in row]
    require(len(starts) == count // 2 and 0 < min(starts) <= max(starts) <= 8000, "Slow or missing start")
    stats["maxStartMS"] = max(starts)
    stats["p95StartMS"] = sorted(starts)[math.ceil(0.95 * len(starts)) - 1]
    data = {"stability": stats, "extended": count == 180, "commit": install["commit"],
            "sha256": check_image(work, install), "publicReleaseAllowed": False,
            "accelerators": [cycle["accelerator"] for cycle in report["serviceCycles"]]}
    if count == 180:
        data["tests"] = read("test-summary")
        data["resourceCheck"] = (stats["appKiB"]["growth"] <= 256 * 1024
                                 and stats["serviceKiB"]["growth"] <= 192 * 1024)
    save(work / "regression.json", data)
    require(data.get("resourceCheck", True), "Excessive sustained RSS growth, inspect stability.json")


if __name__ == "__main__":
    if sys.argv[1] == "suites":
        suites(*map(Path, sys.argv[2:]))
    elif sys.argv[1] == "verify":
        verify(Path(sys.argv[2]))
    else:
        raise SystemExit("Expected suites or verify")
