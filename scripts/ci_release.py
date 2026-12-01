#!/usr/bin/env python3
"""Verify a GitHub release candidate and collect its exact native archives."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from urllib.parse import urlencode

from ci_native import ROOT, TARGETS, build_version, sha256
from package_release import archive_name


UNNOTARIZED_NOTICE = "The macOS downloads are not notarized by Apple."


CORE_STEPS = {
    "Go and frontend checks": {
        "Check release safeguards", "Check Go and frontend types and units",
        "Check bundled license notices", "Check generated frontend files",
    },
    "Go race checks": {"Check Go race safety"},
}
BROWSER_JOBS = tuple(f"Linux browser {project}"
                     for project in ("desktop", "mobile-portrait", "mobile-landscape"))
DEEP_STEPS = {**CORE_STEPS, **{name: {"Run viewport browser checks"} for name in BROWSER_JOBS},
              "Browser smoke": {"Run fixed browser smoke checks"},
              "Fast CI": {"Require fast code and browser checks"}}
DESKTOP_SHARDS = {f"Linux browser desktop-{shard}": DEEP_STEPS["Linux browser desktop"] for shard in (1, 2)}
SHARDED_DEEP_STEPS = {**{name: steps for name, steps in DEEP_STEPS.items() if name != "Linux browser desktop"},
                      **DESKTOP_SHARDS}
CANDIDATE_ALWAYS = {
    **{f"Native {target}": {
        "Build, unpack and run the Windows desktop application" if target.startswith("windows/")
        else "Build, unpack and run the native application",
    } for target in TARGETS},
    "Plan candidate validation": {"Resolve exact-source deep validation"},
    "Verify candidate archives": {"Verify all tested native archives"},
}
CANDIDATE_STEPS = {**CANDIDATE_ALWAYS, **CORE_STEPS,
                   **{name: {"Run viewport browser checks"} for name in BROWSER_JOBS}}
REUSE_STEPS = {**CANDIDATE_ALWAYS,
               **{name: {"Run release-version browser checks"} for name in BROWSER_JOBS}}
DEEP_MAX_AGE_SECONDS = 14 * 24 * 60 * 60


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


def windows_native_changed(before, source):
    # A missing comparison base (e.g. initial push) must not skip validation.
    if not re.fullmatch(r"[0-9a-f]{40}", before) or not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("native scope requires full commit SHAs")
    if subprocess.run(["git", "cat-file", "-e", before + "^{commit}"], cwd=ROOT,
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False).returncode:
        return True
    paths = ("desktop/", "internal/launch/", "internal/platform/", "internal/instance/", "internal/appdirs/",
             "scripts/ci_windows.ps1", "scripts/ci_native.py", "scripts/package_release.py",
             ".github/workflows/validate.yml", "Makefile", "go.mod", "go.sum")
    return any(path in paths or any(prefix.endswith("/") and path.startswith(prefix) for prefix in paths)
               for path in git("diff", "--no-renames", "--name-only", "-z", before, source).split("\0"))


def github_entries(endpoint, field, **query):
    parameters = urlencode({**query, "per_page": 100})
    pages = json.loads(subprocess.check_output([
        "gh", "api", "--paginate", "--slurp", f"{endpoint}?{parameters}",
    ], text=True))
    entries = [entry for page in pages for entry in page[field]]
    if not pages or pages[0]["total_count"] > len(entries):
        raise ValueError("GitHub returned an incomplete candidate history")
    return entries


def skipped_job(job):
    return (job["status"] == "completed" and job["conclusion"] == "skipped"
            and all(step["conclusion"] == "skipped" for step in job["steps"]))


def passed_jobs(jobs, required, optional_skipped=(), *, exact=True):
    by_name = {job["name"]: job for job in jobs}
    if len(jobs) != len(by_name) or not required.keys() <= by_name.keys():
        return False
    if exact and any(name not in optional_skipped or not skipped_job(by_name[name])
                     for name in by_name.keys() - required.keys()):
        return False
    return all(by_name[name]["status"] == "completed" and by_name[name]["conclusion"] == "success"
               and steps <= {step["name"] for step in by_name[name]["steps"] if step["conclusion"] == "success"}
               for name, steps in required.items())


def validation_attempts(actions, run, required):
    for attempt in range(1, run["run_attempt"] + 1):
        jobs = github_entries(f"{actions}/runs/{run['id']}/attempts/{attempt}/jobs", "jobs")
        for job in jobs:
            checked = required.get(job["name"], ())
            for step in job["steps"]:
                if step["name"] in checked and (step["conclusion"] in {"failure", "timed_out"}
                        or step["conclusion"] == "cancelled" and job["conclusion"] == "timed_out"):
                    raise ValueError(f"validation run {run['id']}, attempt {attempt}: {job['name']} / {step['name']} failed; fix and validate a new source commit")
        yield jobs


def source_runs(repo, source, event, **query):
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII) or not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("validation lookup requires OWNER/REPO and a full commit SHA")
    actions = f"repos/{repo}/actions"
    runs = github_entries(f"{actions}/workflows/validate.yml/runs", "workflow_runs",
                          event=event, head_sha=source, **query)
    return actions, [run for run in runs if run["event"] == event and run["head_sha"] == source
                     and (run.get("head_repository") or {}).get("full_name", "").lower() == repo.lower()]


def timestamp(text):
    return datetime.fromisoformat(text).timestamp()


def main_runs(repo, source):
    actions, runs = source_runs(repo, source, "push", branch="main")
    return actions, [run for run in runs if run.get("head_branch") == "main" and run["display_title"] == "Validate main"]


def deep_history(repo, source):
    actions, runs = main_runs(repo, source)
    completed = []
    # An aggregate can fail because a runner never reached the actual test.
    test_steps = {name: steps for name, steps in DEEP_STEPS.items() if name != "Fast CI"}
    test_steps.update(DESKTOP_SHARDS)
    test_steps.update({name: steps for name, steps in CANDIDATE_ALWAYS.items() if name.startswith("Native windows/")})
    for run in runs:
        for jobs in validation_attempts(actions, run, test_steps):
            required = SHARDED_DEEP_STEPS if any(job["name"] in DESKTOP_SHARDS for job in jobs) else DEEP_STEPS
            if (run["status"] == "completed" and run["run_attempt"] == 1 and run["conclusion"] == "success"
                    and passed_jobs(jobs, required, exact=False)):
                completed.append((timestamp(run["updated_at"]), run["id"]))
    return completed


def eligible_deep(history, before):
    return max((run_id for completed, run_id in history
                if before - DEEP_MAX_AGE_SECONDS <= completed <= before), default=None)


def candidate_failure_steps():
    steps = {**CANDIDATE_STEPS, **{name: CANDIDATE_STEPS[name] | REUSE_STEPS[name] for name in BROWSER_JOBS}}
    # Evidence lookup is not a test assertion.
    del steps["Plan candidate validation"]
    return steps


def check_tag_history(repo, source):
    actions, runs = source_runs(repo, source, "push")
    for run in runs:
        if re.fullmatch(r"Publish v[0-9]+\.[0-9]+\.[0-9]+", run["display_title"]):
            # Inspect previous attempts too; rerunning a tag cannot erase a test failure.
            for _ in validation_attempts(actions, run, candidate_failure_steps()):
                pass


def wait_for_runs(repo, runs):
    for run in runs:
        if run["status"] != "completed":
            print(f"Waiting for exact-source CI run {run['id']}", file=sys.stderr, flush=True)
            # The planning job bounds the total wait. Re-read test outcomes
            # afterwards to distinguish infrastructure failures from assertions.
            endpoint = f"repos/{repo}/actions/runs/{run['id']}"
            while True:
                status = subprocess.check_output(["gh", "api", endpoint, "--jq", ".status"], text=True).strip()
                if status == "completed":
                    break
                time.sleep(20)


def plan_tag(repo, version, source):
    require_release_version(version)
    _, mains = main_runs(repo, source)
    wait_for_runs(repo, mains)
    _, candidates = source_runs(repo, source, "workflow_dispatch")
    wait_for_runs(repo, [run for run in candidates if run["display_title"] == f"Release candidate {version}"])
    check_tag_history(repo, source)
    candidate = find_candidate(repo, version, source, required=False)
    deep = None if candidate else eligible_deep(deep_history(repo, source), time.time())
    return candidate, deep


def find_candidate(repo, version, source, *, required=True):
    require_release_version(version)
    actions, runs = source_runs(repo, source, "workflow_dispatch")
    history = deep_history(repo, source)  # Also reject known main failures even on the fallback path.
    ignored = {"Publish tested archives", "Browser smoke", "Fast CI", "Check Windows native scope"}
    failure_steps = candidate_failure_steps()
    eligible = []
    for run in runs:
        title = re.fullmatch(r"Release candidate (v[0-9]+\.[0-9]+\.[0-9]+)", run["display_title"])
        if not title:
            continue
        try:
            build_version(title[1])
        except argparse.ArgumentTypeError:
            continue  # A mistyped version is not a test of this source.
        matching_version = title[1] == version
        run_id, attempts = run["id"], run["run_attempt"]
        if matching_version and run["status"] != "completed":
            raise ValueError(f"candidate run {run_id} is not complete")
        # Do not erase this source's test failures by retrying or renaming the version.
        for jobs in validation_attempts(actions, run, failure_steps):
            if not (matching_version and attempts == 1 and run["status"] == "completed"
                    and run["conclusion"] == "success"):
                continue
            full = passed_jobs(jobs, CANDIDATE_STEPS, ignored)
            reused = (passed_jobs(jobs, REUSE_STEPS, ignored | CORE_STEPS.keys())
                      and eligible_deep(history, timestamp(run["created_at"])))
            if full or reused:
                eligible.append(run_id)
    native_names = sorted(f"native-{target.replace('/', '-')}" for target in TARGETS)
    for run_id in sorted(eligible, reverse=True):
        artifacts = github_entries(f"{actions}/runs/{run_id}/artifacts", "artifacts")
        if sorted(item["name"] for item in artifacts if not item["expired"] and item["name"].startswith("native-")) == native_names:
            return run_id
    if required:
        raise ValueError(f"no complete first-attempt candidate for {version} at {source} with retained native archives")
    return None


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
    # Validate every report before producing any public release assets.
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError("release output directory must be empty")
    for archive, _ in archives:
        shutil.copyfile(archive, output / archive.name)
    checksums = "".join(f"{checksum}  {archive.name}\n" for archive, checksum in sorted(archives, key=lambda item: item[0].name))
    (output / "SHA256SUMS").write_text(checksums, encoding="utf-8")
    return checksums


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", type=build_version, required=True)
    parser.add_argument("--source", required=True)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--candidate", action="store_true", help="Verify candidate archives without a tag")
    modes.add_argument("--find-candidate", metavar="OWNER/REPO", help="Print the promotable GitHub run ID")
    modes.add_argument("--find-deep", metavar="OWNER/REPO", help="Print reusable main run ID, or nothing")
    modes.add_argument("--plan-tag", metavar="OWNER/REPO", help="Wait for reusable release evidence and plan tag validation")
    modes.add_argument("--verify-release-tag", metavar="OWNER/REPO", help="Verify signature and remote identity; print the tag object")
    modes.add_argument("--check-release-history", metavar="OWNER/REPO", help="Reject known exact-source test failures before publishing")
    modes.add_argument("--check-release-lineage", metavar="OWNER/REPO")
    modes.add_argument("--windows-native-changes", metavar="BEFORE")
    parser.add_argument("--tag-object", help="Require the remote signed tag object captured by planning")
    parser.add_argument("--before", help="GitHub creation timestamp for the candidate run")
    parser.add_argument("--check-tag", action="store_true", help="Require an annotated tag pointing at the supplied source")
    parser.add_argument("--artifacts", type=Path, default=ROOT / ".vista/ci/artifacts")
    parser.add_argument("--output", type=Path, default=ROOT / ".vista/ci/release")
    args = parser.parse_args()
    if args.tag_object and not args.verify_release_tag:
        parser.error("--tag-object requires --verify-release-tag")
    if args.check_release_lineage:
        check_release_lineage(args.check_release_lineage, args.version, args.source)
        return
    if args.windows_native_changes:
        print(str(windows_native_changed(args.windows_native_changes, args.source)).lower())
        return
    if args.verify_release_tag:
        print(verify_release_tag(args.version, args.source, args.verify_release_tag, args.tag_object))
        return
    if args.plan_tag:
        candidate, deep = plan_tag(args.plan_tag, args.version, args.source)
        print(f"candidate_run={candidate or ''}\ndeep_run={deep or ''}")
        return
    if args.check_release_history:
        check_tag_history(args.check_release_history, args.source)
        find_candidate(args.check_release_history, args.version, args.source, required=False)
        return
    if args.find_deep:
        if not args.before or args.check_tag:
            parser.error("--find-deep needs --before and does not accept --check-tag")
        require_release_version(args.version)
        run_id = eligible_deep(deep_history(args.find_deep, args.source), timestamp(args.before))
        if run_id is not None:
            print(run_id)
        return
    if args.before:
        parser.error("--before requires --find-deep")
    if args.candidate and args.check_tag:
        parser.error("a candidate runs without a release tag")
    if args.check_tag or not (args.candidate or args.find_candidate):
        check_tag(args.version, args.source)
    if args.find_candidate:
        print(find_candidate(args.find_candidate, args.version, args.source))
    elif not args.check_tag:
        require_release_version(args.version)
        notes = None if args.candidate else git("for-each-ref", "--format=%(contents)", f"refs/tags/{args.version}")
        print(collect(args.version, args.source, args.artifacts, args.output, tag_notes=notes), end="")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from None
