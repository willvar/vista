#!/usr/bin/env python3
"""Verify a GitHub release candidate and collect its exact native archives."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urlencode

from ci_native import ROOT, TARGETS, build_version, sha256
from package_release import archive_name


UNNOTARIZED_NOTICE = "The macOS downloads are not notarized by Apple."


BROWSER_PROJECTS = ("desktop-1", "desktop-2", "mobile-portrait", "mobile-landscape")
CORE_STEPS = {
    "Go and frontend checks": {"Check release safeguards", "Check Go and frontend types and units",
                               "Check bundled license notices", "Check generated frontend files"},
    "Go race checks": {"Check Go race safety"},
}
NATIVE_STEPS = {
    system: ({"Run native Linux service and process checks", "Start the native Linux desktop and run its checks"} if system == "linux"
             else {"Start Explorer and run the Windows native checks"} if system == "windows"
             else {"Build, unpack and run the native application"})
    for system in ("linux", "windows", "darwin")
}
CANDIDATE_STEPS = {
    **CORE_STEPS,
    **{f"Linux browser {project}": {"Run required viewport checks", "Record candidate browser evidence"} for project in BROWSER_PROJECTS},
    **{f"Native {target}": NATIVE_STEPS[target.split('/')[0]] | {"Retain tested native archives"} for target in TARGETS},
}
ASSERTION_STEPS = {
    **CORE_STEPS,
    "Browser smoke": {"Run fixed browser smoke checks"},
    **{f"Linux browser {project}": {"Run required viewport checks", "Run viewport browser checks",
                                    "Run affected viewport browser checks", "Run release-version browser checks"}
       for project in (*BROWSER_PROJECTS, "desktop")},
    **{f"Native {target}": {"Reject failed native assertions", "Run native Linux service and process checks",
                            "Build, unpack and run the native application", "Build, unpack and run the Windows desktop application"}
       for target in TARGETS},
}
HASH = r"[0-9a-f]{64}"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def require_release_version(version):
    if build_version(version) == "dev":
        raise ValueError("a release requires a vMAJOR.MINOR.PATCH version")


def check_tag(version, source):
    require_release_version(version)
    ref = "refs/tags/" + version
    if git("cat-file", "-t", ref) != "tag":
        raise ValueError("release tags must be annotated with release notes")
    if git("rev-parse", ref + "^{commit}") != source:
        raise ValueError("release tag does not match the tested source commit")
    if not git("for-each-ref", "--format=%(contents:subject)", ref):
        raise ValueError("release tag has no release notes")


def verify_release_tag(version, source, repo, expected=None):
    check_tag(version, source)
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII):
        raise ValueError("release tag verification requires OWNER/REPO")
    ref = "refs/tags/" + version
    local = git("rev-parse", ref)
    if expected is not None and local != expected:
        raise ValueError("the local release tag changed since planning")
    git("-c", "gpg.format=ssh", "-c", f"gpg.ssh.allowedSignersFile={ROOT / '.github/release-signers'}",
        "verify-tag", ref)
    remote = subprocess.check_output(["gh", "api", f"repos/{repo}/git/ref/tags/{version}",
                                     "--jq", ".object.sha"], text=True).strip()
    if remote != local:
        raise ValueError("the remote release tag changed or does not match checkout")
    return local


def check_release_lineage(repo, version, source):
    require_release_version(version)
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII) or not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("release lineage requires OWNER/REPO and a full commit SHA")
    pages = json.loads(subprocess.check_output([
        "gh", "api", "--paginate", "--slurp", f"repos/{repo}/releases?per_page=100",
    ], text=True))
    def numeric(tag):
        return tuple(map(int, tag[1:].split(".")))

    stable = [release["tag_name"] for page in pages for release in page
              if not release["draft"] and not release["prerelease"] and release["published_at"]
              and re.fullmatch(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", release["tag_name"])]
    if not stable:
        return
    previous = max(stable, key=numeric)
    if numeric(version) <= numeric(previous):
        raise ValueError(f"{version} must be newer than the published {previous}")
    ref = f"refs/tags/{previous}"
    remote = subprocess.check_output(["gh", "api", f"repos/{repo}/git/ref/tags/{previous}",
                                     "--jq", ".object.sha"], text=True).strip()
    if git("rev-parse", ref) != remote:
        raise ValueError(f"local {previous} does not match the published tag")
    predecessor = git("rev-parse", ref + "^{commit}")
    if subprocess.run(["git", "merge-base", "--is-ancestor", predecessor, source], cwd=ROOT, check=False).returncode:
        missing = git("log", "-8", "--oneline", f"{source}..{predecessor}")
        raise ValueError(f"{source} does not contain published {previous}; merge it before release:\n{missing}")


def github_entries(endpoint, field, **query):
    parameters = urlencode({**query, "per_page": 100})
    pages = json.loads(subprocess.check_output([
        "gh", "api", "--paginate", "--slurp", f"{endpoint}?{parameters}",
    ], text=True))
    entries = [entry for page in pages for entry in page[field]]
    if not pages or pages[0]["total_count"] > len(entries):
        raise ValueError("GitHub returned an incomplete candidate history")
    return entries


def validation_attempts(actions, run, required):
    for attempt in range(1, run["run_attempt"] + 1):
        jobs = github_entries(f"{actions}/runs/{run['id']}/attempts/{attempt}/jobs", "jobs")
        for job in jobs:
            checked = required.get(job["name"], ())
            for step in job["steps"]:
                conclusion = step["conclusion"]
                interrupted = (job["conclusion"] in {"failure", "timed_out", "cancelled"}
                               and step.get("started_at") and conclusion in {None, "cancelled"})
                # The API can lose the terminal step status after the test has
                # started. That is not evidence of a preflight-only failure.
                setup_or_test = step["name"] in {"Start the native Linux desktop and run its checks",
                                                "Start Explorer and run the Windows native checks"}
                if (step["name"] in checked and conclusion in {"failure", "timed_out"}
                        or interrupted and (step["name"] in checked or setup_or_test)):
                    raise ValueError(f"validation run {run['id']}, attempt {attempt}: {job['name']} / {step['name']} failed or lost results after starting; fix and validate a new source commit")
        yield jobs


def source_runs(repo, source, event, **query):
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII) or not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("validation lookup requires OWNER/REPO and a full commit SHA")
    actions = f"repos/{repo}/actions"
    runs = github_entries(f"{actions}/workflows/validate.yml/runs", "workflow_runs",
                          event=event, head_sha=source, **query)
    return actions, [run for run in runs if run["event"] == event and run["head_sha"] == source
                     and (run.get("head_repository") or {}).get("full_name", "").lower() == repo.lower()]


def check_candidate_history(repo, source):
    # Only inspect exact-source results. Never wait for or choose a green run.
    for event in ("push", "schedule", "workflow_dispatch"):
        actions, runs = source_runs(repo, source, event)
        for run in runs:
            if event == "workflow_dispatch" and not run["display_title"].startswith("Release candidate "):
                continue
            for _ in validation_attempts(actions, run, ASSERTION_STEPS):
                pass


def check_tested_run(repo, source, run_id):
    if not re.fullmatch(r"[0-9]+", run_id):
        raise ValueError("candidate certification requires its own Actions run")
    actions = f"repos/{repo}/actions"
    run = json.loads(subprocess.check_output(["gh", "api", f"{actions}/runs/{run_id}"], text=True))
    if (run.get("head_sha") != source or run.get("event") != "workflow_dispatch"
            or run.get("path", "").split("@", 1)[0] != ".github/workflows/validate.yml"):
        raise ValueError("candidate run did not test the requested source")
    # A retry after a setup failure can reuse the jobs that completed. No
    # failed required test in any attempt can be erased by a green retry.
    passed = set()
    for jobs in validation_attempts(actions, run, ASSERTION_STEPS):
        for job in jobs:
            name = job["name"]
            steps = {step["name"] for step in job["steps"] if step["conclusion"] == "success"}
            if job["conclusion"] == "success" and name in CANDIDATE_STEPS and CANDIDATE_STEPS[name] <= steps:
                passed.add(name)
    if missing := CANDIDATE_STEPS.keys() - passed:
        raise ValueError("candidate evidence is incomplete: " + ", ".join(sorted(missing)))


def collect(version, source, artifacts, output, tag_notes=None):
    reports = sorted(artifacts.glob("**/report.json"))
    if len(reports) != len(TARGETS):
        raise ValueError("one successful native report is required for every release target")
    targets, archives, macos = set(), [], set()
    for path in reports:
        report = json.loads(path.read_text(encoding="utf-8"))
        target = report.get("target")
        if target not in TARGETS or target in targets:
            raise ValueError("missing, duplicate or unexpected release target")
        if (report.get("status") != "passed" or report.get("source_commit") != source
                or report.get("source_modified") is not False or report.get("version") != version
                or not report.get("tests", {}).get("required_passed")):
            raise ValueError("archive was not successfully tested at this clean source and version")
        targets.add(target)
        system, arch = target.split("/")
        native_desktop_test = {"windows": "TestNativeWindowsTray", "linux": "TestNativeLinuxTray",
                               "darwin": "TestNativeDarwinDesktop"}[system]
        if (not re.fullmatch(r"[0-9a-f]{64}", report.get("binary_sha256", ""))
                or report.get("cgo_enabled") is not False
                or "vista/desktop/" + native_desktop_test not in report["tests"]["required_passed"]):
            raise ValueError("release requires one tested non-CGO executable with native desktop coverage")
        if not {"vista/internal/launch/TestNativeApplication", "vista/internal/launch/TestNativeResetPort"} <= set(report["tests"]["required_passed"]):
            raise ValueError("release requires the tested service, Workers and restart paths")
        if system == "windows" and "vista/internal/instance/TestReplaceRecordWaitsForWindowsReader" not in report["tests"]["required_passed"]:
            raise ValueError("Windows archive lacks native atomic instance-record replacement evidence")
        if system == "darwin":
            distribution = report.get("macos_distribution")
            if distribution not in ("ad-hoc-unnotarized", "developer-id-notarized"):
                raise ValueError("macOS archive lacks verified distribution evidence")
            macos.add(distribution)
        name = archive_name(version, system, arch)
        if report.get("archive") != name:
            raise ValueError("archive name does not match its version and target")
        archive = path.parent / "dist" / name
        checksum = sha256(archive)
        if checksum != report.get("archive_sha256") or archive.stat().st_size != report.get("archive_size"):
            raise ValueError("archive differs from the bytes tested on its native runner")
        archives.append((archive, checksum))
    if len(macos) != 1:
        raise ValueError("both macOS targets must use the same distribution policy")
    if macos == {"ad-hoc-unnotarized"} and tag_notes is not None and UNNOTARIZED_NOTICE not in tag_notes:
        raise ValueError("release notes must disclose that the macOS downloads are not notarized")
    checksums = "".join(f"{checksum}  {archive.name}\n" for archive, checksum in sorted(archives, key=lambda item: item[0].name))
    if output is None:
        return checksums
    # Validate every report before producing any public release assets.
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError("release output directory must be empty")
    for archive, _ in archives:
        shutil.copyfile(archive, output / archive.name)
    (output / "SHA256SUMS").write_text(checksums, encoding="utf-8")
    return checksums


def browser_record(project, version, source):
    verdict = json.loads((ROOT / "web/.vista/test-state/browser-report.json.result.json").read_text())
    if (verdict.get("status") != "passed" or type(verdict.get("planned")) is not int
            or verdict["planned"] <= 0 or verdict["planned"] != verdict.get("passed")):
        raise ValueError("browser gate did not pass its complete test plan")
    path = ROOT / ".vista/ci/browser-evidence.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"project": project, "version": version, "source": source,
                                "binary_sha256": sha256(ROOT / ".vista/test-bin/vista"), **verdict}) + "\n")


def certify(version, source, artifacts, browsers, output, run_id):
    reports = [json.loads(path.read_text()) for path in sorted(artifacts.glob("**/report.json"))]
    base = next((report for report in reports if report.get("target") == "linux/amd64"), {})
    results = [json.loads(path.read_text()) for path in sorted(browsers.glob("**/browser-evidence.json"))]
    if (sorted(result.get("project", "") for result in results) != sorted(BROWSER_PROJECTS)
            or any(result.get("source") != source or result.get("version") != version
                   or result.get("status") != "passed" or not result.get("binary_sha256")
                   or result["binary_sha256"] != base.get("binary_sha256")
                   or type(result.get("planned")) is not int or result["planned"] <= 0
                   or result["planned"] != result.get("passed") for result in results)):
        raise ValueError("all browser projects must pass on the exact Linux amd64 archive executable")
    collect(version, source, artifacts, output)
    manifest = {"schema": 1, "source": source, "version": version, "run": run_id,
                "checks": sorted(CORE_STEPS), "browsers": results,
                "native": sorted(reports, key=lambda report: report["target"]),
                "checksums_sha256": sha256(output / "SHA256SUMS")}
    path = output / "candidate.json"
    path.write_text(json.dumps(manifest, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    return sha256(path)


def verify_bundle(version, source, bundle):
    manifest_file = bundle / "candidate.json"
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    if (manifest.get("schema") != 1 or manifest.get("version") != version or manifest.get("source") != source
            or sorted(manifest.get("checks", [])) != sorted(CORE_STEPS)
            or not re.fullmatch(r"[0-9]+", manifest.get("run", ""))):
        raise ValueError("candidate manifest does not match release identity and required checks")
    # Reuse the original archive/evidence verifier rather than weakening its
    # checks in a second publication implementation.
    with tempfile.TemporaryDirectory(dir=bundle) as scratch:
        scratch = Path(scratch)
        for i, report in enumerate(manifest["native"]):
            folder = scratch / str(i)
            dist = folder / "dist"
            dist.mkdir(parents=True)
            name = report.get("archive", "")
            if not re.fullmatch(r"vista_v[0-9.]+_(linux|darwin|windows)_(amd64|arm64)\.(tar\.gz|zip)", name):
                raise ValueError("invalid candidate archive name")
            (dist / name).symlink_to((bundle / name).resolve(strict=True))
            (folder / "report.json").write_text(json.dumps(report), encoding="utf-8")
        # Verify without recompressing or copying the archives during publishing.
        checksums = collect(version, source, scratch, None)
    if ((bundle / "SHA256SUMS").read_text(encoding="utf-8") != checksums
            or sha256(bundle / "SHA256SUMS") != manifest["checksums_sha256"]):
        raise ValueError("candidate checksum manifest does not match its tested bytes")
    base_hash = next(report["binary_sha256"] for report in manifest["native"] if report["target"] == "linux/amd64")
    results = manifest.get("browsers", [])
    if (sorted(b.get("project", "") for b in results) != sorted(BROWSER_PROJECTS)
            or any(b.get("binary_sha256") != base_hash or b.get("source") != source or b.get("version") != version
                   or b.get("status") != "passed" or type(b.get("planned")) is not int or b["planned"] < 1
                   or b["planned"] != b.get("passed") for b in results)):
        raise ValueError("browser evidence is missing or belongs to another executable")
    return sha256(manifest_file), manifest


def release_notes(version, manifest, digest):
    ref = f"refs/tags/{version}"
    contents = git("for-each-ref", "--format=%(contents)", ref)
    body = re.split(r"^-----BEGIN SSH SIGNATURE-----$", contents, maxsplit=1, flags=re.M)[0].strip()
    line = f"Vista-Candidate-SHA256: {digest}"
    trailers = [text for text in body.splitlines() if text.startswith("Vista-Candidate-SHA256:")]
    if trailers != [line] or not body.endswith("\n\n" + line):
        raise ValueError("signed tag must bind the exact candidate manifest")
    notes = body.rsplit("\n\n", 1)[0]
    if any(report.get("macos_distribution") == "ad-hoc-unnotarized" for report in manifest["native"]):
        if UNNOTARIZED_NOTICE not in notes or "#first-launch-on-macos" not in notes:
            raise ValueError("release notes require the macOS notarization disclosure and first-launch link")
    return notes


def upload_candidate(repo, version, source, bundle):
    digest, manifest = verify_bundle(version, source, bundle)
    tag = verify_release_tag(version, source, repo)
    notes = release_notes(version, manifest, digest)
    marker = f"<!-- Vista-Candidate-SHA256: {digest} -->"

    def gh(*args):
        return subprocess.check_output(["gh", *args], text=True)

    def api(endpoint, *args):
        return json.loads(gh("api", f"repos/{repo}/{endpoint}", *args))

    def existing():
        pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{repo}/releases?per_page=100"))
        matches = [release for page in pages for release in page if release["tag_name"] == version]
        if len(matches) > 1:
            raise ValueError("multiple releases have the same tag")
        return next(iter(matches), None)

    release = existing()
    if release is None:
        check_release_lineage(repo, version, source)
        subprocess.run(["gh", "release", "create", version, "--repo", repo, "--verify-tag", "--draft",
                        "--title", version, "--notes-file", "-"], input=f"{notes}\n\n{marker}\n", text=True, check=True)
        release = existing()
    if not release or marker not in (release.get("body") or ""):
        raise ValueError("refusing to replace or resume a release not created for this candidate")

    wanted = {row["archive"]: (row["archive_sha256"], row["archive_size"]) for row in manifest["native"]}
    sums = bundle / "SHA256SUMS"
    wanted[sums.name] = (sha256(sums), sums.stat().st_size)

    def verified_assets():
        fresh = api(f"releases/{release['id']}")
        assets = {}
        for item in fresh["assets"]:
            name = item["name"]
            if (name in assets or name not in wanted or item["state"] != "uploaded"
                    or (item.get("digest"), item["size"]) != ("sha256:" + wanted[name][0], wanted[name][1])):
                raise ValueError("unexpected, incomplete or mismatched release asset: " + name)
            assets[name] = item
        return fresh, assets

    fresh, assets = verified_assets()
    if fresh["draft"]:
        for name in sorted(wanted.keys() - assets.keys()):
            verify_release_tag(version, source, repo, tag)
            print(gh("release", "upload", version, str(bundle / name), "--repo", repo), end="")
        fresh, assets = verified_assets()
        if wanted.keys() != assets.keys():
            raise ValueError("draft has not received all verified assets")
        check_release_lineage(repo, version, source)
        verify_release_tag(version, source, repo, tag)
        fresh = api(f"releases/{release['id']}", "--method", "PATCH", "-F", "draft=false")
    elif assets.keys() != wanted.keys():
        raise ValueError("existing published release is incomplete; refusing to modify it")
    if fresh["draft"] or fresh["tag_name"] != version:
        raise ValueError("release did not become public with the specified tag")
    return fresh["html_url"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", type=build_version, required=True)
    parser.add_argument("--source", required=True)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--candidate", action="store_true")
    modes.add_argument("--browser-record", choices=BROWSER_PROJECTS)
    modes.add_argument("--check-candidate", metavar="OWNER/REPO")
    modes.add_argument("--check-tested-run", metavar="OWNER/REPO")
    modes.add_argument("--verify-bundle", action="store_true")
    modes.add_argument("--publish", metavar="OWNER/REPO")
    parser.add_argument("--artifacts", type=Path, default=ROOT / ".vista/ci/artifacts")
    parser.add_argument("--browsers", type=Path, default=ROOT / ".vista/ci/browser-evidence")
    parser.add_argument("--output", type=Path, default=ROOT / ".vista/ci/release")
    args = parser.parse_args()
    require_release_version(args.version)
    if not re.fullmatch(r"[0-9a-f]{40}", args.source):
        raise ValueError("candidate requires a full source commit SHA")
    repo = args.publish or args.check_candidate or args.check_tested_run
    if repo and not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII):
        raise ValueError("candidate requires OWNER/REPO")
    if args.check_candidate:
        check_release_lineage(repo, args.version, args.source)
        check_candidate_history(repo, args.source)
    elif args.check_tested_run:
        check_candidate_history(repo, args.source)
        check_tested_run(repo, args.source, os.environ["GITHUB_RUN_ID"])
    elif args.browser_record:
        browser_record(args.browser_record, args.version, args.source)
    elif args.candidate:
        print(certify(args.version, args.source, args.artifacts, args.browsers, args.output, os.environ["GITHUB_RUN_ID"]))
    elif args.verify_bundle:
        print(verify_bundle(args.version, args.source, args.output)[0])
    elif args.publish:
        print(upload_candidate(repo, args.version, args.source, args.output.resolve()))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from None
