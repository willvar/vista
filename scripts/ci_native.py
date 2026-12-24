#!/usr/bin/env python3
"""Build and exercise a native validation archive without publishing a release."""

import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile

from package_release import DESKTOP_TARGETS as TARGETS
from package_release import archive_entries, archive_name, executable_entry, executable_location, make_macos_bundle, settings
from mobile_package import PREVIEW_TAG
import prepared_inputs


ROOT = Path(__file__).resolve().parent.parent


def build_version(value):
    if value not in ("dev", PREVIEW_TAG) and not re.fullmatch(r"v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", value):
        raise argparse.ArgumentTypeError("version must be dev, preview-1 or vMAJOR.MINOR.PATCH")
    return value


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(command, env):
    print("+ " + " ".join(map(str, command)), flush=True)
    return subprocess.check_output(command, cwd=ROOT, env=env, text=True, stderr=subprocess.STDOUT)


def macos_credentials(version, env):
    if version == "dev":
        return None
    identity = env.get("VISTA_MACOS_SIGNING_IDENTITY", "")
    profile = env.get("VISTA_MACOS_NOTARY_PROFILE", "")
    if not identity and not profile:
        return None
    if not identity.startswith("Developer ID Application:") or not profile:
        raise ValueError("configure both a Developer ID Application identity and a notarization profile, or neither")
    return identity, profile


def verify_macos_bundle(bundle, notarized, env):
    subprocess.run(["codesign", "--verify", "--strict", "--deep", str(bundle)], env=env, check=True, timeout=30)
    if notarized:
        subprocess.run(["xcrun", "stapler", "validate", str(bundle)], env=env, check=True, timeout=45)
        subprocess.run(["spctl", "--assess", "--type", "execute", str(bundle)], env=env, check=True, timeout=45)
        return "developer-id-notarized"

    signature = subprocess.check_output(["codesign", "--display", "--verbose=2", str(bundle)],
                                        env=env, text=True, stderr=subprocess.STDOUT, timeout=30)
    if "Signature=adhoc" not in signature.splitlines():
        raise ValueError("expected an ad hoc signature on the unpacked macOS app")
    # This is a read-only OS assessment, not a user approval in Finder.
    assessment = subprocess.run(["/usr/bin/syspolicy_check", "distribution", str(bundle)], env=env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=45)
    print(assessment.stdout, flush=True)
    if not re.search(r"notary ticket missing|(?:notari[sz]ation|notary) ticket .*not (?:present|stapled|found)|"
                     r"not (?:Apple[- ]?)?notari[sz]ed|no usable signature|not signed (?:with|by) (?:a )?Developer ID",
                     assessment.stdout, re.I):
        raise ValueError("macOS did not identify the ad hoc app as missing distribution trust")
    return "ad-hoc-unnotarized"


def sign_macos(binary, version, stage, credentials, env):
    bundle = make_macos_bundle(binary, version, stage)
    if credentials is None:
        subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(bundle)],
                       env=env, check=True, timeout=120)
        return bundle

    # If explicitly configured, the runner must already hold both credentials.
    identity, profile = credentials
    subprocess.run(["codesign", "--sign", identity, "--options", "runtime", "--timestamp", str(bundle)],
                   env=env, check=True, timeout=120)
    submission = stage / "notary.zip"
    subprocess.run(["ditto", "-c", "-k", "--keepParent", str(bundle), str(submission)],
                   env=env, check=True, timeout=60)
    result = subprocess.check_output(["xcrun", "notarytool", "submit", str(submission), "--keychain-profile", profile,
                                      "--wait", "--timeout", "12m", "--output-format", "json"],
                                     env=env, text=True, timeout=750)
    if json.loads(result).get("status") != "Accepted":
        raise ValueError("Apple did not accept the macOS desktop notarization")
    subprocess.run(["xcrun", "stapler", "staple", str(bundle)], env=env, check=True, timeout=90)
    return bundle


