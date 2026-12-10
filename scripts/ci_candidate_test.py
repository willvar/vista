import json
from subprocess import CompletedProcess
import unittest
from unittest.mock import patch

from ci_release import ASSERTION_STEPS, CANDIDATE_STEPS, check_release_lineage, check_tested_run, validation_attempts


class CandidateTests(unittest.TestCase):
    repo, source = "owner/repo", "a" * 40

    def test_release_lineage_checks_published_numeric_baseline(self):
        published = lambda tag, **kwargs: {"tag_name": tag, "draft": False, "prerelease": False,
                                            "published_at": "2026-01-01T00:00:00Z", **kwargs}
        pages = json.dumps([[published("v0.3.9"), published("v0.4.0", draft=True)],
                            [published("v0.3.10"), published("v1.0.0", prerelease=True)]])
        for code in (0, 1):
            with (patch("ci_release.subprocess.check_output", side_effect=[pages, "object"]),
                  patch("ci_release.git", side_effect=["object", "previous", "fix Windows logs"]) as git,
                  patch("ci_release.subprocess.run", return_value=CompletedProcess([], code)) as run):
                if code:
                    with self.assertRaisesRegex(ValueError, "merge it before release"):
                        check_release_lineage(self.repo, "v0.3.11", self.source)
                else:
                    check_release_lineage(self.repo, "v0.3.11", self.source)
                self.assertEqual(git.call_args_list[0].args, ("rev-parse", "refs/tags/v0.3.10"))
                self.assertEqual(run.call_args.args[0], ["git", "merge-base", "--is-ancestor", "previous", self.source])

    def result(self, name, steps, conclusion="success"):
        return {"name": name, "status": "completed", "conclusion": conclusion,
                "steps": [{"name": step, "conclusion": "success" if conclusion == "success" else "failure"} for step in steps]}

    def run_checks(self, attempts, sha="a" * 40):
        metadata = {"id": 78, "head_sha": sha, "event": "workflow_dispatch", "run_attempt": len(attempts),
                    "path": ".github/workflows/validate.yml"}
        with patch("ci_release.subprocess.check_output", return_value=json.dumps(metadata)),              patch("ci_release.github_entries", side_effect=attempts):
            check_tested_run("owner/repo", "a" * 40, "78")

    def test_requires_exact_source_and_complete_job_steps(self):
        checks = [self.result(job, steps) for job, steps in CANDIDATE_STEPS.items()]
        self.run_checks([checks])
        with self.assertRaisesRegex(ValueError, "requested source"):
            self.run_checks([checks], "b" * 40)
        for removed in ("Go race checks", "Linux browser desktop-2", "Native windows/amd64", "Native darwin/amd64",
                        "Native darwin/arm64", "Android preview", "iOS preview"):
            with self.subTest(removed=removed), self.assertRaisesRegex(ValueError, "incomplete"):
                self.run_checks([[j for j in checks if j["name"] != removed]])

    def test_shared_apple_runner_requires_every_ios_check_and_preserves_its_first_failure(self):
        ios = CANDIDATE_STEPS['iOS preview']
        mac = 'Native darwin/arm64'
        others = [self.result(name, steps) for name, steps in CANDIDATE_STEPS.items()
                  if name not in ('iOS preview', mac)]
        self.run_checks([[*others, self.result(mac, ios)]])
        for missing in ios:
            with self.subTest(missing=missing), self.assertRaisesRegex(ValueError, 'iOS preview'):
                self.run_checks([[*others, self.result(mac, ios - {missing})]])
        first = self.result(mac, ['Build and run Vista in iOS Simulator'], 'failure')
        with self.assertRaisesRegex(ValueError, 'new source commit'):
            self.run_checks([[first], [*others, self.result(mac, ios)]])

    def test_browser_verdict_uses_report_not_stale_step_metadata(self):
        checks = [self.result(job, steps) for job, steps in CANDIDATE_STEPS.items()]
        browser = next(j for j in checks if j["name"] == "Linux browser mobile-landscape")
        browser["steps"] = [{"name": "Run required viewport checks", "conclusion": None, "started_at": "time"}]
        self.run_checks([checks])  # certify() still requires the separate matching report.
        core = next(j for j in checks if j["name"] == "Go race checks")
        core["steps"] = []
        with self.assertRaisesRegex(ValueError, "Go race checks"):
            self.run_checks([checks])

    def test_infrastructure_can_be_filled_once_without_replaying_other_jobs(self):
        missing = "Native linux/amd64"
        checks = [self.result(job, steps) for job, steps in CANDIDATE_STEPS.items() if job != missing]
        setup = self.result(missing, ["Require native desktop preflight and execution"], "failure")
        desktop = self.result(missing, CANDIDATE_STEPS[missing])
        self.run_checks([[setup, *checks], [desktop]])
        assertion = self.result(missing, ["Reject failed native assertions"], "failure")
        with self.assertRaisesRegex(ValueError, "new source commit"):
            self.run_checks([[assertion, *checks], [desktop]])

    def test_existing_required_failures_cannot_be_relabelled_green(self):
        name = "Linux browser desktop-1"
        failure = self.result(name, ["Run required viewport checks"], "failure")
        with patch("ci_release.github_entries", return_value=[failure]):
            with self.assertRaisesRegex(ValueError, "attempt 1"):
                list(validation_attempts("actions", {"id": 75, "run_attempt": 1}, ASSERTION_STEPS))

    def test_lost_status_after_browsers_start_cannot_be_treated_as_preflight(self):
        name = "Linux browser desktop-1"
        failed = self.result(name, ["Run required viewport checks"], "failure")
        failed["steps"][0].update(conclusion=None, started_at="2026-12-02T19:25:16Z")
        with patch("ci_release.github_entries", return_value=[failed]):
            with self.assertRaisesRegex(ValueError, "lost results after starting"):
                list(validation_attempts("actions", {"id": 75, "run_attempt": 1}, ASSERTION_STEPS))
