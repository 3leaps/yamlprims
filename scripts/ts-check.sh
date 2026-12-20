#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Build the native TypeScript package and test what it would publish:
#
# 0. LICENSE-MIT, LICENSE-APACHE, and NOTICE match the repository root;
# 1. compile with the pinned TypeScript (npm ci from the committed lockfile),
#    npm pack, and verify the tarball contains zero WebAssembly, zero eval/Function,
#    zero Node-only imports, and zero build-host paths;
# 2. install the tarball into a throwaway project and run the API, limits/scaling,
#    wire-decode, and conformance vector tests against it (node:test, no skips);
# 3. its conformance vector results equal Rust's, byte for byte.
#
# Copies the packed tarball into TS_CHECK_KEEP=<dir> when set.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
python="${PYTHON:-python3}"
pkg="${root}/bindings/typescript"
work="$(mktemp -d "${TMPDIR:-/tmp}/yamlprims-ts.XXXXXX")"
trap 'rm -rf "${work}"' EXIT
cd "${root}"

for license in LICENSE-MIT LICENSE-APACHE NOTICE; do
  cmp -s "${license}" "${pkg}/${license}" ||
    { echo "ts-check: bindings/typescript/${license} differs from ${license}" >&2; exit 1; }
done

(cd "${pkg}" && npm ci --ignore-scripts --no-audit --no-fund --silent && rm -rf dist && node_modules/.bin/tsc -p tsconfig.json)
version="$(tr -d ' \t\r\n' < VERSION)"
tarball="$(cd "${pkg}" && npm pack --silent --pack-destination "${work}")"
tarball="${work}/${tarball##*/}"
[ "${tarball##*/}" = "3leaps-yamlprims-${version}.tgz" ] || { echo "ts-check: unexpected tarball ${tarball##*/}" >&2; exit 1; }

# Scan packed tarball: zero .wasm files, zero WebAssembly/eval/Function/dynamic
# import/non-relative imports/require/process/Buffer, and zero build-host paths
# (ADR-0006 runtime posture). Also verifies negative controls against the scanner.
physical_root="$(pwd -P)"
"${python}" -I - "${tarball}" "${physical_root}" "${HOME}" <<'PY'
import re, sys, tarfile

tarball, physical_root, home = sys.argv[1:4]
forbidden_patterns = [
    ("WebAssembly", re.compile(r"\bWebAssembly\b")),
    ("eval(", re.compile(r"\beval\s*\(")),
    ("Function(", re.compile(r"\bFunction\s*\(")),
    ("dynamic import(", re.compile(r"\bimport\s*\(")),
    ("require(", re.compile(r"\brequire\s*\(")),
    ("process.", re.compile(r"\bprocess\s*\.")),
    ("Buffer.", re.compile(r"\bBuffer\s*\.")),
]
static_import_re = re.compile(
    r"""(?:^|[\s;])(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']""",
    re.M,
)

def scan_js(name, text):
    errs = []
    for label, pat in forbidden_patterns:
        if pat.search(text):
            errs.append(f"{name}: forbidden pattern {label}")
    for m in static_import_re.finditer(text):
        spec = m.group(1)
        if not (spec.startswith("./") or spec.startswith("../")):
            errs.append(f"{name}: non-relative import specifier {spec!r}")
    for host_path in (physical_root, home):
        if host_path and host_path in text:
            errs.append(f"{name}: embeds build-host path {host_path}")
    return errs

# Negative controls: scanner must reject direct Function(), bare platform
# imports, and dynamic import().
for label, sample in (
    ("direct Function()", 'const f = Function("return 1")();'),
    ("bare fs import", 'import fs from "fs";'),
    ("side-effect bare import", 'import "node:fs";'),
    ("dynamic import()", 'const m = import("./other.js");'),
):
    if not scan_js("<control>", sample):
        sys.exit(f"ts-check: posture scanner negative control failed to reject {label}")

js_files = 0
required_files = {
    "package/LICENSE-APACHE",
    "package/LICENSE-MIT",
    "package/NOTICE",
    "package/README.md",
    "package/package.json",
    "package/dist/index.js",
    "package/dist/index.d.ts",
}
seen = set()
errors = []

with tarfile.open(tarball, "r:gz") as tf:
    for m in tf.getmembers():
        if not m.isfile():
            continue
        seen.add(m.name)
        if m.name.endswith(".wasm") or "wasm" in m.name.lower():
            errors.append(f"unexpected wasm artifact in tarball: {m.name}")
        if m.name.endswith(".js"):
            js_files += 1
            data = tf.extractfile(m).read()
            text = data.decode("utf-8")
            errors.extend(scan_js(m.name, text))

missing = sorted(required_files - seen)
if missing:
    errors.append(f"missing required tarball entries: {missing}")
if js_files == 0:
    errors.append("no compiled .js files found in tarball")
if errors:
    for e in errors:
        print("ts-check:", e, file=sys.stderr)
    sys.exit(1)
print(f"ts-check: tarball runtime-posture scan passed ({js_files} JS files, 0 wasm/eval/non-relative imports)", file=sys.stderr)
PY

# A consumer project: the tarball, nothing else, no registry access.
mkdir "${work}/consumer"
cp -R "${pkg}/test" "${work}/consumer/test"
printf '{"name":"consumer","private":true,"type":"module"}\n' > "${work}/consumer/package.json"
(cd "${work}/consumer" && npm install --offline --ignore-scripts --no-audit --no-fund --silent "${tarball}")

