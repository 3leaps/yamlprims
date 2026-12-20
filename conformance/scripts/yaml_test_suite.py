#!/usr/bin/env python3
# SPDX-License-Identifier: MIT OR Apache-2.0
"""Run and grade yamlprims engines against the pinned yaml-test-suite snapshot.

Reads suite files as raw bytes (never text-mode newline translation) from a
SHA-256-verified archive or an explicit local directory, executes each engine
driver via `--crosscheck-jsonl`, verifies byte-for-byte wire parity across
engines, and fails closed if the observed set of differences or refusals
differs from the committed pin file in either direction (new or disappeared).
"""

import argparse
import hashlib
import json
import math
import pathlib
import struct
import subprocess
import sys
import tarfile
import tempfile
import urllib.request


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def validate_pin(doc: dict, source: str = "pin") -> dict:
    if doc.get("schema_version") != "yaml-test-suite-pin/1":
        raise ValueError(f"{source}: unsupported schema_version {doc.get('schema_version')!r}")
    for key in ("suite", "counts", "known_differences"):
        if key not in doc:
            raise ValueError(f"{source}: missing {key!r}")
    if not isinstance(doc["known_differences"], list):
        raise ValueError(f"{source}: known_differences must be a list")
    for idx, entry in enumerate(doc["known_differences"]):
        if not isinstance(entry, dict):
            raise ValueError(f"{source}: known_differences[{idx}] must be an object")
        cid = entry.get("case_id")
        cat = entry.get("category")
        if not isinstance(cid, str) or not cid:
            raise ValueError(f"{source}: known_differences[{idx}] missing case_id")
        if cat == "valid_refused":
            kind = entry.get("expected_error_kind")
            if not isinstance(kind, str) or not kind:
                raise ValueError(
                    f"{source}: known_differences[{idx}] ({cid}) missing expected_error_kind"
                )
        elif cat == "value_difference":
            if "suite_value" not in entry or "yamlprims_value" not in entry:
                raise ValueError(
                    f"{source}: known_differences[{idx}] ({cid}) must define suite_value and yamlprims_value"
                )
        else:
            raise ValueError(f"{source}: known_differences[{idx}] ({cid}) unknown category {cat!r}")
    return doc


def load_pin(pin_path: pathlib.Path) -> dict:
    doc = json.loads(pin_path.read_text(encoding="utf-8"))
    return validate_pin(doc, str(pin_path))


def load_cases_from_archive(archive_path: pathlib.Path, expected_sha256: str) -> dict[str, dict[str, bytes]]:
    actual_sha = sha256_file(archive_path)
    if actual_sha != expected_sha256:
        raise ValueError(
            f"archive SHA-256 mismatch for {archive_path}: got {actual_sha}, expected {expected_sha256}"
        )
    cases: dict[str, dict[str, bytes]] = {}
    with tarfile.open(archive_path, "r:gz") as tf:
        members = [m for m in tf.getmembers() if m.isfile()]
        in_yamls = [m.name for m in members if m.name.endswith("/in.yaml")]
        if not in_yamls:
            raise ValueError(f"{archive_path}: no in.yaml entries found")
        prefix = in_yamls[0].split("/", 1)[0] + "/"
        for m in members:
            if not m.name.startswith(prefix):
                continue
            rel = m.name[len(prefix):]
            parts = rel.split("/")
            if len(parts) == 2 and parts[1] in ("in.yaml", "in.json", "error", "==="):
                cid, fname = parts[0], parts[1]
            elif len(parts) == 3 and parts[2] in ("in.yaml", "in.json", "error", "==="):
                cid, fname = f"{parts[0]}/{parts[1]}", parts[2]
            else:
                continue
            fh = tf.extractfile(m)
            if fh is None:
                continue
            cases.setdefault(cid, {})[fname] = fh.read()
    return {k: v for k, v in sorted(cases.items()) if "in.yaml" in v}


