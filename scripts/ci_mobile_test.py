import plistlib
import shutil
import struct
import unittest
from subprocess import CompletedProcess
from unittest.mock import patch
from zipfile import ZipFile

import ci_mobile
from pathlib import Path
from tempfile import TemporaryDirectory

from mobile_package import APP_ID, ROOT, ipa_name, mobile_version, package_ipa, verify_ipa


class MobilePackageTests(unittest.TestCase):
    def test_release_versions_are_monotonic_and_not_dev(self):
        versions = ['dev', 'v0.0.1', 'v0.0.2', 'v0.0.99', 'v0.1.0', 'v0.99.99', 'v1.0.0']
        codes = [mobile_version(v)[1] for v in versions]
        builds = [tuple(map(int, mobile_version(v)[2].split('.'))) for v in versions]
        self.assertEqual(codes, sorted(set(codes)))
        self.assertEqual(builds, sorted(set(builds)))
        self.assertEqual(ipa_name('v0.0.2'), 'vista_v0.0.2_ios_arm64.ipa')
        for bad in ('0.0.2', 'v0.00.2', 'v0.0.2/other', 'v9999.0.0', 'v0.0.100'):
            with self.assertRaises(ValueError):
                mobile_version(bad)

    def test_unsigned_android_input_requires_the_specific_verifier_result(self):
        for rc, diagnostic in [(0, ''), (1, 'ERROR: corrupted APK'), (2, 'tool unavailable')]:
            with patch('ci_mobile.subprocess.run', return_value=CompletedProcess([], rc, '', diagnostic)), self.assertRaises(ValueError):
                ci_mobile.require_unsigned(Path('example.apk'))
        with patch('ci_mobile.subprocess.run', return_value=CompletedProcess([], 1, '', 'DOES NOT VERIFY\nERROR: Missing META-INF/MANIFEST.MF\n')):
            ci_mobile.require_unsigned(Path('example.apk'))

    def test_only_exact_unsigned_device_bundle_is_accepted(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = root / 'Vista.app'
            app.mkdir()
            version = 'v0.0.2'
            ipa = root / ipa_name(version)
            settings = {'CFBundleIdentifier': APP_ID, 'CFBundleExecutable': 'Vista', 'CFBundlePackageType': 'APPL',
                        'CFBundleShortVersionString': '0.0.2', 'CFBundleVersion': '1.0.2', 'MinimumOSVersion': '17.4',
                        'UIDeviceFamily': [1, 2], 'CFBundleSupportedPlatforms': ['iPhoneOS']}
            (app / 'Info.plist').write_bytes(plistlib.dumps(settings))
            for original in [ROOT / 'LICENSE', *(ROOT / 'ios/icons').glob('*.png')]:
                shutil.copyfile(original, app / original.name)
            shutil.copyfile(ROOT / 'licenses/NOTICE', app / 'THIRD_PARTY_NOTICES')
            def macho(platform, signed=False):
                cmds = struct.pack('<6I', 0x32, 24, platform, 0x110400, 0x1a0200, 0)
                if signed:
                    cmds += struct.pack('<4I', 0x1d, 16, 0, 0)
                file = app / 'Vista'
                file.write_bytes(struct.pack('<8I', 0xfeedfacf, 0x0100000c, 0, 2, 1 + signed, len(cmds), 0, 0) + cmds)
                file.chmod(0o755)
            macho(2)
            package_ipa(app, ipa, version)
            verify_ipa(ipa, version)
            for platform, signed in ((7, False), (2, True)):
                ipa.unlink()
                macho(platform, signed)
                with self.assertRaises(ValueError):
                    package_ipa(app, ipa, version)
            ipa.unlink()
            macho(2)
            (app / 'smoke.js').touch()
            with self.assertRaisesRegex(ValueError, 'contents'):
                package_ipa(app, ipa, version)

    def test_android_payload_binds_every_member_and_exactly_one_abi(self):
        with TemporaryDirectory() as tmp:
            def fixture(name, dex=b'dex', extra=False, machine=183):
                path=Path(tmp)/name
                with ZipFile(path, 'x') as z:
                    for member, body in [('AndroidManifest.xml', b'manifest'), ('resources.arsc', b'resources'), ('classes.dex', dex),
                        ('assets/LICENSE',(ROOT/'LICENSE').read_bytes()), ('assets/THIRD_PARTY_NOTICES',(ROOT/'licenses/NOTICE').read_bytes()),
                        ('lib/arm64-v8a/libvista.so', b'\x7fELF\x02\x01'+b'\0'*10+struct.pack('<HH',3,machine))]:
                        z.writestr(member,body)
                    if extra: z.writestr('lib/x86_64/libvista.so', b'another architecture')
                return path
            base = ci_mobile.apk_payload(fixture('one.apk'), 'arm64')
            self.assertNotEqual(base, ci_mobile.apk_payload(fixture('changed.apk', b'other'), 'arm64'))
            for name, opts in [('both.apk',{'extra':True}),('wrong.apk',{'machine':62})]:
                with self.assertRaises(ValueError):
                    ci_mobile.apk_payload(fixture(name,**opts),'arm64')

    def test_package_only_mobile_acceptance_only_records_candidate_identity(self):
        proof = {'source': 'a' * 40, 'version': 'v0.0.1', 'run': '123'}
        self.assertEqual(ci_mobile.device_acceptance(proof, {}, 'a' * 40, 'v0.0.1', '123'), proof)
        for field, bad in [('source', 'b' * 40), ('version', 'v0.0.2'), ('run', '456')]:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'identify the candidate'):
                ci_mobile.device_acceptance({**proof, field: bad}, {}, 'a' * 40, 'v0.0.1', '123')
        with self.assertRaisesRegex(ValueError, 'unexpected fields'):
            ci_mobile.device_acceptance(dict(proof, targets={}), {}, 'a' * 40, 'v0.0.1', '123')
        proof = dict(proof, version='v0.0.2')
        self.assertEqual(ci_mobile.device_acceptance(proof, {}, 'a' * 40, 'v0.0.2', '123'), proof)


    def test_device_evidence_is_bound_to_original_files_and_environment(self):
        files = {target:{'archive_sha256':str(i)*64} for i,target in enumerate(ci_mobile.DEVICE_CHECKS)}
        proof = {'source':'a'*40,'version':'v0.0.3','run':'123',
                 'targets':{t:{'sha256':files[t]['archive_sha256'],'environment':'emulator' if t=='android/amd64' else 'physical',
                           'passed':list(v)} for t,v in ci_mobile.DEVICE_CHECKS.items()}}
        self.assertEqual(ci_mobile.device_acceptance(proof,files,'a'*40,'v0.0.3','123'), proof)
        for key, bad in [('environment','simulator'),('sha256','b'*64),('passed',['self-sign-install'])]:
            row=proof['targets']['ios/arm64']; previous=row[key]; row[key]=bad
            with self.assertRaises(ValueError):ci_mobile.device_acceptance(proof,files,'a'*40,'v0.0.3','123')
            row[key]=previous


if __name__ == '__main__':
    unittest.main()