def read_prepared_binary(archive, binary, system, version="dev"):
    name = executable_location(system)
    if system == 'linux':
        with tarfile.open(archive, 'r:gz') as package:
            members = package.getmembers()
            if any(not m.isfile() for m in members) or sorted(m.name for m in members) != sorted([name, 'LICENSE', 'THIRD_PARTY_NOTICES']):
                raise ValueError('unexpected entries in prepared Linux archive')
            with package.extractfile(name) as src, binary.open('wb') as out:
                shutil.copyfileobj(src, out)
    elif system == 'windows':
        with zipfile.ZipFile(archive) as package:
            if (sorted(package.namelist()) != sorted([name, 'LICENSE', 'THIRD_PARTY_NOTICES']) or
                    any(not stat.S_ISREG(m.external_attr >> 16) for m in package.infolist())):
                raise ValueError('unexpected entries in prepared Windows archive')
            with package.open(name) as src, binary.open('wb') as out:
                shutil.copyfileobj(src, out)
    elif system == 'darwin':
        bundle = binary.parents[2]
        signature = 'Vista.app/Contents/_CodeSignature/CodeResources'
        info = 'Vista.app/Contents/Info.plist'
        icon = 'Vista.app/Contents/Resources/Vista.icns'
        expected = {name, info, icon, signature, 'LICENSE', 'THIRD_PARTY_NOTICES'}
        with tarfile.open(archive, 'r:gz') as package:
            members = package.getmembers()
            if (len(members) != len(expected) or set(package.getnames()) != expected or
                    any(not m.isfile() or m.size > 512 * 1024**2 for m in members)):
                raise ValueError('unexpected entries in prepared signed macOS archive')
            for m in members:
                if m.name.startswith('Vista.app/'):
                    dest = bundle.parent / m.name
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with package.extractfile(m) as src, dest.open('xb') as out:
                        shutil.copyfileobj(src, out)
                    dest.chmod(0o755 if executable_entry(m.name) else 0o644)
        plain = archive_entries(binary, version, system)
        if any((bundle.parent / n).read_bytes() != plain[n] for n in (info, icon)):
            raise ValueError('incorrect prepared macOS application metadata')
        return bundle
    else:
        raise ValueError('unsupported prepared desktop target')


def unpack(archive, binary, output, system, version="dev", bundle=None):
    expected = archive_entries(binary, version, system, bundle)
    if archive.suffix == ".zip":
        with zipfile.ZipFile(archive) as package:
            if set(package.namelist()) != set(expected):
                raise ValueError("unexpected archive contents")
            actual = {name: package.read(name) for name in expected}
    else:
        with tarfile.open(archive) as package:
            if set(package.getnames()) != set(expected):
                raise ValueError("unexpected archive contents")
            actual = {name: package.extractfile(name).read() for name in expected}
            if any(package.getmember(name).mode != (0o755 if executable_entry(name) else 0o644)
                   for name in expected):
                raise ValueError("archive executable permissions are incorrect")
    if actual != expected:
        raise ValueError("archive contents differ from the built binary or current notices")
    output.mkdir(parents=True, exist_ok=True)
    for name, contents in actual.items():
        path = output / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)
        path.chmod(0o755 if executable_entry(name) else 0o644)
    return output / executable_location(system)