def load_cases_from_dir(suite_dir: pathlib.Path) -> dict[str, dict[str, bytes]]:
    cases: dict[str, dict[str, bytes]] = {}
    for in_yaml in sorted(suite_dir.rglob("in.yaml")):
        rel = in_yaml.relative_to(suite_dir).parts
        if len(rel) not in (2, 3):
            continue
        cid = "/".join(rel[:-1])
        case_dir = in_yaml.parent
        entry: dict[str, bytes] = {}
        for fname in ("in.yaml", "in.json", "error", "==="):
            fpath = case_dir / fname
            if fpath.is_file():
                entry[fname] = fpath.read_bytes()
        cases[cid] = entry
    return dict(sorted(cases.items()))


def download_archive(url: str, dest: pathlib.Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "yamlprims-yaml-test-suite-check"})
    with urllib.request.urlopen(req, timeout=60) as resp, dest.open("wb") as out:
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            out.write(chunk)


def wire_to_py(node: dict):
    k = node["kind"]
    if k == "null":
        return None
    if k == "bool":
        return node["value"]
    if k == "int":
        return int(node["value"])
    if k == "float":
        if "bits" in node:
            return struct.unpack(">d", bytes.fromhex(node["bits"]))[0]
        return float(node["value"])
    if k == "string":
        return node["value"]
    if k == "sequence":
        return [wire_to_py(item) for item in node["items"]]
    if k == "mapping":
        out = {}
        for entry in node["entries"]:
            key = wire_to_py(entry["key"])
            if not isinstance(key, str):
                raise TypeError(f"non-string mapping key: {type(key).__name__}")
            out[key] = wire_to_py(entry["value"])
        return out
    if k == "tagged":
        return wire_to_py(node["value"])
    raise ValueError(f"unknown wire node kind: {k!r}")


def parse_in_json(raw: bytes) -> list:
    text = raw.decode("utf-8")
    dec = json.JSONDecoder()
    idx = 0
    docs = []
    n = len(text)
    while idx < n:
        while idx < n and text[idx] in " \t\r\n":
            idx += 1
        if idx >= n:
            break
        val, idx = dec.raw_decode(text, idx)
        docs.append(val)
    return docs