(cd "${work}/consumer" && YAMLPRIMS_VECTORS_FILE="${root}/conformance/vectors/cases.jsonl" \
  YAMLPRIMS_WIRE_DECODE_CASES_FILE="${root}/conformance/vectors/wire-decode-cases.jsonl" \
  YAMLPRIMS_CONSTRUCTOR_CASES_FILE="${root}/conformance/vectors/constructor-error-cases.json" \
  YAMLPRIMS_RESULTS_OUT="${work}/ts.results" YAMLPRIMS_VERSION="${version}" \
  node --test --test-reporter=tap test/api.test.mjs test/limits.test.mjs test/corpus.test.mjs \
    test/wire-decode.test.mjs > "${work}/test.tap" 2>&1) ||
  { cat "${work}/test.tap" >&2; exit 1; }

# Every test must pass: none failed, cancelled, skipped or todo, and the
# files did run.
"${python}" -I - "${work}/test.tap" <<'PY' ||
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
counts = {k: int(v) for k, v in re.findall(r"^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$", text, re.M)}
ok = (len(counts) == 6 and counts["pass"] == counts["tests"] and counts["tests"] >= 14
      and not any(counts[k] for k in ("fail", "cancelled", "skipped", "todo")))
sys.exit(0 if ok else f"summary {counts}")
PY
  { cat "${work}/test.tap" >&2; echo "ts-check: tests failed, skipped or todo" >&2; exit 1; }
grep -q '^ok [0-9]* - wire decode inventory meets every expectation$' "${work}/test.tap" ||
  { echo "ts-check: the wire decode inventory did not run" >&2; exit 1; }
echo "ts-check: wire decode inventory passed ($(grep -c . "${root}/conformance/vectors/wire-decode-cases.jsonl") cases)"

cargo build --quiet --locked -p yamlprims --example structcorpus >/dev/null
rust_driver="${CARGO_TARGET_DIR:-${root}/target}/debug/examples/structcorpus"
"${rust_driver}" --crosscheck-jsonl < "${root}/conformance/vectors/cases.jsonl" > "${work}/rust.results"

"${python}" -I - "${work}/rust.results" "${work}/ts.results" <<'PY'
import json, pathlib, sys
rust_lines = [json.loads(l) for l in pathlib.Path(sys.argv[1]).read_text(encoding="utf-8").splitlines() if l.strip()]
ts_lines = [json.loads(l) for l in pathlib.Path(sys.argv[2]).read_text(encoding="utf-8").splitlines() if l.strip()]
if len(rust_lines) != len(ts_lines):
    sys.exit(f"ts-check: count mismatch rust={len(rust_lines)} ts={len(ts_lines)}")
mismatches = []
for r, t in zip(rust_lines, ts_lines):
    if r["id"] != t["id"]:
        mismatches.append(f"id mismatch: {r['id']} vs {t['id']}")
    elif r["wire"] != t["wire"]:
        mismatches.append(f"{r['id']} [wire]:\n  rust: {r['wire']}\n  ts:   {t['wire']}")
    elif r["plain"] != t["plain"]:
        mismatches.append(f"{r['id']} [plain]:\n  rust: {r['plain']}\n  ts:   {t['plain']}")
    elif r.get("emit", "") != t.get("emit", ""):
        mismatches.append(f"{r['id']} [emit]:\n  rust: {r.get('emit', '')}\n  ts:   {t.get('emit', '')}")
    elif r.get("ijson", "") != t.get("ijson", ""):
        mismatches.append(f"{r['id']} [ijson]:\n  rust: {r.get('ijson', '')}\n  ts:   {t.get('ijson', '')}")
    elif r.get("lint", "") != t.get("lint", ""):
        mismatches.append(f"{r['id']} [lint]:\n  rust: {r.get('lint', '')}\n  ts:   {t.get('lint', '')}")
if mismatches:
    for m in mismatches[:10]:
        print(m, file=sys.stderr)
    sys.exit(f"ts-check: {len(mismatches)} mismatches vs Rust")
print(f"ts-check: conformance vectors agree with Rust ({len(ts_lines)} cases)", file=sys.stderr)
PY

# Verify scripts/ts-crosscheck-driver.mjs handles a mixed invalid_options + valid
# batch without aborting and emits structured error envelopes before continuing.
printf '%s\n%s\n' \
  '{"id":"bad_opt","input":"a: 1\n","single":true,"merge":"reject","unknown_tags":"preserve","check_plain":true,"limits":{"max_depth":0}}' \
  '{"id":"ok_after","input":"a: 1\n","single":true,"merge":"reject","unknown_tags":"preserve","check_plain":true}' \
  | node "${root}/scripts/ts-crosscheck-driver.mjs" > "${work}/driver-mixed.results"
"${python}" -I - "${work}/driver-mixed.results" <<'PY'
import json, pathlib, sys
rows = [json.loads(l) for l in pathlib.Path(sys.argv[1]).read_text(encoding="utf-8").splitlines() if l.strip()]
if len(rows) != 2 or rows[0]["id"] != "bad_opt" or rows[1]["id"] != "ok_after":
    sys.exit(f"ts-check: mixed driver batch returned unexpected rows: {[r.get('id') for r in rows]}")
for col in ("wire", "roundtrip", "plain", "ijson", "lint"):
    env = json.loads(rows[0][col])
    if env.get("error", {}).get("kind") != "invalid_options":
        sys.exit(f"ts-check: bad_opt[{col}] expected invalid_options, got {env}")
if rows[0]["emit"] != "":
    sys.exit(f"ts-check: bad_opt[emit] expected empty, got {rows[0]['emit']!r}")
if rows[1]["plain"] != '{"a":1}' or rows[1]["ijson"] != '{"a":1}' or rows[1]["emit"] != "a: 1\n":
    sys.exit(f"ts-check: ok_after row corrupted: {rows[1]}")
PY

if [ -n "${TS_CHECK_KEEP:-}" ]; then cp "${tarball}" "${TS_CHECK_KEEP}/"; fi
echo "[ok] ts-check"
