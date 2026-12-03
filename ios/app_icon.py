"""Add Vista's native Home Screen icons before signing the app bundle."""

import plistlib
import shutil
import sys
from pathlib import Path


def add_app_icon(app: Path) -> None:
    if (app / "_CodeSignature").exists() or (app / "embedded.mobileprovision").exists():
        raise ValueError("App icons must be added before signing the bundle")

    # Opaque renders of web/src/brand/mark-light.svg on the mobile launcher background.
    assets = Path(__file__).with_name("icons")
    variants = {
        "CFBundleIcons": {"AppIcon60x60": ("@2x", "@3x")},
        "CFBundleIcons~ipad": {"AppIcon76x76": ("@2x~ipad",), "AppIcon83.5x83.5": ("@2x~ipad",)},
    }
    info = app / "Info.plist"
    with info.open("rb") as source:
        plist = plistlib.load(source)
    for key, icons in variants.items():
        for name, suffixes in icons.items():
            for suffix in suffixes:
                filename = f"{name}{suffix}.png"
                shutil.copyfile(assets / filename, app / filename)
        plist[key] = {"CFBundlePrimaryIcon": {"CFBundleIconFiles": list(icons)}}
    with info.open("wb") as output:
        plistlib.dump(plist, output)


if __name__ == "__main__":
    add_app_icon(Path(sys.argv[1]))
