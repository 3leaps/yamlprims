#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Verify four-way byte-for-byte cross-binding agreement (Rust, pure Go, native
# TypeScript, and installed Python cp310-abi3 wheel) across the 75
# jcs-rfc8785-v0 YAML projection cases exported from a pinned structcorpus
# commit object.
#
# This check verifies cross-binding agreement only; it makes no conformance claim.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "${root}"

python="${PYTHON:-python3}"
corpus_root="${STRUCTCORPUS_ROOT:-${root}/../structcorpus}"
expected_commit="5421b5b1bcb26c817d42c52df4ea6fd99e598ca0"

if [ ! -d "${corpus_root}/.git" ] && [ ! -f "${corpus_root}/.git" ]; then
  if [ "${YAMLPRIMS_REQUIRE_JCS_CORPUS:-0}" = "1" ]; then
    echo "crosscheck-jcs: required structcorpus repository not found at ${corpus_root}" >&2
    exit 1
  fi
  echo "[skip] crosscheck-jcs: structcorpus repository not present"
  exit 0
fi

if ! git --no-replace-objects -C "${corpus_root}" cat-file -e "${expected_commit}^{commit}" 2>/dev/null; then
  if [ "${YAMLPRIMS_REQUIRE_JCS_CORPUS:-0}" = "1" ]; then
    echo "crosscheck-jcs: commit ${expected_commit} not found in ${corpus_root}" >&2
    exit 1
  fi
  echo "[skip] crosscheck-jcs: structcorpus commit ${expected_commit} not present in local git objects"
  exit 0
fi

"${python}" -I -c 'import sys; sys.exit(sys.version_info < (3, 10))' || {
  echo "crosscheck-jcs: Python 3.10 or later required" >&2
  exit 1
}

work="$(mktemp -d "${TMPDIR:-/tmp}/yamlprims-jcs.XXXXXX")"
trap 'rm -rf "${work}"' EXIT

# Export the immutable pinned commit tree (with replacement refs disabled).
mkdir "${work}/corpus"
GIT_NO_REPLACE_OBJECTS=1 "${python}" -I -B "${root}/scripts/export-committed-tree.py" "${corpus_root}" "${expected_commit}" "${work}/corpus" >/dev/null

cargo build --quiet --locked -p yamlprims --example structcorpus >/dev/null
rust_driver="${CARGO_TARGET_DIR:-${root}/target}/debug/examples/structcorpus"

go_driver="${work}/structcorpus-driver-go"
GOWORK=off CGO_ENABLED=0 go build -o "${go_driver}" ./cmd/structcorpus-driver

(cd "${root}/bindings/typescript" && npm ci --ignore-scripts --no-audit --no-fund --silent && rm -rf dist && node_modules/.bin/tsc -p tsconfig.json)
ts_driver="${root}/scripts/ts-crosscheck-driver.mjs"

"${python}" -I -m venv "${work}/venv"
venv_python="${work}/venv/bin/python"
"${venv_python}" -I -m pip install --quiet --disable-pip-version-check --require-hashes \
  --only-binary :all: -r config/python-build-requirements.txt

here="$(pwd -P)"
cargo_home="${CARGO_HOME:-${HOME}/.cargo}"
rustup_home="${RUSTUP_HOME:-${HOME}/.rustup}"
rustflags="--remap-path-prefix=${here}=/yamlprims --remap-path-prefix=${cargo_home}=/cargo --remap-path-prefix=${rustup_home}=/rustup"
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${root}/target}/python-jcs" RUSTFLAGS="${rustflags}" \
  "${venv_python}" -I -m maturin build --release --locked --quiet \
  --manifest-path bindings/python/Cargo.toml --interpreter "${venv_python}" --out "${work}/wheels"
wheels=("${work}"/wheels/yamlprims-*.whl)
[ "${#wheels[@]}" -eq 1 ] && [ -f "${wheels[0]}" ] || {
  echo "crosscheck-jcs: expected one built wheel" >&2
  exit 1
}
case "${wheels[0]##*/}" in
  *-cp310-abi3-*) ;;
  *) echo "crosscheck-jcs: wheel is not abi3 for 3.10: ${wheels[0]##*/}" >&2; exit 1 ;;