def native_tests(binary, output, env):
    env = dict(env, VISTA_TEST_BINARY=str(binary))
    command = ["go", "test", "-json", "-count=1", "-timeout=5m",
               "./internal/launch", "./internal/platform", "./internal/mcphost"]
    if sys.platform == "win32":
        command.append("./internal/instance")
    log_path = output / "native-tests.jsonl"
    print("+ " + " ".join(command), flush=True)
    passed, skipped, latest_output = set(), [], {}
    with log_path.open("w", encoding="utf-8") as log:
        process = subprocess.Popen(command, cwd=ROOT, env=env, stdout=subprocess.PIPE,
                                   stderr=subprocess.STDOUT, text=True, encoding="utf-8")
        for line in process.stdout:
            log.write(line)
            log.flush()
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                print(line.rstrip(), flush=True)
                continue
            test, action = event.get("Test"), event.get("Action")
            key = (event.get("Package"), test)
            text = event.get("Output", "").strip()
            if test and text and not text.startswith(("===", "---")):
                latest_output[key] = text[-2000:]
            if action == "pass" and test:
                passed.add(key)
            elif action == "skip" and test:
                skipped.append({"package": event["Package"], "test": test, "reason": latest_output.get(key, "")})
                print("Skipped: " + event["Package"] + "/" + test, flush=True)
            elif action == "fail" or (action == "pass" and not test):
                print(json.dumps(event), flush=True)
        exit_code = process.wait()
    if exit_code:
        print(log_path.read_text(encoding="utf-8")[-24000:], flush=True)
        raise subprocess.CalledProcessError(exit_code, command)
    required = {("vista/internal/launch", name) for name in ("TestNativeApplication", "TestNativeResetPort")}
    required |= {("vista/internal/platform", name) for name in (
        "TestNativeFileLock", "TestNativeMemory", "TestNativeOwnedSession", "TestNativeShell", "TestNativeShellErrorsRemainText")}
    if sys.platform == "win32":
        required.add(("vista/internal/launch", "TestNativeWindowsDesktopLauncher"))
        required.add(("vista/internal/instance", "TestReplaceRecordWaitsForWindowsReader"))
    elif sys.platform == "darwin":
        required.add(("vista/internal/platform", "TestNativeReapedOwnedSession"))
    if missing := required - passed:
        raise ValueError("mandatory native tests did not pass: " + ", ".join("/".join(key) for key in sorted(missing)))
    return {"passed": len(passed), "skipped": skipped, "required_passed": ["/".join(key) for key in sorted(required)]}


