"""Transfer a clean Linux builder's signed-before-testing desktop and Android inputs to CI."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile

import ci_mobile
from mobile_package import ROOT, mobile_version, sha256
from package_release import DESKTOP_TARGETS, archive_name, make_macos_bundle

MANIFEST = 'prepared-inputs.json'
DIRECTORY = ROOT / '.vista/ci/prepared'


def names(version):
    mobile_version(version)
    desktop = {target: archive_name(version, *target.split('/')) for target in DESKTOP_TARGETS}
    return desktop | {f'android/{arch}': f'vista_{version}_android_{arch}.apk' for arch in ('amd64', 'arm64')}


def encode(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()


def frontend():
    assets = ROOT / 'internal/server/assets'
    files = [p for p in assets.rglob('*') if p.is_file()] + [ROOT / '.vista/build/frontend-license-packages.json']
    if not (assets / 'index.html').is_file() or any(p.is_symlink() for p in files):
        raise ValueError('expected the generated frontend and its license inventory')
    return hashlib.sha256(encode({p.relative_to(ROOT).as_posix(): sha256(p) for p in files})).hexdigest()


def check_manifest(raw, digest, version, source):
    if not re.fullmatch('[a-f0-9]{64}', digest) or hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError('prepared manifest digest mismatch')
    data = json.loads(raw)
    if (encode(data) != raw or data.get('schema') != 1 or data.get('source') != source or data.get('version') != version
            or not re.fullmatch('[a-f0-9]{40}', source) or not re.fullmatch('[a-f0-9]{64}', data.get('frontend', ''))
            or set(data.get('files', {})) != set(names(version).values())
            or not all(isinstance(v, str) and re.fullmatch('[0-9a-f]{64}', v) for v in data['files'].values())):
        raise ValueError('prepared inputs do not match the specified source, version and supported targets')
    return data


def checked_input(directory, name, digest, version, source):
    data = check_manifest((directory / MANIFEST).read_bytes(), digest, version, source)
    file = directory / name
    if name not in data['files'] or file.is_symlink() or not file.is_file() or sha256(file) != data['files'][name]:
        raise ValueError('prepared file digest mismatch: ' + name)
    return file


def pack(directory, archive, version, source):
    files = {name: sha256(directory / name) for name in names(version).values()}
    raw = encode({'schema': 1, 'source': source, 'version': version, 'frontend': frontend(), 'files': files})
    digest = hashlib.sha256(raw).hexdigest()
    check_manifest(raw, digest, version, source)
    with zipfile.ZipFile(archive, 'x', compression=zipfile.ZIP_STORED) as z:
        z.writestr(MANIFEST, raw)
        for name in sorted(files):
            z.write(directory / name, name)
    return digest


def receive(archive, dest, digest, version, source):
    # Only fixed, flat release names are admitted. No external member paths, metadata or executable bits are applied.
    expected = set(names(version).values()) | {MANIFEST}
    with zipfile.ZipFile(archive) as z:
        entries = z.infolist()
        if (len(entries) != len(expected) or set(z.namelist()) != expected or z.getinfo(MANIFEST).file_size > 8192
                or any(i.compress_type != zipfile.ZIP_STORED or i.file_size > 512 * 1024**2
                       or stat.S_ISLNK(i.external_attr >> 16) for i in entries)):
            raise ValueError('unexpected prepared transfer members')
        raw = z.read(MANIFEST)
        data = check_manifest(raw, digest, version, source)
        if frontend() != data['frontend']:
            raise ValueError('prepared input frontend differs from the independently built frontend')
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists() or dest.is_symlink():
            raise ValueError('prepared intake directory must be new')
        with tempfile.TemporaryDirectory(dir=dest.parent) as temporary:
            stage = Path(temporary) / 'verified'
            stage.mkdir()
            for name, checksum in data['files'].items():
                file = stage / name
                with z.open(name) as src, file.open('xb') as out:
                    shutil.copyfileobj(src, out)
                if sha256(file) != checksum:
                    raise ValueError('prepared file digest mismatch: ' + name)
            (stage / MANIFEST).write_bytes(raw)
            stage.rename(dest)


def stage_android(directory, dest, digest, version, source):
    dest.mkdir(parents=True, exist_ok=False)
    for target, name in names(version).items():
        if target.startswith('android/'):
            shutil.copyfile(checked_input(directory, name, digest, version, source), dest / name)
    shutil.copyfile(directory / MANIFEST, dest / MANIFEST)


def assert_source(source):
    if (subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip() != source or
            subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=all'], cwd=ROOT).strip()):
        raise ValueError('a clean checkout of the exact source is required')


def build(archive, version, source, android_identity, macos_signer):
    assert_source(source)
    env = dict(os.environ, GOWORK='off', PYTHONDONTWRITEBYTECODE='1')
    host = subprocess.check_output(['go', 'env', 'GOHOSTOS', 'GOHOSTARCH'], cwd=ROOT, env=env, text=True).splitlines()
    if host != ['linux', 'amd64'] or archive.exists():
        raise ValueError('need a Linux amd64 builder and a new output archive')
    macos_signer = macos_signer.resolve(strict=True)
    if not macos_signer.is_file() or not os.access(macos_signer, os.X_OK):
        raise ValueError('an executable macOS ad hoc signer is required')
    subprocess.run(['make', 'web', 'check-licenses', 'UPDATE_UA=0'], cwd=ROOT, env=env, check=True)
    archive.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=archive.parent) as temporary:
        stage = Path(temporary)
        for target, name in names(version).items():
            system, arch = target.split('/')
            if system != 'android':
                binary = stage / ('vista.exe' if system == 'windows' else 'vista')
                subprocess.run([sys.executable, 'desktop/build.py', '--version', version, '--output', binary], cwd=ROOT,
                               env=dict(env, GOOS=system, GOARCH=arch), check=True)
                command = [sys.executable, 'scripts/package_release.py', '--binary', binary, '--version', version,
                           '--output-dir', stage]
                if system == 'darwin':
                    with tempfile.TemporaryDirectory(dir=stage) as signed:
                        app = make_macos_bundle(binary, version, Path(signed))
                        subprocess.run([str(macos_signer), 'sign', str(app)], cwd=ROOT, env=env, check=True, timeout=120)
                        command[3] = app / 'Contents/MacOS/vista'
                        subprocess.run(command + ['--bundle', app], cwd=ROOT, env=env, check=True)
                else:
                    subprocess.run(command, cwd=ROOT, env=env, check=True)
                binary.unlink()
        subprocess.run([sys.executable, 'android/build.py', '--version', version], cwd=ROOT, env=env, check=True)
        unsigned = stage / 'android-inputs'
        unsigned.mkdir()
        for target, name in names(version).items():
            if target.startswith('android/'):
                shutil.copyfile(ROOT / '.vista/android/unsigned' / name, unsigned / name)
        ci_mobile.record('android', version, source, unsigned, 'local')
        report = json.loads((unsigned / 'report.json').read_bytes())
        ci_mobile.sign_android(android_identity, {r['target']: r for r in report['files']}, stage, version)
        assert_source(source)
        return pack(stage, archive, version, source)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('build', 'receive', 'stage-android'))
    parser.add_argument('--source', required=True)
    parser.add_argument('--version', required=True)
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--digest', default='')
    parser.add_argument('--android-identity', type=Path)
    parser.add_argument('--macos-signer', type=Path, help='local rcodesign executable')
    args = parser.parse_args()
    if not re.fullmatch('[a-f0-9]{40}', args.source) or args.version == 'dev':
        parser.error('expected a full SHA and a release version')
    mobile_version(args.version)
    if args.mode != 'stage-android' and args.archive is None:
        parser.error('--archive is required')
    if args.mode == 'stage-android':
        assert_source(args.source)
        stage_android(DIRECTORY, ROOT / '.vista/android/signed', args.digest, args.version, args.source)
    elif args.mode == 'build':
        if args.android_identity is None or args.macos_signer is None:
            parser.error('build requires --android-identity and --macos-signer')
        print('Prepared manifest SHA-256:', build(args.archive.resolve(), args.version, args.source,
                                                  args.android_identity, args.macos_signer))
    else:
        assert_source(args.source)
        receive(args.archive, DIRECTORY, args.digest, args.version, args.source)
