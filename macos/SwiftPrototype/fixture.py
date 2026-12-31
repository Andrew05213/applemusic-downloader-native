"""Produce an offline AAC test set through the repository's real Go stream fixture."""
from array import array
from functools import lru_cache
import json
import math
import wave
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

project = Path(__file__).resolve().parent
module = project.parents[1] / "apple-music-downloader"


# Each study uses a different tempo, chord progression and picking pattern.
STUDIES = [
    (76, [50, 46, 53, 48], [1, 3, 2, 4, 3, 2, 1, 2]),
    (94, [53, 48, 50, 46], [3, 1, 2, 3, 4, 3, 2, 3]),
    (68, [46, 48, 45, 50], [1, 2, 3, 2, 1, 2, 4, 3]),
    (88, [45, 46, 50, 48], [2, 3, 4, 3, 1, 2, 3, 1]),
    (72, [53, 45, 46, 48], [4, 2, 1, 3, 2, 1, 3, 2]),
    (80, [48, 53, 46, 50], [1, 4, 3, 2, 3, 1, 2, 3]),
]


def render_study(path, index):
    bpm, progression, pattern = STUDIES[index]
    rate = 24000
    step = round(rate * 30 / bpm)
    music = array("i", [0]) * (step * 96 + rate * 2)

    @lru_cache(None)
    def note(midi, bass):
        freq = 440 * 2 ** ((midi - 69) / 12)
        length = step * (9 if bass else 5)
        sound = array("h")
        for i in range(length):
            phase = math.tau * freq * i / rate
            env = min(1, i / 600, (length - i) / 1200) * math.exp(-4 * i / length)
            sample = math.sin(phase) + (0.08 + index * 0.03) * math.sin(2.002 * phase)
            sound.append(round(5800 * env * sample))
        return sound

    def mix(start, midi, bass=False):
        for offset, value in enumerate(note(midi, bass)):
            if start + offset >= len(music):
                break
            music[start + offset] += value

    for bar, root in enumerate(progression * 3):
        chord = [root, root + (3 if root in (45, 50) else 4), root + 7, root + 12, root + 19]
        mix(bar * 8 * step, root - 12, True)
        for beat, tone in enumerate(pattern):
            if bar >= 8 and beat % 2:
                continue
            mix((bar * 8 + beat) * step, chord[tone] + (12 if 4 <= bar < 8 and beat % 4 == 0 else 0))
    with wave.open(str(path), "wb") as output:
        output.setparams((1, 2, rate, 0, "NONE", ""))
        output.writeframes(array("h", music).tobytes())


def make_fixture(index=None):
    out = project / ".build" / "AudioFixture"
    if index is not None:
        out = out / f"study-{index}"
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        source = Path(tmp) / "source"
        source.mkdir()
        dest = Path(tmp) / "output"
        inputs = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=18"]
        if index is not None:
            render_study(source / "study.wav", index)
            inputs = ["-i", "study.wav", "-ar", "48000"]
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", *inputs,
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
        if index is not None:
            with wave.open(str(source / "study.wav"), "rb") as audio:
                levels = []
                while block := audio.readframes(audio.getframerate() // 20):
                    pcm = array("h", block)
                    rms = math.sqrt(sum(x*x for x in pcm) / len(pcm)) / 32768
                    levels.append(round(min(1, 5*rms), 4))
                (out / "levels.json").write_text(json.dumps(levels))
        for name in ["init.mp4", *(f"segment-{i}.m4s" for i in range(len(segments))), "receipt.json"]:
            shutil.copyfile(dest / name, out / name)
        print(f"Go fixture: {len(segments)} segments, {receipt['stream']['duration']:.3f}s")


if __name__ == "__main__":
    make_fixture()
    for study in range(len(STUDIES)):
        make_fixture(study)
