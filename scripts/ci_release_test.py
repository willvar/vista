import argparse
import hashlib
import json
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch

from ci_native import ROOT, build_version
from ci_release import TARGETS, UNNOTARIZED_NOTICE, check_tag, collect


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".vista").mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=ROOT / ".vista")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.version, self.source = "v0.1.13", "a" * 40
        self.reports = []
        for target in sorted(TARGETS):
            system, arch = target.split("/")
            folder = self.root / "artifacts" / target.replace("/", "_")
            (folder / "dist").mkdir(parents=True)
            required = {"windows": "TestNativeWindowsTray", "linux": "TestNativeLinuxTray",
                        "darwin": "TestNativeDarwinDesktop"}[system]
            report = {"target": target, "source_commit": self.source, "source_modified": False,
                      "version": self.version, "status": "passed", "binary_sha256": "b" * 64, "cgo_enabled": False,
                      "tests": {"required_passed": ["vista/desktop/" + required, "vista/internal/launch/TestNativeApplication",
                                                    "vista/internal/launch/TestNativeResetPort"]}}
            if system == "darwin":
                report["macos_distribution"] = "developer-id-notarized"
            name = f"vista_{self.version}_{system}_{arch}" + (".zip" if system == "windows" else ".tar.gz")
            data = ("tested archive: " + target).encode()
            (folder / "dist" / name).write_bytes(data)
            report.update(archive=name, archive_sha256=hashlib.sha256(data).hexdigest(), archive_size=len(data))
            path = folder / "report.json"
            path.write_text(json.dumps(report))
            self.reports.append(path)

    def collect(self, tag_notes=None):
        return collect(self.version, self.source, self.root / "artifacts", self.root / "release", tag_notes=tag_notes)

    def test_only_stable_versions_or_dev_can_be_built(self):
        for version in ("dev", "v0.1.13", "v2.0.0"):
            self.assertEqual(build_version(version), version)
        for version in ("v01.2.3", "1.2.3", "v1.2.3-rc.1", "v1.2.3 extra", "../v1.2.3"):
            with self.subTest(version=version), self.assertRaises(argparse.ArgumentTypeError):
                build_version(version)

    def test_tag_must_be_annotated_and_match_tested_source(self):
        with patch("ci_release.subprocess.check_output", side_effect=["tag\n", self.source + "\n", "Release notes\n"]):
            check_tag(self.version, self.source)
        for replies in (["commit\n"], ["tag\n", "b" * 40], ["tag\n", self.source, ""]):
            with self.subTest(replies=replies), patch("ci_release.subprocess.check_output", side_effect=replies):
                with self.assertRaises(ValueError):
                    check_tag(self.version, self.source)
        with self.assertRaises(ValueError):
            check_tag("dev", self.source)

    def test_collects_exact_tested_bytes_and_sorted_checksums(self):
        text = self.collect()
        lines = text.splitlines()
        self.assertEqual(len(lines), len(TARGETS))
        names = []
        for line in lines:
            checksum, name = line.split("  ")
            self.assertEqual(hashlib.sha256((self.root / "release" / name).read_bytes()).hexdigest(), checksum)
            names.append(name)
        self.assertEqual(names, sorted(names))
        self.assertEqual((self.root / "release" / "SHA256SUMS").read_text(), text)

    def test_workflow_covers_all_six_release_targets(self):
        expected = {f"{system}/{arch}" for system in ("linux", "windows", "darwin") for arch in ("amd64", "arm64")}
        self.assertEqual(set(TARGETS), expected)
        workflow = (ROOT / ".github/workflows/validate.yml").read_text()
        matrix, = re.findall(r"^\s+target: .*fromJSON\(.*? '(\[.*?\])' \|\| '(\[.*?\])'\)", workflow, re.M)
        self.assertCountEqual(json.loads(matrix[0]), (target for target in TARGETS if target.startswith("windows/")))
        self.assertCountEqual(json.loads(matrix[1]), TARGETS)
        for mapping in ("runs-on", "name: native-"):
            match, = re.findall(rf"^\s+{mapping}.*?fromJSON\('([^']+)'\)\[matrix\.target\]", workflow, re.M)
            self.assertCountEqual(json.loads(match), TARGETS)

    def test_rejects_incomplete_platform_results(self):
        for path in self.reports:
            with self.subTest(target=path.parent.name):
                data = path.read_bytes()
                path.unlink()
                with self.assertRaises(ValueError):
                    self.collect()
                path.write_bytes(data)

    def test_rejects_wrong_source_version_or_unsuccessful_results(self):
        path = self.reports[0]
        original = json.loads(path.read_text())
        for key, value in (("source_commit", "b" * 40), ("source_modified", True),
                           ("version", "dev"), ("status", "failed"), ("tests", {}),
                           ("archive", "other.zip"), ("archive_size", 0), ("cgo_enabled", True)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                path.write_text(json.dumps(dict(original, **{key: value})))
                self.collect()
        self.assertFalse((self.root / "release").exists())

    def test_rejects_missing_mac_distribution_evidence(self):
        path = self.reports[0]
        report = json.loads(path.read_text())
        self.assertTrue(report["target"].startswith("darwin/"))
        report.pop("macos_distribution")
        path.write_text(json.dumps(report))
        with self.assertRaisesRegex(ValueError, "lacks verified distribution evidence"):
            self.collect()

    def test_unnotarized_release_must_be_disclosed_in_signed_tag_notes(self):
        for path in self.reports[:2]:
            report = json.loads(path.read_text())
            self.assertTrue(report["target"].startswith("darwin/"))
            report["macos_distribution"] = "ad-hoc-unnotarized"
            path.write_text(json.dumps(report))
        with self.assertRaisesRegex(ValueError, "release notes must disclose"):
            self.collect(tag_notes="Release notes without distribution details")
        self.assertFalse((self.root / "release").exists())
        self.assertEqual(len(self.collect(tag_notes="Release notes.\n" + UNNOTARIZED_NOTICE).splitlines()), len(TARGETS))

    def test_rejects_different_mac_distribution_policies(self):
        path = self.reports[0]
        report = json.loads(path.read_text())
        report["macos_distribution"] = "ad-hoc-unnotarized"
        path.write_text(json.dumps(report))
        with self.assertRaisesRegex(ValueError, "same distribution policy"):
            self.collect()

    def test_rejects_duplicate_platform_results(self):
        self.reports[-1].write_bytes(self.reports[0].read_bytes())
        with self.assertRaises(ValueError):
            self.collect()

    def test_rejects_archive_changed_after_native_validation(self):
        path = self.reports[0]
        report = json.loads(path.read_text())
        (path.parent / "dist" / report["archive"]).write_bytes(b"changed archive")
        with self.assertRaises(ValueError):
            self.collect()


if __name__ == "__main__":
    unittest.main()
