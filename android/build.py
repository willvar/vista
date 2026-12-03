#!/usr/bin/env python3
"""Build a sideloadable Android preview with the existing embedded Vista WebUI."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED


ANDROID = Path(__file__).resolve().parent
ROOT = ANDROID.parent
API = "36"
MIN_API = "30"
ABIS = {
    "arm64-v8a": ("arm64", "aarch64-linux-android"),
    "x86_64": ("amd64", "x86_64-linux-android"),
}


def run(*args, env=None):
    subprocess.run(args, cwd=ROOT, env=env, check=True)


def build(version):
    sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or Path.home() / "Android/Sdk")
    tools = sdk / "build-tools/36.0.0"
    jar = sdk / f"platforms/android-{API}/android.jar"
    ndk = Path(os.environ.get("ANDROID_NDK_HOME") or sdk / "ndk/28.2.13676358")
    clang = ndk / "toolchains/llvm/prebuilt/linux-x86_64/bin"
    for required in [jar, *(tools / name for name in ("aapt2", "d8", "zipalign", "apksigner")),
                     *(clang / f"{triple}{MIN_API}-clang" for _, triple in ABIS.values())]:
        if not required.is_file():
            raise SystemExit(f"Android build dependency not found: {required}")

    work = ROOT / ".vista/android"
    work.mkdir(parents=True, mode=0o700, exist_ok=True)
    key = work / "preview.p12"
    if not key.exists():
        old_umask = os.umask(0o077)
        try:
            run("keytool", "-genkeypair", "-keystore", key, "-storetype", "PKCS12",
                "-storepass", "android", "-keypass", "android", "-alias", "vista-preview",
                "-keyalg", "RSA", "-keysize", "2048", "-validity", "3650", "-dname", "CN=Vista Android Preview")
        finally:
            os.umask(old_umask)
    with tempfile.TemporaryDirectory(prefix="build-", dir=work) as folder:
        stage = Path(folder)
        for name in ("classes", "dex", "assets"):
            (stage / name).mkdir()
        shutil.copyfile(ROOT / "LICENSE", stage / "assets/LICENSE")
        shutil.copyfile(ROOT / "licenses/NOTICE", stage / "assets/THIRD_PARTY_NOTICES")
        run(tools / "aapt2", "compile", "--dir", ANDROID / "res", "-o", stage / "res.zip")
        unsigned = stage / "vista-unsigned.apk"
        run(tools / "aapt2", "link", "-I", jar, "--manifest", ANDROID / "AndroidManifest.xml",
            "--min-sdk-version", MIN_API, "--target-sdk-version", API,
            "--version-code", "1", "--version-name", version,
            "--java", stage, "-A", stage / "assets", "-o", unsigned, stage / "res.zip")
        run("javac", "--release", "11", "-encoding", "UTF-8", "-cp", jar, "-d", stage / "classes",
            *sorted(stage.rglob("R.java")), *sorted((ANDROID / "src").rglob("*.java")))
        run(tools / "d8", "--release", "--lib", jar, "--min-api", MIN_API, "--output", stage / "dex",
            *sorted((stage / "classes").rglob("*.class")))
        with ZipFile(unsigned, "a", ZIP_DEFLATED) as apk:
            apk.write(stage / "dex/classes.dex", "classes.dex")
            for abi, (arch, triple) in ABIS.items():
                binary = stage / f"{abi}.so"
                # Android uses the NDK linker and Bionic DNS (not /etc/resolv.conf).
                # Packing this PIE as a native library installs it outside writable app data.
                run("go", "build", "-trimpath", "-buildmode=pie", "-tags=sqlite_fts5,sqlite_omit_load_extension",
                    "-o", binary, f"-ldflags=-s -w -X vista/internal/buildinfo.Version={version} -extldflags=-Wl,-z,max-page-size=16384",
                    "./android/host", env=dict(os.environ, GOWORK="off", GOOS="android", GOARCH=arch,
                                              CGO_ENABLED="1", CC=str(clang / f"{triple}{MIN_API}-clang")))
                apk.write(binary, f"lib/{abi}/libvista.so")
        aligned = stage / "vista-aligned.apk"
        signed = stage / "vista-signed.apk"
        run(tools / "zipalign", "-P", "16", "-f", "4", unsigned, aligned)
        run(tools / "apksigner", "sign", "--ks", key, "--ks-key-alias", "vista-preview",
            "--ks-pass", "pass:android", "--key-pass", "pass:android", "--out", signed, aligned)
        run(tools / "apksigner", "verify", signed)
        output = work / "Vista-Android-preview.apk"
        signed.replace(output)
        print(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", default="dev")
    build(parser.parse_args().version)