esac
"${venv_python}" -I scripts/host-path-check.py "${wheels[0]}" \
  "${here}" "${cargo_home}" "${rustup_home}" "${HOME}" || {
  echo "crosscheck-jcs: wheel embeds a build-host path" >&2
  exit 1
}
"${venv_python}" -I -m pip install --quiet --disable-pip-version-check --no-index --no-deps "${wheels[0]}"

"${venv_python}" -I - "${work}/corpus" "${expected_commit}" "${rust_driver}" "${go_driver}" "${ts_driver}" <<'PY'
import hashlib
import json
import subprocess
import sys
from pathlib import Path
import yamlprims as yp


def structcorpus_layout(src: Path):
    reg = src / "manifests/formats.json"
    doc = json.loads(reg.read_text(encoding="utf-8"))
    if not isinstance(doc, dict) or doc.get("schema_version") != "formats/v1":
        raise ValueError(f"{reg}: unsupported schema_version")
    formats = doc.get("formats")
    entry = formats.get("yaml") if isinstance(formats, dict) else None
    if not isinstance(entry, dict):
        raise ValueError(f"{reg}: no yaml format entry")
    root = src.resolve()
    out = []
    for key in ("cases", "profiles", "span_conventions"):
        rel = entry.get(key)
        if not isinstance(rel, str) or not rel or rel.startswith("/") or "\\" in rel or ":" in rel or any(p in ("", ".", "..") for p in rel.split("/")):
            raise ValueError(f"{reg}: yaml.{key}: {rel!r} is not a normalized repository-relative path")
        p = src / rel
        if p.exists() and root not in p.resolve().parents:
            raise ValueError(f"{reg}: yaml.{key}: {rel} resolves outside the source directory")
        out.append(p)
    return out[0], out[1]


corpus = Path(sys.argv[1])
expected_commit, rust_drv, go_drv, ts_drv = sys.argv[2:6]
cases_path, profiles_dir = structcorpus_layout(corpus)
corpus_resolved = corpus.resolve()

expected_manifest_sha256 = {
    corpus / "manifests/formats.json": "8680790dfd82a304a67c778b2708ff9aa1be3446c16768c217f44244289e5011",
    cases_path: "73b18e4c17a572dd67619ad985fc88e1842a3b0b7cced0ecde33536a91852b99",
    profiles_dir / "jcs-rfc8785-v0.r1.json": "193c1f9513b7b6f103cec5a77ef9cd18e8c13b3fc39dc46eea0a49c2e36ea317",
    profiles_dir / "jcs-rfc8785-v0-merge-apply.r1.json": "efd2ced2a931c5e7e08886d38903029973137353df8dfb1ad8695553debeaf70",
}
for mpath, want_sha in expected_manifest_sha256.items():
    got_sha = hashlib.sha256(mpath.read_bytes()).hexdigest()
    if got_sha != want_sha:
        sys.exit(f"crosscheck-jcs: manifest digest mismatch for {mpath.name}: got {got_sha}, want {want_sha}")

profiles = {}
for name in ("jcs-rfc8785-v0.r1.json", "jcs-rfc8785-v0-merge-apply.r1.json"):
    pdoc = json.loads((profiles_dir / name).read_text(encoding="utf-8"))
    profiles[(pdoc["id"], pdoc["revision"])] = pdoc