def build_only(version, target):
    return version == 'v0.0.1' and target == 'windows/arm64'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", required=True, choices=TARGETS)
    parser.add_argument("--version", type=build_version, default="dev")
    parser.add_argument("--phase", choices=("all", "package", "service", "desktop"), default="all")
    args = parser.parse_args()
    if (args.phase != "all" and not args.target.startswith("linux/")
            and not (args.phase == "package" and build_only(args.version, args.target))):
        parser.error("unsupported phase for this target and version")
    env = {key: value for key, value in os.environ.items() if not key.startswith("VISTA_")}
    env.update(GOWORK="off", CGO_ENABLED="0", VISTA_NO_BROWSER="1",
               VISTA_WEBSEARCH_EXA_ENDPOINT="http://127.0.0.1:1/exa",
               VISTA_WEBSEARCH_FIRECRAWL_ENDPOINT="http://127.0.0.1:1/firecrawl",
               VISTA_WEBSEARCH_PARALLEL_ENDPOINT="http://127.0.0.1:1/parallel")
    prepared = os.environ.get('VISTA_PREPARED_INPUTS_SHA256', '')
    cross_package = (bool(prepared) and sys.platform == 'linux' and args.phase == 'package'
                     and build_only(args.version, args.target))
    if cross_package:
        env.update(GOOS='windows', GOARCH='arm64')
    go = json.loads(run(["go", "env", "-json", "GOOS", "GOARCH", "GOHOSTOS", "GOHOSTARCH", "GOVERSION"], env))
    host = go["GOHOSTOS"] + "/" + go["GOHOSTARCH"]
    expected_host = 'linux/amd64' if cross_package else args.target
    if args.target != go["GOOS"] + "/" + go["GOARCH"] or host != expected_host:
        raise ValueError("target must match the native Go host, except for the prepared Windows ARM64 package check: " + json.dumps(go))
    source = run(["git", "rev-parse", "HEAD"], env).strip()
    dirty = bool(run(["git", "status", "--porcelain"], env).strip())
    if os.environ.get("GITHUB_ACTIONS") == "true" and (dirty or source != os.environ["GITHUB_SHA"]):
        raise ValueError("runner source must be clean and match the dispatched commit")
    output = ROOT / ".vista/ci/native" / (args.target.replace("/", "_") + "_" + args.version)
    output.mkdir(parents=True, exist_ok=True)
    report = {"source_commit": source, "source_modified": dirty, "version": args.version,
              "target": args.target, "go": go, "runner_os": os.environ.get("RUNNER_OS"),
              "runner_arch": os.environ.get("RUNNER_ARCH"), "status": "running"}
    report_path = output / "report.json"
    if args.phase in ("service", "desktop"):
        previous = json.loads(report_path.read_text(encoding="utf-8"))
        expected = "packaged" if args.phase == "service" else "service-passed"
        if any(previous.get(key) != report[key] for key in ("source_commit", "source_modified", "version", "target")) or previous.get("status") != expected:
            raise ValueError(f"native {args.phase} needs matching {expected} evidence")
        if prepared != previous.get('prepared_inputs_sha256', ''):
            raise ValueError('prepared manifest changed between native phases')
        report = previous
    report.update(phase=args.phase, status="running")
    # Flush stage evidence before launching tests, including on a killed runner.
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    staging = ExitStack()
    try:
        system = go["GOOS"]
        credentials = macos_credentials(args.version, os.environ) if system == "darwin" and not prepared else None
        if sys.platform == "win32" and args.phase != 'package':
            # Check the launch context before testing. Both Actions and Task
            # Scheduler can put processes in Jobs that forbid real detachment.
            subprocess.run([sys.executable, "-c", "pass"], env=env, check=True,
                           creationflags=subprocess.CREATE_BREAKAWAY_FROM_JOB)

        if args.phase in ("service", "desktop"):
            name = archive_name(args.version, system, go["GOARCH"])
            archive = output / "dist" / name
            if (report.get("archive") != name or sha256(archive) != report.get("archive_sha256")
                    or archive.stat().st_size != report.get("archive_size")):
                raise ValueError("prepared native archive does not match its report")
            binary = output / executable_location(system)
            read_prepared_binary(archive, binary, system)
            if sha256(binary) != report.get("binary_sha256"):
                raise ValueError("prepared executable does not match its report")
            packed = unpack(archive, binary, output / "unpacked", system, args.version)
        else:
            binary = output / (executable_location(system) if prepared else Path(executable_location(system)).name)
            bundle = None
            if prepared:
                name = archive_name(args.version, system, go['GOARCH'])
                original = prepared_inputs.checked_input(prepared_inputs.DIRECTORY, name, prepared, args.version, source)
                archive = output / 'dist' / name
                archive.parent.mkdir(exist_ok=True)
                shutil.copyfile(original, archive)
                bundle = read_prepared_binary(archive, binary, system, args.version)
                report['prepared_inputs_sha256'] = prepared
            else:
                run([sys.executable, "desktop/build.py", "--output", str(binary), "--version", args.version], env)
            if system == "darwin" and not prepared:
                stage = Path(staging.enter_context(tempfile.TemporaryDirectory(prefix="sign-", dir=output)))
                bundle = sign_macos(binary, args.version, stage, credentials, env)
                binary = stage / executable_location(system)
            info = run(["go", "version", "-m", str(binary)], env)
            build = settings(info)
            for key, expected in {"GOOS": system, "GOARCH": go["GOARCH"], "CGO_ENABLED": "0",
                                  "vcs.revision": source, "vcs.modified": str(dirty).lower()}.items():
                if build.get(key) != expected:
                    raise ValueError("Vista binary metadata mismatch for " + key)
            if prepared:
                if not re.search(r'^\s*path\s+vista/desktop\s*$', info, re.M):
                    raise ValueError('prepared binary is not the unified executable')
                checksum = sha256(archive)
            else:
                command = [sys.executable, "scripts/package_release.py", "--binary", str(binary),
                           "--version", args.version, "--output-dir", str(output / "dist")]
                if bundle is not None:
                    command += ["--bundle", str(bundle)]
                archive = Path(run(command, env).strip())
                checksum = sha256(archive)
                if checksum + "  " + archive.name not in (output / "dist/SHA256SUMS").read_text(encoding="utf-8").splitlines():
                    raise ValueError("archive checksum file does not match")
            report.update(archive=archive.name, archive_sha256=checksum, archive_size=archive.stat().st_size,
                          build_metadata=info, binary_sha256=sha256(binary), cgo_enabled=False)
            packed = unpack(archive, binary, output / "unpacked", system, args.version, bundle)
            if bundle is not None:
                report["macos_distribution"] = verify_macos_bundle(packed.parents[2], credentials is not None, env)

        if args.phase == "package":
            report["status"] = "packaged"
            return
        # Keep the exact archive and its service evidence independent of the real desktop.
        if args.phase != "desktop":
            report.update(phase="service", status="running")
            report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
            env.update(VISTA_TEST_VERSION=args.version, VISTA_TEST_BINARY_SHA256=report["binary_sha256"])
            report["tests"] = native_tests(packed, output, env)
            if args.phase == "service":
                report["status"] = "service-passed"
                return
        report.update(phase="desktop", status="running")
        report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        test = output / ("vista.test.exe" if sys.platform == "win32" else "vista.test")
        run([sys.executable, "desktop/build.py", "--test", "--output", str(test)], env)
        test_env = dict(env, VISTA_TEST_DESKTOP=str(packed))
        if system == "linux":
            test_env.update(VISTA_TEST_X11_DISPLAY=os.environ.get("VISTA_TEST_X11_DISPLAY", ""),
                            VISTA_TEST_X11_XAUTHORITY=os.environ.get("VISTA_TEST_X11_XAUTHORITY", ""))
        platform_tests = {
            "windows": ["TestNativeWindowsTray", "TestWindowsLoginEntry", "TestNativeDesktopCaptionOriginHop"],
            "linux": ["TestNativeLinuxTray", "TestLinuxLoginSetting", "TestDesktopExecEscapesFieldCodes",
                      "TestNativeLinuxWindowRecovery", "TestNativeLinuxX11Titlebar", "TestNativeLinuxDesktopNoCGO"],
            "darwin": ["TestNativeDarwinDesktop", "TestNativeMacEarlyActivation", "TestNativeMacNavigation", "TestMacLoginSetting", "TestNativeDesktopCaptionOriginHop"],
        }[system]
        required = ["TestDesktopInstanceID", "TestLoginFileOwnsOnlyItsEntry", "TestNativeDesktopHTMLReplies", *platform_tests]
        pattern = "^(" + "|".join(required) + ")$"
        # Leave up to 240s for hosted ARM64 handoff before the tray test's reserved 135s.
        hosted_arm = (args.target == "windows/arm64" and env.get("RUNNER_ENVIRONMENT") == "github-hosted"
                      and env.get("GITHUB_ACTIONS") == "true")
        timeout = "375s" if hosted_arm else "135s"
        desktop_log = run([str(test), "-test.v", "-test.timeout=" + timeout, "-test.run=" + pattern], test_env)
        (output / "desktop-test.log").write_text(desktop_log, encoding="utf-8")
        for name in required:
            if not re.search(r"^--- PASS: " + name + " ", desktop_log, re.M):
                raise ValueError("mandatory desktop test did not pass: " + name)
        report["tests"]["passed"] += len(required)
        report["tests"]["required_passed"].extend("vista/desktop/" + name for name in required)
        report["status"] = "passed"
    except Exception as error:
        report.update(status="failed", error=str(error))
        if isinstance(error, subprocess.CalledProcessError) and error.output:
            print(error.output, flush=True)
        raise
    finally:
        staging.close()
        report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(summary, "a", encoding="utf-8") as stream:
                stream.write(f"### Native {args.target}: {report['status']}\n\n")
                stream.write(f"Source: `{source}`; Go: `{go['GOVERSION']}`.\n\n")
                if tests := report.get("tests"):
                    stream.write(f"Passed: {tests['passed']}; skipped: {len(tests['skipped'])}.\n\n")
                    for skipped in tests["skipped"]:
                        stream.write(f"- Skipped: `{skipped['package']}/{skipped['test']}`: {skipped['reason']}\n")
                stream.write("\nPublication is independent of native validation.\n")
        print(json.dumps(report, indent=2), flush=True)


if __name__ == "__main__":
    main()
