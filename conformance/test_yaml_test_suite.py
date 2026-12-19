# SPDX-License-Identifier: MIT OR Apache-2.0
"""Unit tests for conformance/scripts/yaml_test_suite.py fail-closed grading."""

import copy
import json
import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "conformance" / "scripts"))

import yaml_test_suite as yts  # noqa: E402


def _ok_doc(root: dict) -> str:
    return json.dumps({"documents": [{"root": root}]})


def _err_doc(kind: str) -> str:
    return json.dumps({"error": {"kind": kind, "detail": {}}})


def _make_fixture():
    cases = {
        "OK01": {"in.yaml": b"a: 1\n", "in.json": b'{"a": 1}\n'},
        "OK02": {"in.yaml": b"~:\n"},
        "DIFF1": {"in.yaml": b"- |+\n   ", "in.json": b'["\\n"]\n'},
        "REF1": {"in.yaml": b"a: 1\na: 2\n"},
        "INV1": {"in.yaml": b"[1, 2\n", "error": b""},
    }
    pin = {
        "schema_version": "yaml-test-suite-pin/1",
        "suite": {"tag": "test", "commit": "00000000", "archive_sha256": "0" * 64},
        "counts": {
            "total": 5,
            "valid": 4,
            "valid_with_json": 2,
            "valid_without_json": 2,
            "invalid": 1,
        },
        "known_differences": [
            {
                "case_id": "DIFF1",
                "category": "value_difference",
                "engines": ["rust", "go"],
                "spec_section": "spec-v1.9 §7.2",
                "direction": "test diff",
                "suite_value": [["\n"]],
                "yamlprims_value": [[""]],
            },
            {
                "case_id": "REF1",
                "category": "valid_refused",
                "engines": ["rust", "go"],
                "spec_section": "spec-v1.9 §5.2",
                "direction": "test refusal",
                "expected_error_kind": "duplicate_key",
            },
        ],
    }
    wires = {
        "OK01": _ok_doc(
            {
                "kind": "mapping",
                "entries": [
                    {"key": {"kind": "string", "value": "a"}, "value": {"kind": "int", "value": "1"}}
                ],
            }
        ),
        "OK02": _ok_doc({"kind": "null"}),
        "DIFF1": _ok_doc({"kind": "sequence", "items": [{"kind": "string", "value": ""}]}),
        "REF1": _err_doc("duplicate_key"),
        "INV1": _err_doc("syntax"),
    }
    return cases, pin, {"rust": dict(wires), "go": dict(wires)}