records = []
meta = {}
for line in cases_path.read_text(encoding="utf-8").split("\n"):
    if not line.strip():
        continue
    c = json.loads(line)
    if c.get("format") != "yaml" or "canonical" not in c.get("expectations", {}):
        continue
    rel_inp = c["input"]["path"]
    if not isinstance(rel_inp, str) or not rel_inp or rel_inp.startswith("/") or "\\" in rel_inp or ":" in rel_inp or any(p in ("", ".", "..") for p in rel_inp.split("/")):
        sys.exit(f"crosscheck-jcs: {c['id']}: unnormalized input path {rel_inp!r}")
    inp_path = (corpus / rel_inp).resolve()
    if corpus_resolved not in inp_path.parents:
        sys.exit(f"crosscheck-jcs: {c['id']}: input path escapes corpus tree")
    raw = inp_path.read_bytes()
    if len(raw) != c["input"]["bytes"]:
        sys.exit(f"crosscheck-jcs: {c['id']}: input byte count mismatch")
    if hashlib.sha256(raw).hexdigest() != c["input"]["sha256"]:
        sys.exit(f"crosscheck-jcs: {c['id']}: input sha256 mismatch")
    for exp in c["expectations"]["canonical"]:
        pdoc = profiles[(exp["profile"], exp["profile_revision"])]
        merge_pol = pdoc["policy"]["merge_keys"]
        max_depth = pdoc["projection"]["max_depth"]
        rid = f"{c['id']}:{exp['profile']}.r{exp['profile_revision']}"
        records.append({
            "id": rid,
            "input_hex": raw.hex(),
            "single": True,
            "merge": merge_pol,
            "unknown_tags": "reject",
            "check_plain": False,
            "limits": {"max_depth": max_depth},
        })
        meta[rid] = (raw, merge_pol, max_depth)

if len(records) != 75:
    sys.exit(f"crosscheck-jcs: expected 75 records, found {len(records)}")

payload = "\n".join(json.dumps(r) for r in records) + "\n"
rust_rows = [
    json.loads(l)
    for l in subprocess.run([rust_drv, "--crosscheck-jsonl"], input=payload, text=True, capture_output=True, check=True).stdout.split("\n")
    if l.strip()
]
go_rows = [
    json.loads(l)
    for l in subprocess.run([go_drv, "--crosscheck-jsonl"], input=payload, text=True, capture_output=True, check=True).stdout.split("\n")
    if l.strip()
]
ts_rows = [
    json.loads(l)
    for l in subprocess.run(["node", ts_drv], input=payload, text=True, capture_output=True, check=True).stdout.split("\n")
    if l.strip()
]

def_lim = yp.default_options().limits
wide_kw = {k: getattr(def_lim, k) for k in def_lim.__dataclass_fields__}
wide_kw["max_depth"] = max(wide_kw["max_depth"], 255)
wide_kw["max_output_bytes"] = max(wide_kw["max_output_bytes"], 64 * 1024 * 1024)

py_rows = []
for r in records:
    raw, merge_pol, max_depth = meta[r["id"]]
    opts = yp.validate_options({
        "merge_keys": merge_pol,
        "unknown_tags": "reject",
        "limits": {"max_depth": max_depth},
    })
    rt_opts = yp.Options(merge_keys=opts.merge_keys, unknown_tags=opts.unknown_tags, limits=yp.Limits(**wide_kw))
    try:
        ij = yp.load_ijson(raw, opts)
    except yp.YamlprimsError as err:
        ij = yp.encode_error(err, rt_opts)
    py_rows.append({"id": r["id"], "ijson": ij})

if not (len(rust_rows) == len(go_rows) == len(ts_rows) == len(py_rows) == 75):
    sys.exit("crosscheck-jcs: binding row count mismatch")

mismatches = []
for rr, gg, tt, pp in zip(rust_rows, go_rows, ts_rows, py_rows):
    rid = rr["id"]
    if not (rr["id"] == gg["id"] == tt["id"] == pp["id"]):
        mismatches.append(f"{rid}: id order mismatch")
        continue
    vals = {"rust": rr["ijson"], "go": gg["ijson"], "ts": tt["ijson"], "python": pp["ijson"]}
    if len(set(vals.values())) != 1:
        mismatches.append(f"{rid}: {vals}")

if mismatches:
    for m in mismatches[:10]:
        print(f"FAIL: {m}", file=sys.stderr)
    sys.exit(f"crosscheck-jcs FAILED: {len(mismatches)} cross-binding mismatch(es)")

print(f"[ok] crosscheck-jcs: 75/75 cross-binding agreement across Rust, Go, TypeScript, and Python wheel (structcorpus {expected_commit[:12]})")
PY
