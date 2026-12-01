import json
from subprocess import CompletedProcess
import unittest
from unittest.mock import patch

from ci_release import CANDIDATE_STEPS, DEEP_STEPS, SHARDED_DEEP_STEPS, REUSE_STEPS, TARGETS, find_candidate, github_entries, plan_tag, verify_release_tag, wait_for_runs, check_release_lineage


class CandidateTests(unittest.TestCase):
    repo = "owner/demo"
    version = "v1.2.3"
    source = "a" * 40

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

    def run_info(self, run_id, **override):
        return {"id": run_id, "event": "workflow_dispatch", "head_sha": self.source,
                "head_repository": {"full_name": self.repo}, "display_title": f"Release candidate {self.version}",
                "run_attempt": 1, "status": "completed", "conclusion": "success",
                "created_at": "2026-11-23T11:00:00Z", "updated_at": "2026-11-23T12:00:00Z", **override}

    def main_run(self, run_id=201, **override):
        return {**self.run_info(run_id), "event": "push", "head_branch": "main",
                "display_title": "Validate main", "updated_at": "2026-11-23T10:00:00Z", **override}

    def jobs(self, required_steps=CANDIDATE_STEPS, *, omit=None, failure=None, skip=None):
        results = []
        for name, required in required_steps.items():
            if name == omit:
                continue
            steps = [{"name": step, "conclusion": "skipped" if skip == step else "success"} for step in required]
            if failure and name == failure[0]:
                steps = [step for step in steps if step["name"] != failure[1]]
                steps.append({"name": failure[1], "conclusion": "failure"})
            results.append({"name": name, "status": "completed", "steps": steps,
                            "conclusion": "failure" if failure and name == failure[0] else "success"})
        return results

    def find(self, runs, *, attempts=None, artifacts=None, deep=()):
        responses = {"workflow_runs": runs,
                     "artifacts": [{"name": "native-" + target.replace("/", "-"), "expired": False}
                                   for target in TARGETS] if artifacts is None else artifacts}

        def gh(endpoint, field, **query):
            self.assertTrue(endpoint.startswith(f"repos/{self.repo}/actions/"))
            if field == "jobs":
                _, run, _, attempt, _ = endpoint.rsplit("/", 4)
                return (attempts or {}).get((int(run), int(attempt)), self.jobs(DEEP_STEPS if int(run) >= 200 else CANDIDATE_STEPS))
            if field == "workflow_runs":
                self.assertTrue(endpoint.endswith("/workflows/validate.yml/runs"))
                if query["event"] in {"push", "schedule"}:
                    self.assertEqual(query, {"event": query["event"], "head_sha": self.source, "branch": "main"})
                    return [run for run in deep if run["event"] == query["event"]]
                self.assertEqual(query, {"event": "workflow_dispatch", "head_sha": self.source})
            return responses[field]

        with patch("ci_release.github_entries", side_effect=gh):
            return find_candidate(self.repo, self.version, self.source)

    def test_complete_first_attempt_for_exact_version_and_commit(self):
        # A later result on another source is not the candidate for this tag.
        self.assertEqual(self.find([self.run_info(102, head_sha="b" * 40), self.run_info(101)]), 101)

    @staticmethod
    def publication_job(**override):
        return {"name": "Publish tested archives", "status": "completed",
                "conclusion": "skipped", "steps": [], **override}

    def test_accepts_skipped_tag_only_publication(self):
        jobs = [*self.jobs(), self.publication_job()]
        self.assertEqual(self.find([self.run_info(101)], attempts={(101, 1): jobs}), 101)

    def test_candidate_allows_only_a_skipped_main_native_scope_job(self):
        run = self.run_info(101)
        scope = self.publication_job(name="Determine validation scope")
        for required, main in ((CANDIDATE_STEPS, []), (REUSE_STEPS, [self.main_run()])):
            jobs = self.jobs(required)
            self.assertEqual(self.find([run], deep=main, attempts={(101, 1): [*jobs, scope]}), 101)
            for unexpected in ({**scope, "conclusion": "success"}, {**scope, "name": "Unexpected scope"}):
                with self.assertRaisesRegex(ValueError, "no complete first-attempt candidate"):
                    self.find([run], deep=main, attempts={(101, 1): [*jobs, unexpected]})

    def test_rejects_unexpected_publication_records(self):
        skipped = self.publication_job()
        for extra in (
            [self.publication_job(conclusion="success")],
            [self.publication_job(status="in_progress", conclusion=None)],
            [self.publication_job(steps=[{"name": "Create release", "conclusion": "success"}])],
            [self.publication_job(name="Unexpected skipped job")],
            [skipped, skipped],
        ):
            with self.subTest(extra=extra), self.assertRaisesRegex(ValueError, "no complete first-attempt candidate"):
                self.find([self.run_info(101)], attempts={(101, 1): [*self.jobs(), *extra]})

    def test_wrong_candidate_identity_is_not_evidence(self):
        for overrides in (
            {"head_sha": "b" * 40}, {"display_title": "Release candidate v1.2.4"},
            {"display_title": "Validate main"}, {"event": "push"},
            {"head_repository": {"full_name": "other/demo"}},
        ):
            with self.subTest(overrides=overrides), self.assertRaisesRegex(ValueError, "no complete first-attempt candidate"):
                self.find([self.run_info(101, **overrides)])

    def test_wait_reads_until_terminal_without_waiting_for_finished_runs(self):
        with (patch("ci_release.subprocess.check_output", side_effect=["in_progress\n", "completed\n"]) as api,
              patch("ci_release.time.sleep") as sleep):
            wait_for_runs(self.repo, [self.main_run(200), self.main_run(201, status="queued")])
            self.assertEqual(api.call_count, 2)
            self.assertTrue(all(call.args[0][2].endswith("/201") for call in api.call_args_list))
            sleep.assert_called_once_with(20)

    def test_tag_plan_waits_then_reuses_a_candidate_or_main(self):
        main = self.main_run(status="in_progress")
        candidate = self.run_info(101, status="queued")
        other = self.run_info(102, display_title="Release candidate v8.0.0", status="queued")
        for candidate_id in (101, None):
            with (patch("ci_release.main_runs", return_value=("actions", [main])),
                  patch("ci_release.source_runs", return_value=("actions", [candidate, other])),
                  patch("ci_release.wait_for_runs") as wait,
                  patch("ci_release.check_tag_history"),
                  patch("ci_release.find_candidate", return_value=candidate_id) as find,
                  patch("ci_release.deep_history", return_value=[(1000, 201)]) as history,
                  patch("ci_release.time.time", return_value=1010)):
                self.assertEqual(plan_tag(self.repo, self.version, self.source),
                                 (101, None) if candidate_id else (None, 201))
                self.assertEqual([call.args for call in wait.call_args_list],
                                 [(self.repo, [main]), (self.repo, [candidate])])
                find.assert_called_once_with(self.repo, self.version, self.source, required=False)
                self.assertEqual(history.call_count, 0 if candidate_id else 1)

    def test_tag_plan_falls_back_without_evidence_but_propagates_failure(self):
        with (patch("ci_release.main_runs", return_value=("actions", [])),
              patch("ci_release.source_runs", return_value=("actions", [])),
              patch("ci_release.check_tag_history"),
              patch("ci_release.deep_history", return_value=[]),
              patch("ci_release.find_candidate", return_value=None) as find):
            self.assertEqual(plan_tag(self.repo, self.version, self.source), (None, None))
            find.side_effect = ValueError("required test failed")
            with self.assertRaisesRegex(ValueError, "required test failed"):
                plan_tag(self.repo, self.version, self.source)

    def test_remote_signed_tag_must_keep_its_planned_object(self):
        tag = "b" * 40
        with (patch("ci_release.check_tag"), patch("ci_release.git", side_effect=[tag, ""]) as git,
              patch("ci_release.subprocess.check_output", return_value=tag+"\n")):
            self.assertEqual(verify_release_tag(self.version, self.source, self.repo, tag), tag)
            self.assertIn("verify-tag", git.call_args.args)
        with (patch("ci_release.check_tag"), patch("ci_release.git", side_effect=[tag, ""]),
              patch("ci_release.subprocess.check_output", return_value="c" * 40)):
            with self.assertRaisesRegex(ValueError, "remote release tag changed"):
                verify_release_tag(self.version, self.source, self.repo, tag)
        with patch("ci_release.check_tag"), patch("ci_release.git", return_value=tag):
            with self.assertRaisesRegex(ValueError, "changed since planning"):
                verify_release_tag(self.version, self.source, self.repo, "c" * 40)

    def test_refuses_incomplete_or_retried_candidates(self):
        for run, jobs in (
            (self.run_info(101), self.jobs(omit="Linux browser mobile-landscape")),
            (self.run_info(101), self.jobs(omit="Verify candidate archives")),
            (self.run_info(101), self.jobs(skip="Run viewport browser checks")),
            (self.run_info(101, run_attempt=2), self.jobs()),
        ):
            with self.subTest(run=run, jobs=len(jobs)), self.assertRaisesRegex(ValueError, "no complete first-attempt candidate"):
                self.find([run], attempts={(101, 1): jobs})
        with self.assertRaisesRegex(ValueError, "is not complete"):
            self.find([self.run_info(101, status="in_progress", conclusion=None)])

    def test_diagnostic_retry_and_new_run_cannot_clear_a_test_failure(self):
        failed = self.jobs(failure=("Linux browser desktop", "Run viewport browser checks"))
        with self.assertRaisesRegex(ValueError, "run 101, attempt 1: Linux browser desktop.*fix and validate"):
            self.find([self.run_info(102), self.run_info(101, run_attempt=2)], attempts={(101, 1): failed})
        old_version = self.run_info(101, display_title="Release candidate v1.2.2", conclusion="failure")
        with self.assertRaisesRegex(ValueError, "fix and validate a new source commit"):
            self.find([self.run_info(102), old_version], attempts={(101, 1): failed})
        typo = self.run_info(101, display_title="Release candidate v01.2.2", conclusion="failure")
        self.assertEqual(self.find([self.run_info(102), typo], attempts={(101, 1): failed}), 102)

    def test_fresh_candidate_can_supersede_infrastructure_failure(self):
        failed = self.jobs(failure=("Native windows/amd64", "Retain native evidence and validation archives"))
        runs = [self.run_info(102), self.run_info(101, conclusion="failure")]
        self.assertEqual(self.find(runs, attempts={(101, 1): failed}), 102)

    def test_expired_or_missing_archives_cannot_be_promoted(self):
        with self.assertRaisesRegex(ValueError, "retained native archives"):
            self.find([self.run_info(101)], artifacts=[{"name": "native-linux-amd64", "expired": True}])

    def test_reuse_requires_exact_completed_main_evidence_and_version_checks(self):
        run = self.run_info(101)
        reuse = self.jobs(REUSE_STEPS)
        main = self.main_run()
        self.assertEqual(self.find([run], deep=[main], attempts={(101, 1): reuse}), 101)
        for wrong in (None, self.main_run(head_sha="b" * 40), self.main_run(head_branch="other"),
                      self.main_run(event="pull_request"), self.main_run(run_attempt=2),
                      self.main_run(status="in_progress"), self.main_run(updated_at="2026-11-01T10:00:00Z"),
                      self.main_run(updated_at="2026-11-23T11:00:01Z"),
                      self.main_run(head_repository={"full_name": "other/demo"})):
            with self.subTest(wrong=wrong), self.assertRaisesRegex(ValueError, "no complete first-attempt candidate"):
                self.find([run], deep=[wrong] if wrong else [], attempts={(101, 1): reuse})
        for attempts in (
            {(101, 1): reuse, (201, 1): self.jobs(DEEP_STEPS, omit="Linux browser mobile-landscape")},
            {(101, 1): self.jobs(REUSE_STEPS, skip="Run release-version browser checks")},
            {(101, 1): [*reuse, *self.jobs({"Go race checks": {"Check Go race safety"}})]},
        ):
            with self.subTest(attempts=list(attempts)), self.assertRaisesRegex(ValueError, "no complete first-attempt candidate"):
                self.find([run], deep=[main], attempts=attempts)

    def test_only_complete_scheduled_or_push_evidence_can_be_reused(self):
        run = self.run_info(101)
        main = self.main_run(event="schedule")
        reuse = self.jobs(REUSE_STEPS)
        self.assertEqual(self.find([run], deep=[main], attempts={(101, 1): reuse}), 101)
        affected = dict(DEEP_STEPS)
        affected["Linux browser desktop"] = {"Run affected viewport browser checks"}
        for jobs in (self.jobs(affected), []):
            with self.assertRaisesRegex(ValueError, "no complete first-attempt candidate"):
                self.find([run], deep=[main], attempts={(101, 1): reuse, (201, 1): jobs})
        failed = self.jobs(affected, failure=("Linux browser desktop", "Run affected viewport browser checks"))
        with self.assertRaisesRegex(ValueError, "Run affected viewport browser checks failed"):
            self.find([run], deep=[self.main_run(conclusion="failure")], attempts={(201, 1): failed})

    def test_sharded_main_evidence_requires_both_desktop_shards(self):
        run = self.run_info(101)
        main = self.main_run()
        reuse = self.jobs(REUSE_STEPS)
        self.assertEqual(self.find([run], deep=[main], attempts={
            (101, 1): reuse, (201, 1): self.jobs(SHARDED_DEEP_STEPS),
        }), 101)
        for shard in (1, 2):
            name = f"Linux browser desktop-{shard}"
            missing = self.jobs(SHARDED_DEEP_STEPS, omit=name)
            with self.assertRaisesRegex(ValueError, "no complete first-attempt candidate"):
                self.find([run], deep=[main], attempts={(101, 1): reuse, (201, 1): missing})
            failed = self.jobs(SHARDED_DEEP_STEPS, failure=(name, "Run viewport browser checks"))
            with self.assertRaisesRegex(ValueError, name + " / Run viewport browser checks failed"):
                self.find([run], deep=[self.main_run(run_attempt=2)], attempts={(201, 1): failed})

    def test_main_assertion_failure_blocks_even_full_fallback_and_later_green(self):
        failed = self.jobs(DEEP_STEPS, failure=("Linux browser desktop", "Run viewport browser checks"))
        with self.assertRaisesRegex(ValueError, "validation run 201, attempt 1.*fix and validate"):
            self.find([self.run_info(101)], deep=[self.main_run(202), self.main_run(run_attempt=2)],
                      attempts={(201, 1): failed})

    def test_main_infrastructure_does_not_poison_full_candidate(self):
        main = self.main_run(conclusion="failure")
        jobs = self.jobs(DEEP_STEPS, skip="Run viewport browser checks",
                         failure=("Fast CI", "Require fast code and browser checks"))
        self.assertEqual(self.find([self.run_info(101)], deep=[main], attempts={(201, 1): jobs}), 101)

    def test_lookup_requires_complete_paginated_evidence(self):
        with patch("ci_release.subprocess.check_output", return_value='[{"total_count":2,"jobs":[{}]}]'):
            with self.assertRaisesRegex(ValueError, "incomplete candidate history"):
                github_entries("repos/owner/demo/actions/runs/101/attempts/1/jobs", "jobs")