class YamlTestSuiteGradingTest(unittest.TestCase):
    def test_committed_pin_is_well_formed(self):
        pin = yts.load_pin(ROOT / "conformance" / "pins" / "yaml-test-suite-2022-01-17.json")
        self.assertEqual(pin["suite"]["tag"], "data-2022-01-17")
        self.assertEqual(pin["suite"]["commit"], "6e6c296ae9c9d2d5c4134b4b64d01b29ac19ff6f")
        self.assertEqual(pin["counts"]["total"], 402)
        ids = {d["case_id"] for d in pin["known_differences"]}
        self.assertEqual(ids, {"JEF9/02", "L24T/01", "2JQS", "X38W"})

    def test_exact_match_passes(self):
        cases, pin, engines = _make_fixture()
        report, errors = yts.grade_suite(cases, engines, pin)
        self.assertEqual(errors, [])
        self.assertEqual(report["parity_mismatches"], 0)

    def test_new_value_difference_fails(self):
        cases, pin, engines = _make_fixture()
        wrong = _ok_doc(
            {
                "kind": "mapping",
                "entries": [
                    {"key": {"kind": "string", "value": "a"}, "value": {"kind": "int", "value": "2"}}
                ],
            }
        )
        engines["rust"]["OK01"] = wrong
        engines["go"]["OK01"] = wrong
        _, errors = yts.grade_suite(cases, engines, pin)
        self.assertTrue(any("unexpected value difference on OK01" in e for e in errors), errors)

    def test_disappeared_value_difference_fails(self):
        cases, pin, engines = _make_fixture()
        fixed = _ok_doc({"kind": "sequence", "items": [{"kind": "string", "value": "\n"}]})
        engines["rust"]["DIFF1"] = fixed
        engines["go"]["DIFF1"] = fixed
        _, errors = yts.grade_suite(cases, engines, pin)
        self.assertTrue(any("listed value difference DIFF1 disappeared" in e for e in errors), errors)

    def test_new_valid_refusal_fails(self):
        cases, pin, engines = _make_fixture()
        err = _err_doc("syntax")
        engines["rust"]["OK02"] = err
        engines["go"]["OK02"] = err
        _, errors = yts.grade_suite(cases, engines, pin)
        self.assertTrue(any("unexpected valid refusal on OK02" in e for e in errors), errors)

    def test_disappeared_valid_refusal_fails(self):
        cases, pin, engines = _make_fixture()
        ok = _ok_doc({"kind": "null"})
        engines["rust"]["REF1"] = ok
        engines["go"]["REF1"] = ok
        _, errors = yts.grade_suite(cases, engines, pin)
        self.assertTrue(any("listed valid refusal REF1 disappeared" in e for e in errors), errors)

    def test_invalid_accepted_fails(self):
        cases, pin, engines = _make_fixture()
        ok = _ok_doc({"kind": "null"})
        engines["rust"]["INV1"] = ok
        engines["go"]["INV1"] = ok
        _, errors = yts.grade_suite(cases, engines, pin)
        self.assertTrue(any("accepted 1 invalid case" in e for e in errors), errors)

    def test_engine_parity_mismatch_fails(self):
        cases, pin, engines = _make_fixture()
        engines["go"]["OK02"] = _ok_doc({"kind": "bool", "value": True})
        _, errors = yts.grade_suite(cases, engines, pin)
        self.assertTrue(any("wire parity mismatch on OK02" in e for e in errors), errors)

    def test_count_mismatch_fails(self):
        cases, pin, engines = _make_fixture()
        pin2 = copy.deepcopy(pin)
        pin2["counts"]["total"] = 999
        _, errors = yts.grade_suite(cases, engines, pin2)
        self.assertTrue(any("suite count mismatch for total" in e for e in errors), errors)

    def test_run_driver_uses_as_key_merge_policy(self):
        captured = {}

        class _FakeProc:
            returncode = 0
            stderr = ""

            def __init__(self, payload):
                captured["payload"] = payload
                rows = [json.loads(line) for line in payload.splitlines() if line.strip()]
                self.stdout = "\n".join(
                    json.dumps({"id": r["id"], "wire": _ok_doc({"kind": "null"})}) for r in rows
                ) + "\n"

        orig_run = yts.subprocess.run
        try:
            yts.subprocess.run = lambda cmd, input, text, capture_output: _FakeProc(input)
            yts.run_driver(["fake-driver"], {"MERGE1": {"in.yaml": b"<<: 1\n"}})
        finally:
            yts.subprocess.run = orig_run

        rec = json.loads(captured["payload"].strip())
        self.assertEqual(rec["merge"], "as-key")

    def test_incomplete_pin_entries_rejected(self):
        cases, pin, engines = _make_fixture()
        pin_no_kind = copy.deepcopy(pin)
        del pin_no_kind["known_differences"][1]["expected_error_kind"]
        with self.assertRaisesRegex(ValueError, "missing expected_error_kind"):
            yts.grade_suite(cases, engines, pin_no_kind)

        pin_no_val = copy.deepcopy(pin)
        del pin_no_val["known_differences"][0]["yamlprims_value"]
        with self.assertRaisesRegex(ValueError, "must define suite_value and yamlprims_value"):
            yts.grade_suite(cases, engines, pin_no_val)


if __name__ == "__main__":
    unittest.main()
