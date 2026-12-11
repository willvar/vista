import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import ci_mobile
import ci_providers
import ci_release
import prepared_inputs
from mobile_package import android_version, ipa_name, mobile_version
from ci_native import ROOT, build_version, sha256
from ci_release import accept_devices
from ci_release import TARGETS, UNNOTARIZED_NOTICE, check_tag, collect, BROWSER_PROJECTS, certify, verify_bundle, release_notes, upload_candidate


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".vista").mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=ROOT / ".vista")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.version, self.source = "v0.1.13", "a" * 40
        self.reports = self.make_native_reports(self.root / "artifacts", self.version)

    def make_native_reports(self, artifacts, version):
        reports = []
        for target in sorted(TARGETS):
            system, arch = target.split("/")
            folder = artifacts / target.replace("/", "_")
            (folder / "dist").mkdir(parents=True)
            required = {"windows": "TestNativeWindowsTray", "linux": "TestNativeLinuxTray",
                        "darwin": "TestNativeDarwinDesktop"}[system]
            report = {"target": target, "source_commit": self.source, "source_modified": False,
                      "version": version, "status": "passed", "binary_sha256": "b" * 64, "cgo_enabled": False,
                      "tests": {"required_passed": ["vista/desktop/" + required, "vista/internal/launch/TestNativeApplication",
                                                    "vista/internal/launch/TestNativeResetPort"]}}
            if system == "windows":
                report["tests"]["required_passed"].append("vista/internal/instance/TestReplaceRecordWaitsForWindowsReader")
            if system == "darwin":
                report["macos_distribution"] = "developer-id-notarized"
            name = f"vista_{version}_{system}_{arch}" + (".zip" if system == "windows" else ".tar.gz")
            data = ("tested archive: " + target).encode()
            (folder / "dist" / name).write_bytes(data)
            report.update(archive=name, archive_sha256=hashlib.sha256(data).hexdigest(), archive_size=len(data))
            path = folder / "report.json"
            path.write_text(json.dumps(report))
            reports.append(path)
        return reports

    def collect(self, tag_notes=None):
        return collect(self.version, self.source, self.root / "artifacts", self.root / "release", tag_notes=tag_notes)

    def test_only_supported_release_labels_or_dev_can_be_built(self):
        for version in ("dev", "preview-1", "v0.1.13", "v2.0.0"):
            self.assertEqual(build_version(version), version)
        for version in ("preview-2", "Preview 1", "v01.2.3", "1.2.3", "v1.2.3-rc.1", "v1.2.3 extra", "../v1.2.3"):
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

    def test_ci_and_workflow_cover_exactly_the_supported_desktops(self):
        expected = {"linux/amd64", "linux/arm64", "windows/amd64", "windows/arm64", "darwin/amd64", "darwin/arm64"}
        self.assertEqual(set(TARGETS), expected)
        workflow = (ROOT / ".github/workflows/validate.yml").read_text()
        native_job = workflow.split("\n  native:\n", 1)[1].split("\n  mobile:\n", 1)[0]
        preview, = re.findall(r"^\s+target: .*?github\.event_name == 'push' && '(\[[^']+\])'", native_job, re.M)
        self.assertCountEqual(json.loads(preview), [target for target in TARGETS if target.startswith('windows/')])
        matrix, = re.findall(r"^\s+target: .* '((?:\[\"linux/amd64\").*?\])'\)", native_job, re.M)
        self.assertCountEqual(json.loads(matrix), TARGETS)
        self.assertIn("inputs.release_version == 'v0.0.1' && matrix.target == 'windows/arm64' && 'ubuntu-24.04'", native_job)
        mapping, = re.findall(r"^\s+runs-on: .*?fromJSON\('([^']+)'\)\[matrix\.target\]", workflow, re.M)
        self.assertCountEqual(json.loads(mapping), TARGETS)
        scope = (ROOT / "web/scripts/e2e-coverage.ts").read_text()
        targets, = re.findall(r"^export const nativeTargets = (\[.*\])$", scope, re.M)
        self.assertCountEqual(json.loads(targets.replace("'", '"')), TARGETS)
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

    def make_mobile_reports(self, *, signed=False):
        # This suite tests the release chain; package format parsing is covered
        # separately and real signing verification runs on the final files.
        for fn, kw in [('verify_ipa', {}), ('apk_payload', {'side_effect': lambda p, arch: sha256(p)}),
                       ('android_metadata', {}), ('verify_signers', {})]:
            pending = patch.object(ci_mobile, fn, **kw)
            pending.start(); self.addCleanup(pending.stop)
        mobile = self.root / 'mobile'
        for platform in ('ios', 'android'):
            directory = mobile / f'mobile-{platform}-{self.source}'
            directory.mkdir(parents=True)
            files = []
            for target, name in ci_mobile.names(self.version).items():
                if not target.startswith(platform + '/'):
                    continue
                p = directory / name
                p.write_bytes(('simulated CI bytes for ' + target).encode())
                e = {'target': target, 'archive': name, 'archive_sha256': sha256(p), 'archive_size': p.stat().st_size}
                if platform == 'android':
                    e['payload_sha256'] = sha256(p)
                    if signed:
                        e['signed'] = True
                files.append(e)
            (directory / 'report.json').write_text(json.dumps({'source': self.source, 'version': self.version,
                'run': '600', 'platform': platform, 'files': files}))
        return mobile

    def record_prepared(self, mobile):
        folder = mobile / ('mobile-android-' + self.source)
        files = {e['archive']: e['archive_sha256'] for e in json.loads((folder / 'report.json').read_text())['files']}
        native = [(json.loads(p.read_text()), p) for p in self.reports]
        files.update({r['archive']: r['archive_sha256'] for r, _ in native})
        claim = {'source': self.source, 'version': self.version, 'schema': 1, 'frontend': 'f' * 64, 'files': files}
        proof = folder / prepared_inputs.MANIFEST
        proof.write_bytes(prepared_inputs.encode(claim))
        digest = sha256(proof)
        for report, path in native:
            report['prepared_inputs_sha256'] = digest
            path.write_text(json.dumps(report))
        return digest

    def test_prepared_candidate_binds_all_tested_signed_files(self):
        mobile = self.make_mobile_reports(signed=True)
        browsers = self.make_browser_reports()
        digest = self.record_prepared(mobile)
        output = self.root / 'external'
        args = (self.version, self.source, self.root / 'artifacts', browsers, output, '600', mobile)
        with self.assertRaisesRegex(ValueError, 'external input provenance'):
            certify(*args)
        h = certify(*args, prepared_digest=digest)
        self.assertEqual(verify_bundle(self.version, self.source, output, allow_inputs=True)[0], h)
        data = json.loads((output / 'candidate.json').read_text())
        self.assertEqual(data['prepared_inputs']['sha256'], digest)
        files = data['prepared_inputs']['manifest']['files']
        files[next(iter(files))] = '0' * 64
        (output / 'candidate.json').write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, 'digest mismatch'):
            verify_bundle(self.version, self.source, output, allow_inputs=True)
        # A coherent manifest still cannot substitute for the files actually tested.
        other = hashlib.sha256(prepared_inputs.encode(data['prepared_inputs']['manifest'])).hexdigest()
        data['prepared_inputs']['sha256'] = other
        for r in data['native']:
            if 'prepared_inputs_sha256' in r:
                r['prepared_inputs_sha256'] = other
        (output / 'candidate.json').write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, 'differ from the builder manifest'):
            verify_bundle(self.version, self.source, output, allow_inputs=True)

    def test_bundle_is_bound_to_same_browser_binary_and_rejects_missing_or_tampered_files(self):
        browsers = self.make_browser_reports()
        output = self.root / "release"
        report = browsers / BROWSER_PROJECTS[0] / "browser-evidence.json"
        original = report.read_text()
        mobile = self.make_mobile_reports()
        for value in ({"binary_sha256": "c" * 64}, {"passed": 1}, {"planned": 0, "passed": 0}):
            report.write_text(json.dumps({**json.loads(original), **value}))
            with self.assertRaisesRegex(ValueError, "exact Linux"):
                certify(self.version, self.source, self.root / "artifacts", browsers, output, "600", mobile)
        report.write_text(original)
        digest = certify(self.version, self.source, self.root / "artifacts", browsers, output, "600", mobile)
        # No Actions or other GitHub lookup is needed once CI certified the bundle.
        with patch("ci_release.github_entries", side_effect=AssertionError("Actions unavailable")):
            self.assertEqual(verify_bundle(self.version, self.source, output, allow_inputs=True)[0], digest)
            with self.assertRaisesRegex(ValueError, 'device acceptance'):
                verify_bundle(self.version, self.source, output)
        for archive in output.glob("*.zip"):
            archive.write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "archive differs"):
                verify_bundle(self.version, self.source, output)
            break

    def test_v001_includes_mobile_and_the_packaged_arm64_windows_target(self):
        self.version = 'v0.0.1'
        artifacts = self.root / 'v001-artifacts'
        self.make_native_reports(artifacts, self.version)
        arm = artifacts / 'windows_arm64/report.json'
        report = json.loads(arm.read_text())
        report.pop('tests')
        arm.write_text(json.dumps(dict(report, status='packaged', phase='package')))
        output = self.root / 'v001-bundle'
        digest = certify(self.version, self.source, artifacts, self.make_browser_reports(), output, '600', self.make_mobile_reports())
        initial = verify_bundle(self.version, self.source, output, allow_inputs=True)
        self.assertEqual(initial[0], digest)
        self.assertEqual(set(initial[1]['mobile_inputs']), {'android/amd64', 'android/arm64', 'ios/arm64'})
        self.assertEqual(len(initial[1]['native']), 6)

    def test_preview_verifier_admits_only_current_archive_names(self):
        self.version = 'preview-1'
        artifacts = self.root / 'preview-artifacts'
        self.make_native_reports(artifacts, self.version)
        output = self.root / 'preview-bundle'
        digest = certify(self.version, self.source, artifacts, self.make_browser_reports(),
                         output, '600', self.make_mobile_reports())
        self.assertEqual(verify_bundle(self.version, self.source, output, allow_inputs=True)[0], digest)
        manifest_path = output / 'candidate.json'
        manifest = json.loads(manifest_path.read_text())
        windows = next(r for r in manifest['native'] if r['target'] == 'windows/amd64')
        windows.update(archive='vista_preview-1_windows_arm64.zip')
        manifest_path.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, 'invalid candidate archive name'):
            verify_bundle(self.version, self.source, output, allow_inputs=True)

    def assemble_provider_fixture(self, output):
        mobile = self.make_mobile_reports(signed=True)
        prepared = self.record_prepared(mobile)
        browsers = self.make_browser_reports()
        github_native = self.root / 'artifacts'
        apple_native = self.root / 'apple-native'
        apple_native.mkdir()
        build = 'c' * 24
        ios_report = mobile / ('mobile-ios-' + self.source) / 'report.json'
        ios_report.write_text(json.dumps(dict(json.loads(ios_report.read_bytes()), run=build)))
        apple_mobile = self.root / 'apple-mobile'
        shutil.copytree(ios_report.parent, apple_mobile / ios_report.parent.name)
        github = self.root / 'github-part'
        cm = self.root / 'apple-part'
        with patch.object(prepared_inputs, 'frontend', return_value='f' * 64):
            certify(self.version, self.source, github_native, browsers, github, '600', mobile, prepared, provider='github')
            certify(self.version, self.source, apple_native, self.root / 'no-browsers', cm, build, apple_mobile, provider='codemagic')
        store = self.root / 'remote-apple'
        ci_providers.pack_apple(cm, store)
        assets = {p.name: {'name': p.name, 'short_lived_download_url': p.name, 'size_in_bytes': p.stat().st_size}
                  for p in store.iterdir()}
        apple = json.loads((cm / 'candidate.json').read_bytes())

        def fetch_gh(cmd, **kw):
            self.assertEqual(cmd[:3], ['gh', 'run', 'download'])
            dest = Path(cmd[cmd.index('--dir') + 1]); name = cmd[cmd.index('--name') + 1]
            if name == 'github-inputs':
                shutil.copytree(github, dest)
            else:
                self.assertEqual(name, 'github-manifest')
                dest.mkdir(); shutil.copyfile(github / 'candidate.json', dest / 'candidate.json')

        with (patch('ci_release.git'), patch('ci_release.prepared_inputs.assert_source'),
              patch('ci_release.check_release_lineage'), patch('ci_release.github_candidate'),
              patch('ci_release.subprocess.run', side_effect=fetch_gh),
              patch('ci_providers.apple_evidence', autospec=True, return_value=(apple, assets)),
              patch('ci_providers.response', side_effect=lambda name: (store / name).open('rb'))):
            digest = ci_release.assemble(self.version, self.source, '600', build, output)
            self.assertEqual(ci_release.confirmed_inputs(self.version, self.source, output)[0], digest)
            # Changing a provider's authoritative receipt after local assembly invalidates the inputs.
            apple['frontend'] = 'a' * 64
            with self.assertRaisesRegex(ValueError, 'same embedded frontend'):
                ci_release.confirmed_inputs(self.version, self.source, output)
        return digest

    def test_publication_resumes_a_partial_draft_without_querying_actions(self):
        output = self.root / "release"
        initial = self.assemble_provider_fixture(output)
        manifest = json.loads((output / 'candidate.json').read_text())
        self.assertEqual(manifest['providers']['codemagic']['build'], 'c' * 24)
        self.assertEqual(len(manifest['native']), 6)
        android = manifest['mobile_inputs']['android/arm64']
        path = output / android['archive']
        original = path.read_bytes()
        path.write_bytes(original + b'changed signing data')
        with self.assertRaisesRegex(ValueError, 'already signed and verified input'):
            ci_mobile.public_files(manifest['mobile_inputs'], output, self.version)
        path.write_bytes(original)
        files = ci_mobile.public_files(manifest['mobile_inputs'], output, self.version)
        targets = {t: {'sha256': files[t]['archive_sha256'], 'environment': 'emulator' if t=='android/amd64' else 'physical',
                       'passed':list(c)} for t,c in ci_mobile.DEVICE_CHECKS.items()}
        evidence = self.root / 'devices.json'
        proof = {'source':self.source, 'version':self.version, 'run':'600', 'targets': targets}
        with patch('ci_release.confirmed_inputs', return_value=(initial,manifest)):
            evidence.write_text(json.dumps({**proof, 'run': '601'}))
            with self.assertRaisesRegex(ValueError, 'identify the candidate'):
                accept_devices(self.version, self.source, output, evidence)
            evidence.write_text(json.dumps(proof))
            digest = accept_devices(self.version, self.source, output, evidence)
        self.assertNotEqual(digest, initial)
        self.assertEqual(len((output/'SHA256SUMS').read_text().splitlines()), len(TARGETS) + 3)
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
                self.assertEqual(len(release["assets"]), len(TARGETS) + 4)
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

    def test_preview_names_and_platform_metadata(self):
        self.assertEqual(android_version('preview-1'), ('Preview 1', 1))
        self.assertEqual(mobile_version('preview-1'), ('0.0.1', 1, '1.0.0'))
        self.assertEqual(ipa_name('preview-1'), 'vista_preview-1_ios_arm64.ipa')
        self.assertTrue(all(name.startswith('vista_preview-1_') for name in ci_mobile.names('preview-1').values()))

    def test_preview_upload_is_a_prerelease_and_never_latest(self):
        sums = self.root / "SHA256SUMS"
        sums.write_bytes(b"verified test manifest")
        digest = "d" * 64
        release = {"id": 42, "tag_name": "preview-1", "draft": True, "prerelease": True,
                   "body": f"<!-- Vista-Candidate-SHA256: {digest} -->", "html_url": "preview-url",
                   "assets": [{"name": sums.name, "size": sums.stat().st_size, "state": "uploaded", "digest": "sha256:"+sha256(sums)}]}
        replies = [[], [[release]], release, release, dict(release, draft=False)]
        with (patch("ci_release.verify_bundle", return_value=(digest, {"native": []})),
              patch("ci_release.verify_release_tag"), patch("ci_release.release_notes", return_value="Release notes"),
              patch("ci_release.check_release_lineage"), patch("ci_release.subprocess.run") as create,
              patch("ci_release.subprocess.check_output", side_effect=map(json.dumps, replies)) as api):
            self.assertEqual(upload_candidate("owner/repo", "preview-1", self.source, self.root), "preview-url")
            args, = create.call_args.args
            self.assertEqual(args[args.index("--title")+1], "Preview 1")
            self.assertIn("--prerelease", args)
            self.assertIn("--latest=false", args)
            self.assertIn("make_latest=false", api.call_args.args[0])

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
