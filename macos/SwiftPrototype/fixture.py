"""Produce an offline AAC test set through the repository's real Go stream fixture."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

project = Path(__file__).resolve().parent
module = project.parents[1] / "apple-music-downloader"


def make_fixture():
    out = project / ".build" / "AudioFixture"
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        source = Path(tmp) / "source"
        source.mkdir()
        dest = Path(tmp) / "output"
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
            "sine=frequency=440:sample_rate=48000:duration=18",
            "-c:a", "aac", "-b:a", "96k", "-f", "hls", "-hls_time", "2",
            "-hls_list_size", "0", "-hls_segment_type", "fmp4",
            "-hls_fmp4_init_filename", "init.mp4", "index.m3u8"
        ], cwd=source, check=True)
        subprocess.run([
            "go", "-C", str(module), "test", "-mod=readonly", "-count=1",
            "-run", "^TestStreamGeneratedAACFixture$", "./utils/runv2"
        ], env=dict(os.environ, AMDL_STREAM_FIXTURE=str(source),
                    AMDL_STREAM_OUTPUT=str(dest)), check=True)
        receipt = json.loads((dest / "receipt.json").read_bytes())
        segments = receipt["stream"]["segments"]
        if not receipt["ok"] or len(segments) < 6:
            raise ValueError("missing segmented Go output")
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i",
            str(dest / "complete.m4a"), "-f", "null", "-"
        ], check=True)
        # Only individual parts go into the app. No full-track file or HLS source.
        out.mkdir(exist_ok=True)
        for name in ["init.mp4", *(f"segment-{i}.m4s" for i in range(len(segments))), "receipt.json"]:
            shutil.copyfile(dest / name, out / name)
        print(f"Go fixture: {len(segments)} segments, {receipt['stream']['duration']:.3f}s")


if __name__ == "__main__":
    make_fixture()
