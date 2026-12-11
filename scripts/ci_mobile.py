"""Collect clean mobile CI inputs and verify their contents across Android signing."""
import argparse
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from zipfile import ZipFile

from mobile_package import APP_ID, ROOT, android_version, ipa_name, sha256, verify_ipa

ABIS = {'arm64': ('arm64-v8a', 183), 'amd64': ('x86_64', 62)}
# Public certificate fingerprints, not signing credentials. The two hybrid
# signers descend independently from the same classical baseline.
CERTS = {
    'baseline': '87c242b98319870faebc910ea9d3515c39f6ddff9e28df265c69c397f8ebc7a7',
    'hybridClassical': 'f0bc35aa252416e0759982330bb9aec69e596a5a489b3314df7f77cc5d6763ef',
    'hybridPqc': 'ac94dd20ac2682cb127daa3edce0bf4e1091ada7a3e4dea2f3d428237b9e275c',
}


def tools():
    return Path(os.environ.get('ANDROID_HOME') or os.environ.get('ANDROID_SDK_ROOT') or Path.home() / 'Android/Sdk') / 'build-tools/37.0.0'


def names(version):
    return {'ios/arm64': ipa_name(version), **{f'android/{arch}': f'vista_{version}_android_{arch}.apk' for arch in ABIS}}


def apk_payload(path, arch):
    abi, machine = ABIS[arch]
    lib = f'lib/{abi}/libvista.so'
    with ZipFile(path) as z:
        files = z.namelist()
        if (len(files) != len(set(files)) or len(files) > 2000 or not {'classes.dex', 'AndroidManifest.xml', 'resources.arsc', lib} <= set(files)
                or any(not n or n.startswith('/') or '\\' in n or '..' in n.split('/') or n.startswith('META-INF/') for n in files)
                or [n for n in files if n.startswith('lib/')] != [lib]):
            raise ValueError('wrong ABI, duplicate or unexpected APK contents')
        with z.open(lib) as f:
            header = f.read(20)
        if (len(header) != 20 or header[:6] != b'\x7fELF\x02\x01' or struct.unpack_from('<HH', header, 16) != (3, machine)):
            raise ValueError('expected one native 64-bit Android PIE')
        for name, src in [('LICENSE', ROOT / 'LICENSE'), ('THIRD_PARTY_NOTICES', ROOT / 'licenses/NOTICE')]:
            if z.read('assets/' + name) != src.read_bytes():
                raise ValueError('incorrect Android notices')
        # The APK signing block is not a ZIP member. Compare every installed
        # member and its compression method, independently of the signature.
        entries = []
        for entry in sorted(z.infolist(), key=lambda x: x.filename):
            with z.open(entry) as f:
                digest = hashlib.file_digest(f, 'sha256').hexdigest()
            entries.append((entry.filename, entry.compress_type, entry.file_size, digest))
        return hashlib.sha256(json.dumps(entries, separators=(',', ':')).encode()).hexdigest()


def android_metadata(path, arch, version):
    short, code = android_version(version)
    output = subprocess.check_output([tools() / 'aapt2', 'dump', 'badging', path], text=True)
    if (not re.search(r"^package: name='" + re.escape(APP_ID) + rf"' versionCode='{code}' versionName='" + re.escape(short) + "'", output, re.M)
            or "minSdkVersion:'30'" not in output.splitlines() or "targetSdkVersion:'36'" not in output.splitlines()
            or "native-code: '" + ABIS[arch][0] + "'" not in output.splitlines()):
        raise ValueError('incorrect APK identity, version, minimum SDK or ABI')
    subprocess.run([tools() / 'zipalign', '-c', '-P', '16', '4', path], check=True)


