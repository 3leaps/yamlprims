# SPDX-License-Identifier: MIT OR Apache-2.0
"""Regression tests for scripts/crosscheck-jcs.sh provenance and mandatory gate behavior."""

import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class CrosscheckJcsGateTest(unittest.TestCase):
    def test_export_committed_tree_ignores_git_replace_objects(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp) / "repo"
            dest = pathlib.Path(tmp) / "dest"
            repo.mkdir()
            dest.mkdir()
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.name", "fixture"], check=True)
            subprocess.run(
                ["git", "-C", str(repo), "config", "user.email", "fixture@example.invalid"],
                check=True,
            )

            (repo / "data.txt").write_bytes(b"original-pinned-content\n")
            subprocess.run(["git", "-C", str(repo), "add", "data.txt"], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-qm", "orig"], check=True)
            orig_commit = subprocess.run(
                ["git", "--no-replace-objects", "-C", str(repo), "rev-parse", "HEAD"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()

            (repo / "data.txt").write_bytes(b"forged-replacement-content\n")
            subprocess.run(["git", "-C", str(repo), "add", "data.txt"], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-qm", "forged"], check=True)
            forged_commit = subprocess.run(
                ["git", "--no-replace-objects", "-C", str(repo), "rev-parse", "HEAD"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()

            # Replace both the commit and its blob to verify neither ref affects export.
            orig_blob = subprocess.run(
                ["git", "--no-replace-objects", "-C", str(repo), "rev-parse", f"{orig_commit}:data.txt"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            forged_blob = subprocess.run(
                ["git", "--no-replace-objects", "-C", str(repo), "rev-parse", f"{forged_commit}:data.txt"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            subprocess.run(["git", "-C", str(repo), "replace", "-f", orig_blob, forged_blob], check=True)
            subprocess.run(["git", "-C", str(repo), "replace", "-f", orig_commit, forged_commit], check=True)

            subprocess.run(
                [sys.executable, "-I", "-B", str(ROOT / "scripts" / "export-committed-tree.py"), str(repo), orig_commit, str(dest)],
                check=True,
                capture_output=True,
            )
            self.assertEqual((dest / "data.txt").read_bytes(), b"original-pinned-content\n")

    def test_missing_corpus_and_missing_commit_fail_closed_when_required(self):
        script = str(ROOT / "scripts" / "crosscheck-jcs.sh")
        with tempfile.TemporaryDirectory() as tmp:
            missing_dir = str(pathlib.Path(tmp) / "absent-structcorpus")

            # Mandatory mode fails on missing repository.
            env_req = dict(os.environ, STRUCTCORPUS_ROOT=missing_dir, YAMLPRIMS_REQUIRE_JCS_CORPUS="1")
            res_missing_req = subprocess.run(["bash", script], cwd=ROOT, env=env_req, capture_output=True, text=True)
            self.assertNotEqual(res_missing_req.returncode, 0)
            self.assertIn("required structcorpus repository not found", res_missing_req.stderr)

            # Optional standalone mode skips cleanly when not required.
            env_opt = dict(os.environ, STRUCTCORPUS_ROOT=missing_dir)
            env_opt.pop("YAMLPRIMS_REQUIRE_JCS_CORPUS", None)
            res_missing_opt = subprocess.run(["bash", script], cwd=ROOT, env=env_opt, capture_output=True, text=True)
            self.assertEqual(res_missing_opt.returncode, 0)
            self.assertIn("[skip] crosscheck-jcs", res_missing_opt.stdout)

            # Repository present without the pinned commit fails closed in mandatory mode.
            empty_repo = pathlib.Path(tmp) / "empty-corpus"
            empty_repo.mkdir()
            subprocess.run(["git", "init", "-q", str(empty_repo)], check=True)
            env_no_commit = dict(
                os.environ,
                STRUCTCORPUS_ROOT=str(empty_repo),
                YAMLPRIMS_REQUIRE_JCS_CORPUS="1",
            )
            res_no_commit = subprocess.run(["bash", script], cwd=ROOT, env=env_no_commit, capture_output=True, text=True)
            self.assertNotEqual(res_no_commit.returncode, 0)
            self.assertIn("not found in", res_no_commit.stderr)

    def test_makefile_prepush_requires_jcs_corpus(self):
        makefile_text = (ROOT / "Makefile").read_text(encoding="utf-8")
        self.assertIn("crosscheck-jcs-required:", makefile_text)
        self.assertIn("YAMLPRIMS_REQUIRE_JCS_CORPUS=1 bash scripts/crosscheck-jcs.sh", makefile_text)
        # Ensure prepush invokes crosscheck-jcs-required rather than optional crosscheck-jcs.
        prepush_idx = makefile_text.index("prepush:")
        pr_final_idx = makefile_text.index("pr-final:")
        prepush_block = makefile_text[prepush_idx:pr_final_idx]
        self.assertIn("crosscheck-jcs-required", prepush_block)


if __name__ == "__main__":
    unittest.main()
