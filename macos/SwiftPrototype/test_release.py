"""Run on temporary fixtures only, with no keychain, network, guest or Apple account."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import notices
from release_review import summarize
import signing


class NoticeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.packages = {"dtc/1.8.1": {"files": {}}, "glib/2.90.2": {"files": {}}}

    def test_original_and_reimported_runtime(self):
        report = notices.supplement(self.root, self.packages, stage=True)
        self.assertEqual(sum(len(r["documents"]) for r in report.values()), 5)
        self.assertEqual(report, notices.supplement(self.root, self.packages, stage=True))
        self.assertEqual(report, notices.supplement(self.root, self.packages))

    def test_missing_tampered_and_unreviewed(self):
        notices.supplement(self.root, self.packages, stage=True)
        file = self.root / "glib/2.90.2/licenses/COPYING-glib-LGPL-2.1.txt"
        file.write_text("wrong")
        with self.assertRaises(ValueError):
            notices.supplement(self.root, self.packages)
        file.unlink()
        with self.assertRaises(ValueError):
            notices.supplement(self.root, self.packages)
        with self.assertRaises(ValueError):
            notices.supplement(self.root, {"dtc/99.0": {"files": {}}}, stage=True)

    def test_index_links(self):
        for name in ("LICENSE", "NOTICE", "MAC-NOTICE.txt", "service-go/go license"):
            path = self.root / name
            path.parent.mkdir(exist_ok=True)
            path.write_text("example")
        tools = {"homebrew": self.packages}
        go = {"standardLibraryLicense": {"path": "go license"}, "modules": []}
        notices.supplement(self.root / "third-party-licenses/mac-tools", self.packages, stage=True)
        html = notices.index(self.root, tools, go).decode()
        self.assertIn("go%20license", html)
        self.assertIn("COPYING-glib-LGPL-2.1.txt", html)
        self.assertIn("LICENSE-libfdt-BSD-2-Clause.txt", html)
        self.assertNotIn(str(self.root), html)


class SigningTests(unittest.TestCase):
    name = "Developer ID Application: Example (ABCDEFG123)"

    def test_no_ci_identity_or_unpaired_notary(self):
        for env in ({"CI": "true", "AMDL_DEVELOPER_ID": self.name}, {"AMDL_NOTARY_PROFILE": "test"},
                    {"AMDL_DEVELOPER_ID": "Apple Development: Example"}):
            with patch.dict(os.environ, env, clear=True), self.assertRaises(ValueError):
                signing.preflight()

    def test_timestamp_team_and_runtime(self):
        with patch.dict(os.environ, {"AMDL_DEVELOPER_ID": self.name}, clear=True):
            lines = ["Authority=" + self.name, "Timestamp=now", "TeamIdentifier=ABCDEFG123",
                     "CodeDirectory v=20500 flags=0x10000(runtime)"]
            with patch.object(signing.subprocess, "check_output", return_value="\n".join(lines)):
                signing.verify_identity(Path("example.app"))
            for index in range(len(lines)):
                with patch.object(signing.subprocess, "check_output",
                                  return_value="\n".join(lines[:index] + lines[index+1:])), self.assertRaises(ValueError):
                    signing.verify_identity(Path("example.app"))

    def test_rejected_and_stapled_image(self):
        env = {"AMDL_DEVELOPER_ID": self.name, "AMDL_NOTARY_PROFILE": "example"}
        with patch.dict(os.environ, env, clear=True), patch.object(signing, "sign"), \
             patch.object(signing, "verify_identity"), patch.object(signing.subprocess, "check_output") as output, \
             patch.object(signing.subprocess, "run") as run:
            output.side_effect = [f'"{self.name}"', b'{"status":"Invalid"}', f'"{self.name}"', b'{"status":"Accepted"}']
            with self.assertRaises(ValueError):
                signing.finish_image(Path("x.dmg"))
            run.assert_not_called()
            self.assertTrue(all(signing.finish_image(Path("x.dmg")).values()))
            self.assertEqual([call.args[0][2] for call in run.call_args_list], ["staple", "validate", "--type"])


class ReviewTests(unittest.TestCase):
    def test_hvf_and_permissions_are_independent(self):
        audit = dict(gatekeeper={"accepted": True}, licenseIndexVerified=True, missingLicenseCandidates=[],
                     supplementalNotices={"dtc": {}}, tools={}, homebrew={}, debian=[], go={"modules": []},
                     wrapperCommit="example", policies={})
        install = dict(gatekeeper=audit["gatekeeper"], hvfEntitlement=True, jitEntitlement=True,
                       verifiedAfterEject=True, signature="Developer ID", notarized=True, commit="example",
                       version="1", sha256="fixture", lifecycle={}, imageChecks=dict(submitted=True,
                       accepted=True, ticketValidated=True, gatekeeperAccepted=True))
        smoke = dict(passed=True, recoveredAfterEOF=True, databaseReused=True, realAccountsUsed=0,
                     serviceCycles=[dict(exitCode=0, guestMachine="aarch64", accelerator="hvf") for _ in range(3)])
        report = summarize(install, audit, smoke)
        self.assertFalse(report["publicReleaseAllowed"])
        self.assertFalse(report["technicalBlockers"])
        smoke["serviceCycles"][1]["accelerator"] = "tcg"
        self.assertEqual(summarize(install, audit, smoke)["technicalBlockers"], ["hvfEveryBoot"])
        install["hvfEntitlement"] = False
        with self.assertRaises(ValueError):
            summarize(install, audit, smoke)


if __name__ == "__main__":
    unittest.main()