def require_unsigned(path):
    # Build Tools is pinned. An arbitrary verifier failure is not proof of an unsigned input.
    check = subprocess.run([tools() / 'apksigner', 'verify', path], capture_output=True, text=True, timeout=60)
    lines = (check.stdout + '\n' + check.stderr).splitlines()
    if (check.returncode != 1 or 'DOES NOT VERIFY' not in lines or
            [line for line in lines if line.startswith('ERROR:')] != ['ERROR: Missing META-INF/MANIFEST.MF']):
        raise ValueError('Android signing input is already signed, malformed or could not be verified')


def verify_signers(path):
    def verify(low, high):
        return subprocess.check_output([tools() / 'apksigner', 'verify', '--verbose', '--print-certs',
                                        '--min-sdk-version', str(low), '--max-sdk-version', str(high), path], text=True)
    report = verify(24, 37)
    for scheme in ('2', '3', '3.2'):
        if not re.search(r'^Verified using v' + re.escape(scheme) + r' scheme [^\n]*: true$', report, re.M):
            raise ValueError('missing verified APK signature scheme ' + scheme)
    for prefix, role in [('V3.2 Hybrid Classical Signer', 'hybridClassical'), ('V3.2 Hybrid PQC Signer', 'hybridPqc')]:
        if not re.search(r'^' + re.escape(prefix) + r'[^\n]*certificate SHA-256 digest: ' + CERTS[role] + '$', report, re.M | re.I):
            raise ValueError('incorrect ' + role + ' APK identity')
    classic = verify(30, 30)
    digests = set(re.findall(r'certificate SHA-256 digest:\s*([0-9a-f]{64})', classic, re.I))
    if CERTS['baseline'] not in digests:
        raise ValueError('incorrect baseline APK identity')
    if 'Verified using v3.2 scheme (APK Signature Scheme v3.2): true' not in verify(37, 37):
        raise ValueError('Android 17 hybrid signature not verified')


