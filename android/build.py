#!/usr/bin/env python3
"""Build one aligned Android package per ABI using the embedded Vista WebUI."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED


ANDROID = Path(__file__).resolve().parent
ROOT = ANDROID.parent
sys.path.insert(0, str(ROOT / "scripts"))
from mobile_package import mobile_version

API = "36"
MIN_API = "30"
ABIS = {
    "arm64-v8a": ("arm64", "aarch64-linux-android"),
    "x86_64": ("amd64", "x86_64-linux-android"),
}


def run(*args, env=None):
    subprocess.run(args, cwd=ROOT, env=env, check=True)


def build(version):
    short, code, _ = mobile_version(version)
    sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or Path.home() / "Android/Sdk")
    tools = sdk / "build-tools/37.0.0"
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
    if version == "dev" and not key.exists():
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
            "--version-code", str(code), "--version-name", short,
            "--java", stage, "-A", stage / "assets", "-o", unsigned, stage / "res.zip")
        run("javac", "--release", "11", "-encoding", "UTF-8", "-cp", jar, "-d", stage / "classes",
            *sorted(stage.rglob("R.java")), *sorted((ANDROID / "src").rglob("*.java")))
        run(tools / "d8", "--release", "--lib", jar, "--min-api", MIN_API, "--output", stage / "dex",
            *sorted((stage / "classes").rglob("*.class")))
        # The common Java/resources input is immutable; never include an unrelated ABI.
        dist = work / ("dev" if version == "dev" else "unsigned")
        dist.mkdir(exist_ok=True)
        for abi, (arch, triple) in ABIS.items():
            package = stage / f"{arch}.apk"
            shutil.copyfile(unsigned, package)
            binary = stage / f"{arch}.so"
            run("go", "build", "-trimpath", "-buildmode=pie", "-tags=sqlite_fts5,sqlite_omit_load_extension",
                "-o", binary, f"-ldflags=-s -w -X vista/internal/buildinfo.Version={version} -extldflags=-Wl,-z,max-page-size=16384",
                "./android/host", env=dict(os.environ, GOWORK="off", GOOS="android", GOARCH=arch,
                                           CGO_ENABLED="1", CC=str(clang / f"{triple}{MIN_API}-clang")))
            with ZipFile(package, "a", ZIP_DEFLATED) as apk:
                apk.write(stage / "dex/classes.dex", "classes.dex")
                apk.write(binary, f"lib/{abi}/libvista.so")
            aligned = stage / f"{arch}-aligned.apk"
            run(tools / "zipalign", "-P", "16", "-f", "4", package, aligned)
            output = dist / f"vista_{version}_android_{arch}.apk"
            if version == "dev":
                # Only local development uses the disposable preview identity.
                run(tools / "apksigner", "sign", "--ks", key, "--ks-key-alias", "vista-preview",
                    "--ks-pass", "pass:android", "--key-pass", "pass:android", "--v4-signing-enabled", "false",
                    "--out", output, aligned)
                run(tools / "apksigner", "verify", output)
            else:
                aligned.replace(output)  # Versioned inputs are signed outside CI; never fall back to the preview key.
            print(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", default="dev")
    build(parser.parse_args().version)
