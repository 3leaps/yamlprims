#!/usr/bin/env bash
# Differential parity gate between the Rust reference implementation
# (crates/yamlprims) and the pure-Go twin (github.com/3leaps/yamlprims/yaml).
#
# Verifies byte-for-byte identity of:
#   1. yamlprims-value/1 wire output (Encode / EncodeError)
#   2. spec-v1.4 §11.4 wire round-trip (Rust wire -> Go DecodeWire -> Go Encode)
#   3. plain JSON output (EncodePlain)
# across conformance/vectors/cases.jsonl and structcorpus (when present; YAML records,
# located through manifests/formats.json when the checkout has the format registry).
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

tmp=$(mktemp -d "${TMPDIR:-/tmp}/yamlprims-crosscheck.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

cargo build --locked -p yamlprims --example structcorpus >/dev/null
rust_driver="${CARGO_TARGET_DIR:-$root/target}/debug/examples/structcorpus"
go_driver="$tmp/structcorpus-driver-go"
CGO_ENABLED=0 go build -o "$go_driver" ./cmd/structcorpus-driver

python=${PYTHON:-python3}
corpus_root="${STRUCTCORPUS_ROOT:-$root/../structcorpus}"

"$python" - "$root" "$tmp" "$rust_driver" "$go_driver" "$corpus_root" <<'PY'
import json
import os
import subprocess
import sys
from pathlib import Path


def structcorpus_layout(src):
    """YAML inventory paths of a structcorpus source: (cases, profiles, span_conventions, registry).

    With manifests/formats.json the registry must be formats/v1 with a yaml entry, and its
    cases, profiles and span_conventions paths are used (relative, no empty, . or ..
    segments, resolving inside src); any problem raises ValueError. Without the registry, the
    legacy single-format paths. The same function is in every conformance script that reads
    a source checkout; keep the copies identical.
    """
    reg = src / "manifests/formats.json"
    try:
        reg.lstat()
    except FileNotFoundError:
        return src / "manifests/cases.jsonl", src / "manifests/profiles", src / "manifests/span-conventions", False
    except OSError as e:
        raise ValueError(f"{reg}: {e}") from None
    try:
        doc = json.loads(reg.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise ValueError(f"{reg}: {e}") from None
    version = doc.get("schema_version") if isinstance(doc, dict) else None
    if version != "formats/v1":
        raise ValueError(f"{reg}: unsupported schema_version {json.dumps(version)}")
    formats = doc.get("formats")
    entry = formats.get("yaml") if isinstance(formats, dict) else None
    if not isinstance(entry, dict):
        raise ValueError(f"{reg}: no yaml format entry")
    root = src.resolve()
    out = []
    for key in ("cases", "profiles", "span_conventions"):
        rel = entry.get(key)
        if not isinstance(rel, str):
            raise ValueError(f"{reg}: yaml.{key} is missing or not a string")
        if not rel or rel.startswith("/") or "\\" in rel or ":" in rel or any(p in ("", ".", "..") for p in rel.split("/")):
            raise ValueError(f"{reg}: yaml.{key}: {rel!r} is not a normalized repository-relative path")
        p = src / rel
        if p.exists() and root not in p.resolve().parents:
            raise ValueError(f"{reg}: yaml.{key}: {rel} resolves outside the source directory")
        out.append(p)
    return out[0], out[1], out[2], True


def yaml_record(c, registry):
    """True for a `"format": "yaml"` case record, False for another format. A record without
    format is run from a legacy source and raises ValueError from a registry source."""
    if "format" not in c:
        if registry:
            raise ValueError("no format")
        return True
    if not isinstance(c["format"], str):
        raise ValueError(f"format {json.dumps(c['format'])} is not a string")
    return c["format"] == "yaml"


root, tmp, rust_driver, go_driver, corpus_root = (Path(p) for p in sys.argv[1:])

records = []
vector_file = root / "conformance" / "vectors" / "cases.jsonl"
for line in vector_file.read_text(encoding="utf-8").split("\n"):
    if line.strip():
        records.append(json.loads(line))
case_file_count = len(records)
decode_file = root / "conformance" / "vectors" / "wire-decode-cases.jsonl"
for line in decode_file.read_text(encoding="utf-8").split("\n"):
    if line.strip():
        records.append(json.loads(line))
vector_count = len(records)

corpus_count = 0
# Any directory entry counts, a dangling link included, so the layout check fails closed.
# Only a missing entry is absent; any other error (an unreadable manifests/) stops the run.
def present(q):
    try:
        q.lstat()
    except FileNotFoundError:
        return False
    except OSError as e:
        sys.exit(f"crosscheck error: structcorpus layout: {q}: {e}")
    return True


has_manifest = present(corpus_root / "manifests" / "formats.json") or present(corpus_root / "manifests" / "cases.jsonl")
if has_manifest and present(corpus_root / "tools" / "corpus.py"):
    try:
        cases_file, profiles_dir, _, registry = structcorpus_layout(corpus_root)
    except ValueError as e:
        sys.exit(f"crosscheck error: structcorpus layout: {e}")
    hyd_dir = tmp / "hydrated-smoke"
    subprocess.run(
        [sys.executable, "-I", str(corpus_root / "tools" / "corpus.py"), "hydrate", "--tier", "smoke", "--output", str(hyd_dir)],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    profiles = {}
    for pf in profiles_dir.glob("*.json"):
        pdoc = json.loads(pf.read_text(encoding="utf-8"))
        profiles[(pdoc["id"], pdoc["revision"])] = pdoc

    for manifest in (hyd_dir / "cases.jsonl", cases_file):
        for n, line in enumerate(manifest.read_text(encoding="utf-8").split("\n"), 1):
            if not line.strip():
                continue
            c = json.loads(line)
            try:
                if not yaml_record(c, registry):
                    continue
            except ValueError as e:
                sys.exit(f"crosscheck error: {manifest}:{n}: {e}")
            cid = c["id"]
            inp = c["input"]
            if "path" in inp:
                p = hyd_dir / inp["path"] if (hyd_dir / inp["path"]).exists() else corpus_root / inp["path"]
            else:
                recipe, suffix = cid.rsplit(".", 1)
                p = hyd_dir / "inputs" / "yaml" / recipe / f"{suffix}.yaml"
            raw_hex = p.read_bytes().hex()
            for idx, exp in enumerate(c.get("expectations", {}).get("value", [])):
                prof = exp.get("profile")
                rev = exp.get("profile_revision")
                if (prof, rev) == ("yaml-core", 1):
                    continue
                pdoc = profiles.get((prof, rev))
                if not pdoc:
                    continue
                pol = pdoc["policy"]
                single = pol.get("documents") == "single"
                merge = pol.get("merge_keys", "reject")
                rec = {
                    "id": f"structcorpus:{cid}:{prof}.r{rev}:{idx}",
                    "input_hex": raw_hex,
                    "single": single,
                    "merge": merge,
                    "unknown_tags": "preserve",
                    "check_plain": single,
                }
                if "limits" in pdoc:
                    rec["limits"] = pdoc["limits"]
                records.append(rec)
                corpus_count += 1
elif os.environ.get("YAMLPRIMS_CROSSCHECK_REQUIRE_CORPUS") == "1":
    sys.exit(f"crosscheck error: YAMLPRIMS_CROSSCHECK_REQUIRE_CORPUS=1 but structcorpus was not found at {corpus_root}")

jsonl_payload = "\n".join(json.dumps(r) for r in records) + "\n"

rust_proc = subprocess.run(
    [str(rust_driver), "--crosscheck-jsonl"],
    input=jsonl_payload,
    capture_output=True,
    text=True,
)
if rust_proc.returncode != 0:
    sys.stderr.write(rust_proc.stderr)
    sys.exit(f"rust_driver exited with {rust_proc.returncode}")
go_proc = subprocess.run(
    [str(go_driver), "--crosscheck-jsonl"],
    input=jsonl_payload,
    capture_output=True,
    text=True,
)
if go_proc.returncode != 0:
    sys.stderr.write(go_proc.stderr)
    sys.exit(f"go_driver exited with {go_proc.returncode}")

rust_lines = [json.loads(l) for l in rust_proc.stdout.split("\n") if l.strip()]
go_lines = [json.loads(l) for l in go_proc.stdout.split("\n") if l.strip()]

if len(rust_lines) != len(records) or len(go_lines) != len(records):
    sys.exit(f"crosscheck count mismatch: records={len(records)} rust={len(rust_lines)} go={len(go_lines)}")

by_id = {rec["id"]: rec for rec in records}


def check_decode(expect, d):
    """Failures of one driver's decode result against the record's expectation."""
    fails = []
    if d.get("decode_outcome") != expect["outcome"]:
        fails.append(f"outcome {d.get('decode_outcome')} != {expect['outcome']}")
    if d.get("encode_ok") is not True:
        fails.append("result did not encode")
        return fails
    if expect.get("reencodes_input") and d["wire"] != by_id[d["id"]]["input"]:
        fails.append("re-encoded result differs from the input envelope")
    env = json.loads(d["wire"])
    if expect["outcome"] == "documents":
        if "documents" not in env:
            fails.append("no documents in result")
        return fails
    err = env.get("error") or {}
    for key in ("kind", "detail", "site", "related", "path", "message"):
        if key in expect and err.get(key) != expect[key]:
            fails.append(f"{key} {err.get(key)!r} != {expect[key]!r}")
    return fails


mismatches = []
for r, g in zip(rust_lines, go_lines):
    rid = r["id"]
    if r["id"] != g["id"]:
        mismatches.append(f"id mismatch: {r['id']} vs {g['id']}")
        continue
    if r["wire"] != g["wire"]:
        mismatches.append(f"{rid} [wire]:\n  rust: {r['wire']}\n  go:   {g['wire']}")
    rec = by_id.get(rid, {})
    if rec.get("op") == "decode_wire":
        # Decode decision and encoding outcome are compared between twins and
        # each driver is checked against the record's own expectation.
        for side, d in (("rust", r), ("go", g)):
            for f in check_decode(rec["expect"], d):
                mismatches.append(f"{rid} [{side}-expect]: {f}")
        if (r.get("decode_outcome"), r.get("encode_ok")) != (g.get("decode_outcome"), g.get("encode_ok")):
            mismatches.append(f"{rid} [decode-outcome]: rust {r.get('decode_outcome')}/{r.get('encode_ok')} go {g.get('decode_outcome')}/{g.get('encode_ok')}")
        continue
    if r["roundtrip"] != r["wire"]:
        mismatches.append(f"{rid} [rust-roundtrip]:\n  rust: {r['wire']}\n  rt:   {r['roundtrip']}")
    if g["roundtrip"] != r["wire"]:
        mismatches.append(f"{rid} [go-roundtrip]:\n  rust: {r['wire']}\n  rt:   {g['roundtrip']}")
    if r["plain"] != g["plain"]:
        mismatches.append(f"{rid} [plain]:\n  rust: {r['plain']}\n  go:   {g['plain']}")
    if r["emit"] != g["emit"]:
        mismatches.append(f"{rid} [emit]:\n  rust: {r['emit']!r}\n  go:   {g['emit']!r}")
    if r["ijson"] != g["ijson"]:
        mismatches.append(f"{rid} [ijson]:\n  rust: {r['ijson']}\n  go:   {g['ijson']}")
    if r.get("lint", "") != g.get("lint", ""):
        mismatches.append(f"{rid} [lint]:\n  rust: {r.get('lint', '')}\n  go:   {g.get('lint', '')}")

# Expected results (conformance/vectors/cases-expected.jsonl) were written from
# the specification alone. Every YAML-source vector has one record. Each column
# is an expected result; or null with its reason in "excluded" when the
# specification does not determine it; or null without a reason when the
# operation does not run (emit after a failed load, plain without check_plain),
# in which case the driver must produce no output. Rust output is graded here;
# Go is byte-identical to it by the checks above.
expected_file = root / "conformance" / "vectors" / "cases-expected.jsonl"
expected = {}
for n, line in enumerate(expected_file.read_text(encoding="utf-8").split("\n"), 1):
    if not line.strip():
        continue
    e = json.loads(line)
    if e["id"] in expected:
        sys.exit(f"crosscheck error: {expected_file}:{n}: duplicate id {e['id']}")
    expected[e["id"]] = e
source_ids = [rec["id"] for rec in records[:case_file_count] if "input" in rec or "input_hex" in rec]
if sorted(source_ids) != sorted(expected):
    missing = sorted(set(source_ids) - set(expected))
    extra = sorted(set(expected) - set(source_ids))
    sys.exit(f"crosscheck error: expected results do not match the YAML-source vectors: missing {missing[:5]}, unknown {extra[:5]}")
EXPECTED_COLUMNS = {"load": "wire", "plain": "plain", "emit": "emit", "ijson": "ijson", "lint": "lint"}


def without_lint_messages(doc):
    for d in doc.get("diagnostics", []):
        d.pop("message", None)
    return doc


def expected_failure(col, want, got_text):
    """Why one output column differs from its expected result, or None."""
    if "error" in want:
        try:
            got = json.loads(got_text)
        except json.JSONDecodeError:
            got = None
        if not (isinstance(got, dict) and isinstance(got.get("error"), dict)):
            return f"expected {want['error']['kind']} error, got {got_text!r:.200}"
        diffs = [k for k in ("kind", "detail", "site", "path", "related") if got["error"].get(k) != want["error"].get(k)]
        return f"error {','.join(diffs)} differ: got {json.dumps(got['error'])[:300]}" if diffs else None
    if col == "lint":
        try:
            same = without_lint_messages(json.loads(got_text)) == json.loads(want["ok"])
        except json.JSONDecodeError:
            same = False
    else:
        same = got_text == want["ok"]
    return None if same else f"output differs: got {got_text!r:.300}"


graded = 0
by_rust = {r["id"]: r for r in rust_lines}
for rid in source_ids:
    e = expected[rid]
    excluded = e.get("excluded") or {}
    for col in excluded:
        if col not in EXPECTED_COLUMNS or e.get(col) is not None:
            mismatches.append(f"{rid} [expected-{col}]: excluded column must be a known column set to null")
    for col, key in EXPECTED_COLUMNS.items():
        if col not in e:
            mismatches.append(f"{rid} [expected-{col}]: no expected result or exclusion")
            continue
        want = e[col]
        got_text = by_rust[rid].get(key, "")
        if want is None:
            if col not in excluded and got_text != "":
                mismatches.append(f"{rid} [expected-{col}]: not expected to run, got {got_text!r:.200}")
            continue
        graded += 1
        f = expected_failure(col, want, got_text)
        if f:
            mismatches.append(f"{rid} [expected-{col}]: {f}")

if mismatches:
    for m in mismatches[:20]:
        print("FAIL:", m, file=sys.stderr)
    sys.exit(f"crosscheck FAILED: {len(mismatches)} mismatches out of {len(records)} checks")

print(f"crosscheck PASS: {vector_count} local vectors + {corpus_count} structcorpus expectations ({len(records)} total) byte-identical across wire, DecodeWire round-trip, malformed-wire DecodeWire, plain JSON, emit_all, encode_ijson, and encode_lint")
print(f"crosscheck PASS: {graded} expected-result columns for {len(source_ids)} YAML-source vectors match")
PY
