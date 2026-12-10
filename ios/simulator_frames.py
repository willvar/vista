"""Supply a requested CoreSimulator frame to the UI test when XCTest has no usable pixels."""
import os
from pathlib import Path
import plistlib
import re
import signal
import struct
import subprocess
import sys
import tempfile
import threading


def serve(device, derived):
    # smoke.sh creates this simulator and deletes it on exit. Never use the
    # current/default device or accept a path, command or device from the test.
    if not re.fullmatch(r'[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}', device):
        raise ValueError('expected the disposable simulator identifier')
    os.umask(0o077)
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    plist = derived / 'Build/Products/Debug-iphonesimulator/VistaScrollTests-Runner.app/Info.plist'
    container = None
    last = 0
    while not stop.wait(0.25 if container else 1):
        if container is not None and not container.is_dir():
            container, last = None, 0  # Xcode reinstalled the test runner for this case.
        if container is None:
            if not plist.is_file():
                continue
            try:
                with plist.open('rb') as file:
                    bundle = plistlib.load(file)['CFBundleIdentifier']
            except (OSError, plistlib.InvalidFileException, KeyError):
                continue  # The product plist is still being generated.
            if not re.fullmatch(r'[A-Za-z0-9.-]+', bundle):
                raise ValueError('invalid UI test runner identifier')
            try:
                result = subprocess.run(['xcrun', 'simctl', 'get_app_container', device, bundle, 'data'],
                                        capture_output=True, text=True, timeout=10)
            except subprocess.TimeoutExpired:
                continue
            if result.returncode:
                continue  # Xcode has not installed its runner yet.
            root = Path(result.stdout.strip())
            if not root.is_absolute() or not root.is_dir():
                raise ValueError('no UI test runner container')
            container = root.resolve()
        folder = container / 'Library/Caches/VistaFilesUITestFrames'
        request = folder / 'request'
        try:
            if request.resolve() != request or not request.is_file() or request.stat().st_size > 4:
                continue
            text = request.read_text(encoding='ascii').strip()
            if not re.fullmatch('[1-9][0-9]?', text) or int(text) <= last:
                continue
            last = int(text)
            # No frame is captured until the test explicitly requests it. Only
            # complete PNGs are exposed; nothing is logged, uploaded, or retained.
            with tempfile.TemporaryDirectory(dir=folder, prefix='.capture-') as scratch:
                frame = Path(scratch) / 'frame.png'
                try:
                    capture = subprocess.run(['xcrun', 'simctl', 'io', device, 'screenshot', '--type=png', str(frame)],
                                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8)
                    ok = capture.returncode == 0
                except subprocess.TimeoutExpired:
                    ok = False
                if ok and frame.is_file() and 24 < frame.stat().st_size <= 24 * 1024**2:
                    with frame.open('rb') as file:
                        header = file.read(24)
                    if header[:8] == b'\x89PNG\r\n\x1a\n' and header[12:16] == b'IHDR' and min(struct.unpack('>II', header[16:24])) > 2:
                        frame.replace(folder / f'{text}.png')
                        continue
                (folder / f'{text}.unavailable').touch()
        except FileNotFoundError:
            continue  # Test teardown may remove the request directory during capture.


if __name__ == '__main__':
    serve(sys.argv[1], Path(sys.argv[2]))