def record(platform, version, source, directory, run_id, *, signed=False):
    if (subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip() != source
            or subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=all'], cwd=ROOT).strip()):
        raise ValueError('mobile evidence requires a clean checkout at the exact SHA')
    entries = []
    for target, name in names(version).items():
        os_name, arch = target.split('/')
        if os_name != platform:
            continue
        path = directory / name
        entry = {'target': target, 'archive': name, 'archive_size': path.stat().st_size, 'archive_sha256': sha256(path)}
        if platform == 'ios':
            verify_ipa(path, version)
        else:
            android_metadata(path, arch, version)
            if signed:
                verify_signers(path)
                entry['signed'] = True
            else:
                require_unsigned(path)
            entry['payload_sha256'] = apk_payload(path, arch)
            with ZipFile(path) as z, tempfile.TemporaryDirectory(dir=directory) as d:
                lib = Path(d) / 'vista'
                with lib.open('xb') as out, z.open(f'lib/{ABIS[arch][0]}/libvista.so') as f:
                    shutil.copyfileobj(f, out)
                meta = subprocess.check_output(['go','version','-m',lib], text=True)
                for field in (f'vcs.revision={source}','vcs.modified=false',f'GOARCH={arch}','GOOS=android','CGO_ENABLED=1'):
                    if f'\tbuild\t{field}\n' not in meta:
                        raise ValueError('incorrect Android binary metadata: ' + field)
        entries.append(entry)
    data = {'source': source, 'version': version, 'run': str(run_id), 'platform': platform, 'files': entries}
    (directory / 'report.json').write_text(json.dumps(data, sort_keys=True, indent=2) + '\n')


def stage_inputs(directory, output, version, source, run_id, platforms=('ios', 'android')):
    result = {}
    for platform in platforms:
        folder = directory / f'mobile-{platform}-{source}'
        report = json.loads((folder / 'report.json').read_text())
        if (report.get('source'), report.get('version'), report.get('run'), report.get('platform')) != (source, version, str(run_id), platform):
            raise ValueError('mobile CI source, version or run does not match')
        expected = {t:n for t,n in names(version).items() if t.startswith(platform+'/')}
        entries = report['files']
        if len(entries) != len(expected) or {e['target']:e['archive'] for e in entries} != expected:
            raise ValueError('incomplete mobile input targets')
        for e in entries:
            file = folder / e['archive']
            dest = input_path(output, e['target'], e['archive'], signed=e.get('signed') is True)
            if file.stat().st_size != e['archive_size'] or sha256(file) != e['archive_sha256']:
                raise ValueError('mobile runner output differs from its report')
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.exists():
                raise ValueError('mobile input already exists')
            shutil.copyfile(file, dest)
            result[e['target']] = e
    verify_inputs(result, output, version, platforms)
    return result


def final_inputs(entries):
    return [e for t, e in entries.items() if t.startswith('ios/') or e.get('signed') is True]


def input_path(bundle, target, name, *, signed=False):
    return (bundle / 'android-inputs' if target.startswith('android/') and not signed else bundle) / name


def verify_inputs(entries, bundle, version, platforms=('ios', 'android')):
    expected = {t: n for t, n in names(version).items() if t.split('/')[0] in platforms}
    if type(entries) is not dict or entries.keys() != expected.keys():
        raise ValueError('incomplete mobile candidate inputs')
    for target, name in expected.items():
        e = entries[target]; path = input_path(bundle, target, name, signed=e.get('signed') is True)
        if (e.get('target') != target or e.get('archive') != name or not path.is_file() or path.is_symlink()
                or path.stat().st_size != e.get('archive_size') or sha256(path) != e.get('archive_sha256')):
            raise ValueError('mobile candidate bytes or identity changed')
        if target.startswith('ios/'):
            verify_ipa(path, version)
        else:
            arch = target.split('/')[1]
            if apk_payload(path, arch) != e.get('payload_sha256'):
                raise ValueError('Android payload differs from the certified input')
            if e.get('signed') is True:
                android_metadata(path, arch, version)
                verify_signers(path)


PACKAGE_ONLY_VERSIONS = frozenset(('v0.0.1', 'v0.0.2'))

# These assertions are about the final installable files, not the simulator build.
DEVICE_CHECKS = {
    'ios/arm64': ('self-sign-install', 'cold-start', 'background-resume', 'save-original-bytes'),
    'android/arm64': ('install', 'upgrade-preserves-data', 'share-to-draft', 'save-original-bytes'),
    'android/amd64': ('api30-install-update', 'api37-install-update'),
}


def public_files(inputs, bundle, version):
    result = {}
    for target, name in names(version).items():
        p = bundle / name
        if p.is_symlink() or not p.is_file():
            raise ValueError('final mobile file missing: ' + name)
        if target.startswith('android/'):
            arch = target.split('/')[1]
            if inputs[target].get('signed') is True and sha256(p) != inputs[target]['archive_sha256']:
                raise ValueError('published APK differs from the already signed and verified input')
            if apk_payload(p, arch) != inputs[target]['payload_sha256']:
                raise ValueError('signed Android package is not the CI payload')
            android_metadata(p, arch, version)
            verify_signers(p)
        elif sha256(p) != inputs[target]['archive_sha256']:
            raise ValueError('release IPA differs from the verified device input')
        result[target] = {'archive': name, 'archive_sha256': sha256(p), 'archive_size': p.stat().st_size}
    return result


def device_acceptance(proof, files, source, version, run_id):
    if (proof.get('source'), proof.get('version'), proof.get('run')) != (source, version, run_id):
        raise ValueError('mobile acceptance must identify the candidate')
    if version in PACKAGE_ONLY_VERSIONS:
        # Package identity and signatures are verified by public_files. This
        # release does not use device or emulator receipts as a publish gate.
        if set(proof) != {'source', 'version', 'run'}:
            raise ValueError('unexpected fields in package-only mobile acceptance')
        return {'source': source, 'version': version, 'run': run_id}
    expected = {target: {'sha256': files[target]['archive_sha256'],
                         'environment': 'emulator' if target == 'android/amd64' else 'physical',
                         'passed': list(checks)} for target, checks in DEVICE_CHECKS.items()}
    if proof.get('targets') != expected:
        raise ValueError('device evidence is missing, incomplete, or from different bytes')
    return {'source': source, 'version': version, 'run': run_id, 'targets': expected}


def sign_android(identity, inputs, bundle, version):
    if os.environ.get('CI') or os.environ.get('GITHUB_ACTIONS'):
        raise ValueError('production credentials must not be used in CI')
    identity = identity.resolve(strict=True)
    if identity.is_relative_to(ROOT) or identity.stat().st_uid != os.getuid() or identity.stat().st_mode & 0o077:
        raise ValueError('use a private signing identity directory outside the checkout')
    config = json.loads((identity / 'identity.json').read_text())
    if (config.get('packageName') != APP_ID or
            {r: item['certificateSha256'] for r, item in config['publicSigners'].items()} != CERTS):
        raise ValueError('unexpected Android signing identity')
    def private_file(name):
        path = identity / name
        if path.parent != identity or path.resolve(strict=True) != path or not path.is_file() or path.stat().st_mode & 0o077:
            raise ValueError('unsafe signing material path')
        return path
    key = private_file(config['keystore'])
    if sha256(key) != config['keystoreSha256']:
        raise ValueError('unexpected keystore')
    def signer(role):
        return ['--ks', str(key), '--ks-key-alias', config['publicSigners'][role]['alias'], '--ks-pass', 'stdin']
    options = signer('baseline')
    for kind, role in [('classical', 'hybridClassical'), ('pqc', 'hybridPqc')]:
        entry = config['lineages'][kind]; path = private_file(entry['file'])
        if sha256(path) != entry['sha256']:
            raise ValueError('unexpected signing lineage')
        options += ['--next-signer', *signer(role), '--hybrid-signer-role', kind, '--signer-lineage', str(path)]
    password = getpass.getpass('Keystore passphrase: ').encode() if sys.stdin.isatty() else sys.stdin.buffer.readline().rstrip(b'\r\n')
    if not password or b'\n' in password or b'\r' in password:
        raise ValueError('provide the keystore passphrase on private stdin')
    for arch in ABIS:
        target = 'android/' + arch; name = names(version)[target]; dest = bundle / name
        if dest.exists() or dest.is_symlink():
            raise ValueError('refusing to overwrite a signed candidate')
    with tempfile.TemporaryDirectory(dir=bundle) as tmp:
        prepared = []
        for arch in ABIS:
            target = 'android/' + arch; name = names(version)[target]; original = input_path(bundle, target, name)
            android_metadata(original, arch, version)
            signed = Path(tmp) / name
            subprocess.run([tools()/'apksigner', 'sign', '--min-sdk-version', '30', '--hybrid-min-sdk-version', '37',
                            '--v1-signing-enabled','false','--v2-signing-enabled','true','--v3-signing-enabled','true',
                            '--v4-signing-enabled','false','--out', signed, *options, original],
                           input=(password + b'\n') * 6, check=True, stdout=subprocess.DEVNULL)
            verify_signers(signed)
            android_metadata(signed, arch, version)
            if apk_payload(signed, arch) != inputs[target]['payload_sha256']:
                raise ValueError('APK installed contents changed during signing')
            prepared.append(signed)
        for signed in prepared:
            os.link(signed, bundle / signed.name)  # fail closed if another signer already finished


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('platform', choices=['android','ios'])
    parser.add_argument('version'); parser.add_argument('source'); parser.add_argument('directory', type=Path)
    parser.add_argument('--signed', action='store_true', help='verify APKs signed on the local builder')
    args = parser.parse_args()
    record(args.platform, args.version, args.source, args.directory, os.environ['GITHUB_RUN_ID'], signed=args.signed)
