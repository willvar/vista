from pathlib import Path
import plistlib
import subprocess
from tempfile import TemporaryDirectory
import unittest
import zipfile

import prepared_inputs as prepared
from unittest.mock import patch

from ci_native import macos_credentials, unpack, verify_macos_bundle
from package_release import DESKTOP_TARGETS, ROOT, executable_location, package


def binary_info(system, arch="amd64", cgo="0", main="vista/desktop"):
    return f"path {main}\nbuild GOOS={system}\nbuild GOARCH={arch}\nbuild CGO_ENABLED={cgo}\n"


class ProductArchives(unittest.TestCase):
    def setUp(self):
        (ROOT / ".vista").mkdir(exist_ok=True)

    def test_legal_files_are_byte_identical_in_windows_checkouts(self):
        for path in ('LICENSE', 'licenses/NOTICE'):
            with self.subTest(path=path):
                blob = 'HEAD:' + path
                original = subprocess.check_output(['git', 'cat-file', 'blob', blob], cwd=ROOT)
                checkout = subprocess.check_output(['git', '-c', 'core.autocrlf=true', 'cat-file', '--filters', blob], cwd=ROOT)
                self.assertTrue(checkout == original, 'Git must not convert the packaged legal bytes')

    def test_each_target_includes_one_vista_executable(self):
        for target in DESKTOP_TARGETS:
            system, arch = target.split('/')
            with self.subTest(target=target), TemporaryDirectory(dir=ROOT / ".vista") as temporary:
                root = Path(temporary)
                binary = root / "image"
                binary.write_bytes(b"Vista" + (ROOT / "licenses/NOTICE").read_bytes())
                with patch("package_release.metadata", return_value=binary_info(system, arch)):
                    archive = package(binary, "v1.2.3", root / "dist")
                self.assertTrue(archive.name.startswith(f"vista_v1.2.3_{system}_"))
                dest = root / "unpacked"
                program = unpack(archive, binary, dest, system, "v1.2.3")
                self.assertEqual(program, dest / executable_location(system))
                self.assertEqual(program.read_bytes(), binary.read_bytes())
                self.assertFalse(list(dest.rglob("vista-server*")))
                self.assertFalse(list(dest.rglob("vista-desktop*")))
                if system == "darwin":
                    self.assertEqual(list(program.parent.iterdir()), [program])
                    settings = plistlib.loads((program.parents[1] / "Info.plist").read_bytes())
                    self.assertEqual(settings["CFBundleExecutable"], "vista")
                    self.assertEqual(settings["CFBundleShortVersionString"], "1.2.3")
                self.assertEqual(len((root / "dist/SHA256SUMS").read_text().splitlines()), 1)

    def test_windows_arm64_is_not_packaged_or_listed_in_checksums(self):
        with TemporaryDirectory(dir=ROOT / ".vista") as temporary:
            root = Path(temporary)
            binary = root / "vista.exe"
            with patch("package_release.metadata", return_value=binary_info("windows", "arm64")):
                with self.assertRaisesRegex(ValueError, "unsupported distribution target"):
                    package(binary, "dev", root / "dist")
            binary.write_bytes(b"Vista" + (ROOT / "licenses/NOTICE").read_bytes())
            (root / "dist").mkdir()
            stale = root / "dist/vista_v0.0.1_windows_arm64.zip"
            stale.write_bytes(b"old archive")
            with patch("package_release.metadata", return_value=binary_info("windows")):
                package(binary, "dev", root / "dist")
            self.assertNotIn(stale.name, (root / "dist/SHA256SUMS").read_text())
            self.assertEqual(stale.read_bytes(), b"old archive")

    def test_prepared_intake_validates_the_pinned_manifest_and_exact_flat_files(self):
        version, source = 'v1.2.3', 'a' * 40
        with TemporaryDirectory() as tmp, patch.object(prepared, 'frontend', return_value='b' * 64):
            root = Path(tmp); bundle = root / 'input.zip'
            targets = prepared.names(version)
            self.assertEqual(set(targets), {'linux/amd64', 'linux/arm64', 'windows/amd64', 'android/amd64', 'android/arm64'})
            names = set(targets.values())
            for name in names:
                (root / name).write_bytes(name.encode())
            digest = prepared.pack(root, bundle, version, source)
            accepted = root / 'verified'
            prepared.receive(bundle, accepted, digest, version, source)
            android = root / 'android'
            prepared.stage_android(accepted, android, digest, version, source)
            self.assertEqual({p.name for p in android.iterdir()}, {n for n in names if n.endswith('.apk')} | {prepared.MANIFEST})
            name = 'vista_v1.2.3_linux_amd64.tar.gz'
            self.assertEqual((accepted / name).read_bytes(), name.encode())
            with self.assertRaisesRegex(ValueError, 'must be new'):
                prepared.receive(bundle, accepted, digest, version, source)
            with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                prepared.receive(bundle, root / 'bad', '0' * 64, version, source)
            with self.assertRaisesRegex(ValueError, 'specified source'):
                prepared.receive(bundle, root / 'bad', digest, version, 'f' * 40)
            with patch.object(prepared, 'frontend', return_value='c' * 64), self.assertRaisesRegex(ValueError, 'frontend differs'):
                prepared.receive(bundle, root / 'bad', digest, version, source)
            (accepted / name).write_bytes(b'substituted')
            with self.assertRaisesRegex(ValueError, 'file digest mismatch'):
                prepared.checked_input(accepted, name, digest, version, source)
            for extra in (False, True):
                broken = root / f'{extra}.zip'
                with zipfile.ZipFile(bundle) as src, zipfile.ZipFile(broken, 'x') as dst:
                    for entry in src.infolist():
                        dst.writestr(entry, b'substituted' if entry.filename == name else src.read(entry))
                    if extra:
                        dst.writestr(f'vista_{version}_windows_arm64.zip', b'')
                with self.assertRaisesRegex(ValueError, 'transfer members' if extra else 'file digest mismatch'):
                    prepared.receive(broken, root / 'bad', digest, version, source)
                self.assertFalse((root / 'bad').exists())

    def test_preserves_prepared_macos_signature_files(self):
        with TemporaryDirectory(dir=ROOT / ".vista") as temporary:
            root = Path(temporary)
            app = root / "Vista.app"
            program = app / "Contents/MacOS/vista"
            program.parent.mkdir(parents=True)
            program.write_bytes(b"Vista" + (ROOT / "licenses/NOTICE").read_bytes())
            signature = app / "Contents/_CodeSignature/CodeResources"
            signature.parent.mkdir()
            signature.write_bytes(b"fixture signature metadata")
            (app / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": "vista"}))
            with patch("package_release.metadata", return_value=binary_info("darwin", "arm64")):
                archive = package(program, "v1.2.3", root / "dist", app)
                unpack(archive, program, root / "extracted", "darwin", "v1.2.3", app)
                self.assertEqual((root / "extracted" / signature.relative_to(root)).read_bytes(), signature.read_bytes())
                program.with_name("unexpected-helper").write_bytes(b"unexpected")
                with self.assertRaisesRegex(ValueError, "another executable"):
                    package(program, "v1.2.3", root / "dist", app)

    def test_macos_optional_notary_uses_neither_credential_or_both(self):
        pair = dict(VISTA_MACOS_SIGNING_IDENTITY="Developer ID Application: Example",
                    VISTA_MACOS_NOTARY_PROFILE="release")
        self.assertIsNone(macos_credentials("dev", pair))
        self.assertIsNone(macos_credentials("v1.2.3", {}))
        self.assertEqual(macos_credentials("v1.2.3", pair), tuple(pair.values()))
        for key in pair:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "or neither"):
                macos_credentials("v1.2.3", {key: pair[key]})

    def test_unnotarized_macos_requires_valid_ad_hoc_signature_and_os_assessment(self):
        bundle = Path("Vista.app")
        for assessment, accepted in [("Notary Ticket Missing", True), ("unknown assessment failure", False)]:
            with self.subTest(assessment=assessment), \
                    patch("ci_native.subprocess.check_output", return_value="Signature=adhoc\n"), \
                    patch("ci_native.subprocess.run", side_effect=[None, subprocess.CompletedProcess([], 1, assessment)]) as run:
                if accepted:
                    self.assertEqual(verify_macos_bundle(bundle, False, {}), "ad-hoc-unnotarized")
                else:
                    with self.assertRaisesRegex(ValueError, "missing distribution trust"):
                        verify_macos_bundle(bundle, False, {})
                self.assertEqual(run.call_args_list[0].args[0][:4], ["codesign", "--verify", "--strict", "--deep"])
                self.assertTrue(run.call_args_list[0].kwargs["check"])

    def test_rejects_cgo_or_non_unified_executable(self):
        with TemporaryDirectory(dir=ROOT / ".vista") as temporary:
            root = Path(temporary)
            for info, diagnostic in [(binary_info("linux", cgo="1"), "without CGO"),
                                     (binary_info("linux", main="vista/cmd/vista-server"), "unified Vista")]:
                with self.subTest(diagnostic=diagnostic), patch("package_release.metadata", return_value=info):
                    with self.assertRaisesRegex(ValueError, diagnostic):
                        package(root / "vista", "dev", root / "dist")