def json_values_equal(a, b) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if isinstance(a, float) and math.isnan(a):
            return isinstance(b, float) and math.isnan(b)
        return a == b
    if type(a) is not type(b):
        return False
    if isinstance(a, list):
        return len(a) == len(b) and all(json_values_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        return set(a.keys()) == set(b.keys()) and all(json_values_equal(a[k], b[k]) for k in a)
    return a == b


def run_driver(driver_cmd: list[str], cases: dict[str, dict[str, bytes]]) -> dict[str, str]:
    records = [
        {
            "id": cid,
            "input_hex": files["in.yaml"].hex(),
            "single": False,
            "merge": "as-key",
            "unknown_tags": "preserve",
            "check_plain": False,
        }
        for cid, files in cases.items()
    ]
    payload = "\n".join(json.dumps(r) for r in records) + "\n"
    proc = subprocess.run(driver_cmd, input=payload, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"driver {driver_cmd!r} exited {proc.returncode}: {proc.stderr.strip()}")
    out: dict[str, str] = {}
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        out[row["id"]] = row["wire"]
    if len(out) != len(cases):
        raise RuntimeError(f"driver {driver_cmd!r} returned {len(out)} rows, expected {len(cases)}")
    return out


def grade_suite(
    cases: dict[str, dict[str, bytes]],
    engine_wires: dict[str, dict[str, str]],
    pin: dict,
) -> tuple[dict, list[str]]:
    errors: list[str] = []
    validate_pin(pin)
    counts = pin["counts"]

    valid_ids = [cid for cid, f in cases.items() if "error" not in f]
    invalid_ids = [cid for cid, f in cases.items() if "error" in f]
    valid_with_json = [cid for cid in valid_ids if "in.json" in cases[cid]]
    valid_without_json = [cid for cid in valid_ids if "in.json" not in cases[cid]]

    actual_counts = {
        "total": len(cases),
        "valid": len(valid_ids),
        "valid_with_json": len(valid_with_json),
        "valid_without_json": len(valid_without_json),
        "invalid": len(invalid_ids),
    }
    for k, want in counts.items():
        if actual_counts.get(k) != want:
            errors.append(f"suite count mismatch for {k}: got {actual_counts.get(k)}, expected {want}")

    engine_names = list(engine_wires.keys())
    if not engine_names:
        errors.append("no engine outputs provided")
        return {"counts": actual_counts, "engines": {}}, errors

    # Cross-engine byte-for-byte wire parity.
    ref_engine = engine_names[0]
    ref_wires = engine_wires[ref_engine]
    parity_mismatches = 0
    for eng in engine_names[1:]:
        wires = engine_wires[eng]
        for cid in cases:
            if ref_wires.get(cid) != wires.get(cid):
                parity_mismatches += 1
                if parity_mismatches <= 10:
                    errors.append(f"wire parity mismatch on {cid}: {ref_engine} != {eng}")
    if parity_mismatches > 10:
        errors.append(f"... and {parity_mismatches - 10} more wire parity mismatches")

    known_by_engine: dict[str, dict[str, dict]] = {eng: {} for eng in engine_names}
    for entry in pin["known_differences"]:
        cid = entry["case_id"]
        for eng in entry.get("engines", []):
            if eng in known_by_engine:
                known_by_engine[eng][cid] = entry

    engine_summaries: dict[str, dict] = {}
    for eng in engine_names:
        wires = engine_wires[eng]
        known = known_by_engine[eng]
        known_refusals = {cid: e for cid, e in known.items() if e["category"] == "valid_refused"}
        known_value_diffs = {cid: e for cid, e in known.items() if e["category"] == "value_difference"}

        obs_invalid_refused = 0
        obs_invalid_accepted: list[str] = []
        obs_valid_refused: dict[str, str] = {}
        obs_valid_json_eq = 0
        obs_valid_json_diff: dict[str, tuple] = {}
        obs_valid_no_json_ok = 0

        for cid, files in cases.items():
            wire_doc = json.loads(wires[cid])
            is_err = "error" in wire_doc
            if "error" in files:
                if is_err:
                    obs_invalid_refused += 1
                else:
                    obs_invalid_accepted.append(cid)
            else:
                if is_err:
                    obs_valid_refused[cid] = wire_doc["error"]["kind"]
                elif "in.json" in files:
                    want_docs = parse_in_json(files["in.json"])
                    got_docs = [wire_to_py(d["root"]) for d in wire_doc["documents"]]
                    if len(got_docs) == len(want_docs) and all(
                        json_values_equal(g, w) for g, w in zip(got_docs, want_docs)
                    ):
                        obs_valid_json_eq += 1
                    else:
                        obs_valid_json_diff[cid] = (want_docs, got_docs)
                else:
                    obs_valid_no_json_ok += 1

        if obs_invalid_accepted:
            errors.append(f"{eng}: accepted {len(obs_invalid_accepted)} invalid case(s): {obs_invalid_accepted[:10]}")

        # Fail closed in BOTH directions for valid refusals.
        obs_refusal_ids = set(obs_valid_refused.keys())
        want_refusal_ids = set(known_refusals.keys())
        for cid in sorted(obs_refusal_ids - want_refusal_ids):
            errors.append(f"{eng}: unexpected valid refusal on {cid} (kind={obs_valid_refused[cid]})")
        for cid in sorted(want_refusal_ids - obs_refusal_ids):
            errors.append(f"{eng}: listed valid refusal {cid} disappeared (update pin if intentional)")
        for cid in sorted(obs_refusal_ids & want_refusal_ids):
            want_kind = known_refusals[cid].get("expected_error_kind")
            if want_kind and obs_valid_refused[cid] != want_kind:
                errors.append(
                    f"{eng}: refusal kind mismatch on {cid}: got {obs_valid_refused[cid]!r}, expected {want_kind!r}"
                )

        # Fail closed in BOTH directions for value differences.
        obs_diff_ids = set(obs_valid_json_diff.keys())
        want_diff_ids = set(known_value_diffs.keys())
        for cid in sorted(obs_diff_ids - want_diff_ids):
            want_v, got_v = obs_valid_json_diff[cid]
            errors.append(f"{eng}: unexpected value difference on {cid}: suite={want_v!r} got={got_v!r}")
        for cid in sorted(want_diff_ids - obs_diff_ids):
            errors.append(f"{eng}: listed value difference {cid} disappeared (update pin if intentional)")
        for cid in sorted(obs_diff_ids & want_diff_ids):
            want_v, got_v = obs_valid_json_diff[cid]
            pin_suite = known_value_diffs[cid].get("suite_value")
            pin_yp = known_value_diffs[cid].get("yamlprims_value")
            if pin_suite is not None and not json_values_equal(want_v, pin_suite):
                errors.append(f"{eng}: suite value changed on {cid}: got {want_v!r}, pin {pin_suite!r}")
            if pin_yp is not None and not json_values_equal(got_v, pin_yp):
                errors.append(f"{eng}: yamlprims value changed on {cid}: got {got_v!r}, pin {pin_yp!r}")

        engine_summaries[eng] = {
            "valid_accepted_equal_json": obs_valid_json_eq,
            "valid_accepted_no_json": obs_valid_no_json_ok,
            "valid_accepted_diff_value": sorted(obs_diff_ids),
            "valid_refused": sorted(obs_refusal_ids),
            "invalid_refused": obs_invalid_refused,
            "invalid_accepted": sorted(obs_invalid_accepted),
        }

    report = {
        "suite": {
            "tag": pin["suite"]["tag"],
            "commit": pin["suite"]["commit"],
        },
        "counts": actual_counts,
        "parity_mismatches": parity_mismatches,
        "engines": engine_summaries,
    }
    return report, errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Grade yamlprims engines against pinned yaml-test-suite.")
    parser.add_argument("--pin", required=True, type=pathlib.Path, help="Path to yaml-test-suite pin JSON")
    src = parser.add_mutually_exclusive_group()
    src.add_argument("--archive", type=pathlib.Path, help="Path to local yaml-test-suite .tar.gz archive")
    src.add_argument("--dir", type=pathlib.Path, help="Path to extracted yaml-test-suite directory")
    parser.add_argument("--rust-driver", type=pathlib.Path, help="Path to Rust structcorpus example binary")
    parser.add_argument("--go-driver", type=pathlib.Path, help="Path to Go structcorpus-driver binary")
    parser.add_argument("--ts-driver", type=pathlib.Path, help="Path to Node native TypeScript crosscheck driver (.mjs)")
    parser.add_argument("--json-out", type=pathlib.Path, help="Optional path to write JSON summary report")
    args = parser.parse_args(argv)

    pin = load_pin(args.pin)
    suite = pin["suite"]

    if args.dir is not None:
        cases = load_cases_from_dir(args.dir)
    elif args.archive is not None:
        cases = load_cases_from_archive(args.archive, suite["archive_sha256"])
    else:
        with tempfile.TemporaryDirectory(prefix="yaml-test-suite-") as td:
            archive_path = pathlib.Path(td) / f"yaml-test-suite-{suite['commit'][:8]}.tar.gz"
            download_archive(suite["archive_url"], archive_path)
            cases = load_cases_from_archive(archive_path, suite["archive_sha256"])

    engine_wires: dict[str, dict[str, str]] = {}
    if args.rust_driver is not None:
        engine_wires["rust"] = run_driver([str(args.rust_driver), "--crosscheck-jsonl"], cases)
    if args.go_driver is not None:
        engine_wires["go"] = run_driver([str(args.go_driver), "--crosscheck-jsonl"], cases)
    if args.ts_driver is not None:
        engine_wires["typescript"] = run_driver(["node", str(args.ts_driver)], cases)

    report, errors = grade_suite(cases, engine_wires, pin)
    if args.json_out is not None:
        args.json_out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    if errors:
        for e in errors:
            print(f"FAIL: {e}", file=sys.stderr)
        return 1

    c = report["counts"]
    print(
        f"yaml-test-suite PASS ({suite['tag']} @ {suite['commit'][:8]}): "
        f"{c['total']} cases ({c['valid']} valid, {c['invalid']} invalid), "
        f"engines={','.join(engine_wires.keys())}, parity_mismatches=0"
    )
    for eng, s in report["engines"].items():
        print(
            f"  {eng}: valid_equal_json={s['valid_accepted_equal_json']} "
            f"valid_no_json={s['valid_accepted_no_json']} "
            f"valid_diff={len(s['valid_accepted_diff_value'])} ({','.join(s['valid_accepted_diff_value'])}) "
            f"valid_refused={len(s['valid_refused'])} ({','.join(s['valid_refused'])}) "
            f"invalid_refused={s['invalid_refused']} invalid_accepted={len(s['invalid_accepted'])}"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
