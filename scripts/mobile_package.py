"""Mobile package identity and inspection shared by the build and release checks."""
import hashlib
from pathlib import Path
import plistlib
import re
import stat
import struct
import sys
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
APP_ID = 'cn.willvar.vista'
PREVIEW_TAG = 'preview-1'
PREVIEW_TITLE = 'Preview 1'


def mobile_version(version):
    """Return marketing version, sortable Android code, and Apple build version."""
    if version == 'dev':
        return '0.0.0', 1, '1.0.0'
    if version == PREVIEW_TAG:
        # Apple requires numeric fields. Keep the APK code below stable releases.
        return '0.0.1', 1, '1.0.0'
    if not re.fullmatch(r'v(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]?)', version):
        raise ValueError('mobile version must fit Apple build version components')
    major, minor, patch = map(int, version[1:].split('.'))
    if major >= 9999:
        raise ValueError('mobile major version out of range')
    # CFBundleVersion starts at one; its last two components allow two digits each.
    return version[1:], (major + 1) * 10000 + minor * 100 + patch, f'{major + 1}.{minor}.{patch}'


def android_version(version):
    short, code, _ = mobile_version(version)
    return (PREVIEW_TITLE if version == PREVIEW_TAG else short), code


def ipa_name(version):
    mobile_version(version)
    return f'vista_{version}_ios_arm64.ipa'


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verify_ipa(path, version):
    short, _, build = mobile_version(version)
    prefix = 'Payload/Vista.app/'
    icons = sorted((ROOT / 'ios/icons').glob('*.png'))
    expected = {prefix + name for name in ('Vista', 'Info.plist', 'LICENSE', 'THIRD_PARTY_NOTICES', *(p.name for p in icons))}
    if path.name != ipa_name(version):
        raise ValueError('incorrect IPA filename')
    with ZipFile(path) as archive:
        members = archive.infolist()
        if (len(members) != len(expected) or set(archive.namelist()) != expected
                or any(not stat.S_ISREG(m.external_attr >> 16) for m in members)):
            raise ValueError('unexpected IPA contents')
        info = plistlib.loads(archive.read(prefix + 'Info.plist'))
        required = {'CFBundleIdentifier': APP_ID, 'CFBundleExecutable': 'Vista', 'CFBundlePackageType': 'APPL',
                    'CFBundleShortVersionString': short, 'CFBundleVersion': build,
                    'CFBundleSupportedPlatforms': ['iPhoneOS'], 'MinimumOSVersion': '17.4', 'UIDeviceFamily': [1, 2]}
        if any(info.get(key) != value for key, value in required.items()):
            raise ValueError('incorrect iOS device bundle metadata')
        for name, original in [('LICENSE', ROOT / 'LICENSE'), ('THIRD_PARTY_NOTICES', ROOT / 'licenses/NOTICE'),
                               *((p.name, p) for p in icons)]:
            if archive.read(prefix + name) != original.read_bytes():
                raise ValueError('incorrect iOS license or icon file: ' + name)
        program = archive.getinfo(prefix + 'Vista')
        if not program.external_attr >> 16 & 0o111:
            raise ValueError('IPA executable has no execute permission')
        with archive.open(program) as stream:
            header = stream.read(32)
            if len(header) != 32:
                raise ValueError('truncated Mach-O header')
            magic, cpu, _, kind, count, size, _, _ = struct.unpack('<8I', header)
            if (magic, cpu, kind) != (0xfeedfacf, 0x0100000c, 2) or not 0 < size <= min(program.file_size-32, 1024*1024):
                raise ValueError('expected a thin ARM64 Mach-O executable')
            commands = stream.read(size)
            pos = 0
            device = False
            for _ in range(count):
                if pos + 8 > len(commands):
                    raise ValueError('truncated Mach-O command')
                cmd, length = struct.unpack_from('<II', commands, pos)
                if length < 8 or pos + length > len(commands) or cmd == 0x1d:
                    raise ValueError('invalid or signed Mach-O executable')
                if cmd == 0x32 and length >= 24:  # LC_BUILD_VERSION; platform 2 = iOS device, not Simulator.
                    device = struct.unpack_from('<II', commands, pos + 8) == (2, 0x110400)
                pos += length
            if pos != len(commands) or not device:
                raise ValueError('wrong Mach-O target or minimum iOS version')
        if archive.testzip() is not None:
            raise ValueError('damaged IPA member')


def package_ipa(app, path, version):
    if app.name != 'Vista.app' or app.is_symlink():
        raise ValueError('expected a device Vista.app')
    with ZipFile(path, 'x', ZIP_DEFLATED) as archive:
        for entry in sorted(app.iterdir()):
            if not entry.is_file() or entry.is_symlink():
                raise ValueError('unexpected bundle member: ' + entry.name)
            archive.write(entry, 'Payload/Vista.app/' + entry.name)
    verify_ipa(path, version)


if __name__ == '__main__':
    if sys.argv[1:2] == ['ipa'] and len(sys.argv) == 5:
        package_ipa(Path(sys.argv[3]), Path(sys.argv[4]), sys.argv[2])
    elif sys.argv[1:2] == ['verify-ipa'] and len(sys.argv) == 4:
        verify_ipa(Path(sys.argv[3]), sys.argv[2])
    else:
        raise SystemExit('usage: mobile_package.py ipa VERSION Vista.app OUTPUT | verify-ipa VERSION FILE')
