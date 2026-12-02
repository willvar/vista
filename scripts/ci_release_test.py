import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from ci_native import ROOT, build_version
from ci_release import TARGETS, UNNOTARIZED_NOTICE, check_tag, collect, BROWSER_PROJECTS, certify, verify_bundle, release_notes, upload_candidate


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
            if system == "windows":
                report["tests"]["required_passed"].append("vista/internal/instance/TestReplaceRecordWaitsForWindowsReader")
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
        matrix, = re.findall(r"^\s+target: .* '((?:\[\"linux/amd64\").*?\])'\)", workflow, re.M)
        self.assertCountEqual(json.loads(matrix), TARGETS)
        mapping, = re.findall(r"^\s+runs-on: .*?fromJSON\('([^']+)'\)\[matrix\.target\]", workflow, re.M)
        self.assertCountEqual(json.loads(mapping), TARGETS)
        self.assertNotIn("contents: write", workflow)
        self.assertNotRegex(workflow, r"(?m)^\s+tags:")

    def make_browser_reports(self):
        root = self.root / "browsers"
        for project in BROWSER_PROJECTS:
            folder = root / project
            folder.mkdir(parents=True)
            (folder / "browser-evidence.json").write_text(json.dumps({"project": project, "source": self.source,
                "version": self.version, "binary_sha256": "b" * 64, "planned": 2, "passed": 2, "status": "passed"}))
        return root

    def test_bundle_is_bound_to_same_browser_binary_and_rejects_missing_or_tampered_files(self):
        browsers = self.make_browser_reports()
        output = self.root / "release"
        report = browsers / BROWSER_PROJECTS[0] / "browser-evidence.json"
        original = report.read_text()
        for value in ({"binary_sha256": "c" * 64}, {"passed": 1}, {"planned": 0, "passed": 0}):
            report.write_text(json.dumps({**json.loads(original), **value}))
            with self.assertRaisesRegex(ValueError, "exact Linux"):
                certify(self.version, self.source, self.root / "artifacts", browsers, output, "600")
        report.write_text(original)
        digest = certify(self.version, self.source, self.root / "artifacts", browsers, output, "600")
        # No Actions or other GitHub lookup is needed once CI certified the bundle.
        with patch("ci_release.github_entries", side_effect=AssertionError("Actions unavailable")):
            self.assertEqual(verify_bundle(self.version, self.source, output)[0], digest)
        for archive in output.glob("*.zip"):
            archive.write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "archive differs"):
                verify_bundle(self.version, self.source, output)
            break

    def test_publication_resumes_a_partial_draft_without_querying_actions(self):
        output = self.root / "release"
        digest = certify(self.version, self.source, self.root / "artifacts", self.make_browser_reports(), output, "600")
        release = {"id": 7, "tag_name": self.version, "draft": True, "assets": [], "html_url": "https://example.test/release",
                   "body": f"<!-- Vista-Candidate-SHA256: {digest} -->"}
        release_calls = []
        interrupted = False

        def github(command, **kwargs):
            nonlocal interrupted
            self.assertFalse(any("/actions/" in arg for arg in command))
            release_calls.append(command)
            if command[1:3] == ["release", "upload"]:
                self.assertTrue(release["draft"])
                self.assertNotIn("--clobber", command)
                if release["assets"] and not interrupted:
                    interrupted = True
                    raise subprocess.CalledProcessError(1, command)
                asset = Path(command[4])
                self.assertNotIn(asset.name, [entry["name"] for entry in release["assets"]])
                release["assets"].append({"name": asset.name, "size": asset.stat().st_size, "state": "uploaded",
                                          "digest": "sha256:" + hashlib.sha256(asset.read_bytes()).hexdigest()})
                return ""
            if any("releases?" in arg for arg in command):
                return json.dumps([[release]])
            if "PATCH" in command:
                self.assertEqual(len(release["assets"]), 7)
                release["draft"] = False
            return json.dumps(release)

        with patch("ci_release.subprocess.check_output", side_effect=github),              patch("ci_release.verify_release_tag", return_value="c" * 40),              patch("ci_release.release_notes", return_value="Release notes"),              patch("ci_release.check_release_lineage"):
            with self.assertRaises(subprocess.CalledProcessError):
                upload_candidate("owner/repo", self.version, self.source, output)
            self.assertTrue(release["draft"])
            self.assertEqual(len(release["assets"]), 1)
            self.assertEqual(upload_candidate("owner/repo", self.version, self.source, output), release["html_url"])
            self.assertFalse(release["draft"])
            self.assertEqual(upload_candidate("owner/repo", self.version, self.source, output), release["html_url"])
            self.assertEqual(sum("PATCH" in args for args in release_calls), 1)
            release["assets"][0]["digest"] = "sha256:wrong"
            with self.assertRaisesRegex(ValueError, "mismatched release asset"):
                upload_candidate("owner/repo", self.version, self.source, output)

    def test_signed_notes_bind_exact_manifest(self):
        notes, digest = "Changes for this version.", "d" * 64
        for payload in (notes, notes + "\n\nVista-Candidate-SHA256: " + "b" * 64):
            with patch("ci_release.git", return_value=payload), self.assertRaisesRegex(ValueError, "exact candidate"):
                release_notes(self.version, {"native": []}, digest)
        with patch("ci_release.git", return_value=f"{notes}\n\nVista-Candidate-SHA256: {digest}\n\n-----BEGIN SSH SIGNATURE-----\nexample"):
            self.assertEqual(release_notes(self.version, {"native": []}, digest), notes)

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
