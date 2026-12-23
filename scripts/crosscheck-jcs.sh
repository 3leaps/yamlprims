#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Verify four-way byte-for-byte cross-binding agreement (Rust, pure Go, native
# TypeScript, and installed Python abi3 wheel) across the 75 jcs-rfc8785-v0
# YAML projection cases in a pinned structcorpus checkout.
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
    echo "crosscheck-jcs: required structcorpus checkout not found at ${corpus_root}" >&2
    exit 1
  fi
  echo "[skip] crosscheck-jcs: structcorpus checkout not present"
  exit 0
fi

actual_commit="$(git -C "${corpus_root}" rev-parse HEAD 2>/dev/null || true)"
if [ "${actual_commit}" != "${expected_commit}" ]; then
  if [ "${YAMLPRIMS_REQUIRE_JCS_CORPUS:-0}" = "1" ]; then
    echo "crosscheck-jcs: expected structcorpus ${expected_commit}, found ${actual_commit:-none}" >&2
    exit 1
  fi
  echo "[skip] crosscheck-jcs: structcorpus HEAD (${actual_commit:-none}) != pinned ${expected_commit}"
  exit 0
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/yamlprims-jcs.XXXXXX")"
trap 'rm -rf "${work}"' EXIT

cargo build --quiet --locked -p yamlprims --example structcorpus >/dev/null
rust_driver="${CARGO_TARGET_DIR:-${root}/target}/debug/examples/structcorpus"

go_driver="${work}/structcorpus-driver-go"
GOWORK=off CGO_ENABLED=0 go build -o "${go_driver}" ./cmd/structcorpus-driver

(cd "${root}/bindings/typescript" && npm ci --ignore-scripts --no-audit --no-fund --silent && rm -rf dist && node_modules/.bin/tsc -p tsconfig.json)
ts_driver="${root}/scripts/ts-crosscheck-driver.mjs"

"${python}" -I -m venv "${work}/venv"
venv_python="${work}/venv/bin/python"
[ -x "${venv_python}" ] || venv_python="${work}/venv/Scripts/python.exe"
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
"${venv_python}" -I -m pip install --quiet --disable-pip-version-check --no-index --no-deps "${wheels[0]}"

"${venv_python}" -I - "${corpus_root}" "${expected_commit}" "${rust_driver}" "${go_driver}" "${ts_driver}" <<'PY'
import hashlib
import json
import subprocess
import sys
from pathlib import Path
import yamlprims as yp

corpus = Path(sys.argv[1])
expected_commit, rust_drv, go_drv, ts_drv = sys.argv[2:6]

reg = json.loads((corpus / "manifests/formats.json").read_text(encoding="utf-8"))
if reg.get("schema_version") != "formats/v1":
    sys.exit("crosscheck-jcs: unsupported formats.json schema_version")
yaml_entry = reg["formats"]["yaml"]
cases_path = corpus / yaml_entry["cases"]
profiles_dir = corpus / yaml_entry["profiles"]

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
    raw = (corpus / c["input"]["path"]).read_bytes()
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
