import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from regression import check_image, go_summary, summarize


class RegressionTests(unittest.TestCase):
    def setUp(self):
        self.trace = [dict(elapsedMS=(i + 1) * 10000, requestMS=i, positionMS=4000,
                           appKiB=1000+i, serviceKiB=2000, guestKiB=3000) for i in range(180)]
        self.soak = dict(seconds=1800, samples=180, loads=90, resumes=90, seeks=90, pages=6)

    def test_same_pages_compared(self):
        stats = summarize(self.trace, self.soak, 180)
        self.assertEqual(stats["appKiB"]["growth"], 168)
        self.assertEqual(stats["p95RequestMS"], 170)
        self.assertEqual(stats["guestKiB"]["growth"], 0)

    def test_short_or_missing_samples_do_not_pass(self):
        with self.assertRaises(ValueError):
            summarize(self.trace[:-1], self.soak, 180)
        with self.assertRaises(ValueError):
            summarize(self.trace, dict(self.soak, seconds=1799), 180)
        for k, v in (("elapsedMS", 999999), ("requestMS", 9000), ("positionMS", 0), ("appKiB", 0)):
            bad = [dict(self.trace[0], **{k: v})] + self.trace[1:]
            with self.assertRaises(ValueError):
                summarize(bad, self.soak, 180)

    def test_go_counts_only_top_level(self):
        events = [dict(Package="p", Action=action, Test=name) for name, action in
                  [("TestOne/sub", "pass"), ("TestOne", "pass"), ("TestTwo", "skip"), (None, "pass")]]
        summary = go_summary(map(json.dumps, events))
        self.assertEqual(summary["passed"], 1)
        self.assertEqual(summary["skipped"], ["p:TestTwo"])

    def test_image_identity(self):
        with TemporaryDirectory() as folder:
            work = Path(folder)
            image = work / "fixture-macOS-arm64.dmg"
            image.write_bytes(b"fixture")
            digest = hashlib.sha256(image.read_bytes()).hexdigest()
            check = image.with_suffix(".dmg.sha256")
            check.write_text(digest + "  " + image.name)
            record = dict(name=image.name, sha256=digest, bytes=7)
            self.assertEqual(check_image(work, record), digest)
            image.write_bytes(b"altered")
            with self.assertRaises(ValueError):
                check_image(work, record)


if __name__ == "__main__":
    unittest.main()
