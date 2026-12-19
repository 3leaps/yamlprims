# Conformance checks

The core baseline is tested against specification revision 1.9, the included
synthetic truth/wire regressions and the exact structcorpus inventory of the
signed `v0.1.0` release (tag object `d9d37e9d937041cebc41c31380dd02381f34dc23`,
commit `d04cd325262717b2fcec1884536c6f72398e3b63`).

The lock in `pins/pin-d04cd32.json` fixes the release tag object and commit, source
files, profile revisions, hydrated inventory hashes, review-status counts and
per-profile result rows. The gate requires the source checkout's `refs/tags/v0.1.0` to
be that annotated tag object on the pinned commit. Its inventory, hydration and result
rows are byte-identical to `2f055c1`. Earlier locks (`pins/pin-2f055c1.json`,
`pins/pin-b52fcd0.json`, `pins/pin-6b1266e.json`, `pins/pin-c8b7421.json`,
`pins/pin-444bc12.json`, `pins/pin-400ae34.json`, `pins/pin-1469b2a.json`) remain
historical evidence.

Do not regenerate expectations from the implementation. The gate rejects pin
generation; wire golden blessing is disabled. Expectation changes require
independent semantic review.

The drivers, the gate and the controls read a corpus in either layout. When the
checkout has `manifests/formats.json` (`formats/v1`), its `yaml` entry names the YAML
case manifest, profile directory and span-convention directory
(`manifests/yaml/...` from `2f055c1`), and the lock covers the registry and those paths.
Without it, the single-format paths `manifests/cases.jsonl`, `manifests/profiles/` and
`manifests/span-conventions/` are read (`b52fcd0` and earlier). A malformed registry,
a missing `yaml` entry, or a path that is absolute, has `.` or `..` segments, or
resolves outside the checkout stops the run. Only case records with `"format": "yaml"`
are run; records of other formats are skipped, and a record without `format` is an
error when the checkout has the registry.

Use a clean checkout of the pinned public corpus and a fresh hydration directory
outside this workspace:

```sh
python3 -I "$CORPUS/tools/corpus.py" hydrate --tier conformance --output "$HYDRATED"
bash conformance/requalify.sh "$CORPUS" "$HYDRATED" "$EVIDENCE"
bash conformance/requalify.sh --pin conformance/pins/pin-b52fcd0.json "$CORPUS_B52FCD0" "$HYDRATED_B52FCD0" "$EVIDENCE_B52FCD0"
bash conformance/requalify.sh --pin conformance/pins/pin-400ae34.json "$CORPUS_400AE34" "$HYDRATED_400AE34" "$EVIDENCE_400AE34"
python3 -B -m unittest discover -s conformance -p 'test_*.py'
```

`CORPUS`, `HYDRATED` and `EVIDENCE` are absolute paths. The evidence directory must
not already exist. The script runs Rust 1.89.0 debug and 1.88.0 release suites,
builds the driver, verifies the exact inventory, then runs detecting controls
(`structcorpus_probes_v13.py`, `structcorpus_probes_v14.py` when the revision 1.4
profiles are present, `structcorpus_gate_probes.py` and `node_selectors.py`).
The controls include three positive and three deliberately corrupted node
selectors for UTF-8 sequence items, alias definition spans and stream documents,
plus synthetic positive and negative controls for `yamlprims-core-depth128` r1,
`yamlprims-core-depth255` r1 (when present),
`yamlprims-core-entries2` r1 and the four revision 4 and revision 5 policy
profiles (revision 5 when present).
Failed tests/builds stop execution before the driver. Core package tests need
only the included fixtures; full corpus qualification needs the pinned corpus.

The baseline inventory at `v0.1.0` (unchanged from `2f055c1` and `b52fcd0`; at
`2f055c1` the corpus moved the YAML manifests under `manifests/yaml/` without changing
their bytes) contains 61,366
provisional records and
90,988 compared expectations across 20 result rows, including 21 node spans,
6 expectations under `yamlprims-core-depth128` r1, 6 expectations under
`yamlprims-core-depth255` r1 and 6 expectations under
`yamlprims-core-entries2` r1, with eight explicit exclusions (`yaml-core` r1).
The four revision 4 and four revision 5 policy profiles (`yamlprims-core`,
`yamlprims-core-stream`, `yamlprims-core-merge-apply`, `yamlprims-core-merge-as-key`
r4 and r5) carry zero shipped corpus records in `v0.1.0`; revision 5 cites
specification 1.5 and keeps the revision 4 source-loader policy fields. The
driver validates their policy bindings
and `structcorpus_probes_v14.py` exercises them synthetically without adding
unbacked rows to the frozen corpus pin.
Passing comparisons do not promote provisional records. Semantic acceptance,
source acceptance and driver controls are distinct evidence. Historical rows
retain their original profile binding and run under current strict settings;
they do not establish the older lenient configuration. Event-only cases are
load observations, not event-conformance passes.

This is bounded transfer coverage. General event comparison, broader node kinds,
full error-operation envelopes and remaining M1 contract items remain open. See
[implementation status](../docs/implementation.md).
Hazardous stress requires separate containment and self-tests; this script does
not run the stress tier or establish production resource qualification.

The corpus driver is a core example and uses development dependencies only.
Allocation instrumentation lives in integration tests; it is not part of the
production library. Generators are retained as review tools and are not invoked
by CI or tests to bless expected output.

`vectors/cases-expected.jsonl` holds the expected results for the YAML-source
cases in `vectors/cases.jsonl`, one record per case `id`. They were written
from the specification text and the case inputs alone, independently of every
implementation. They are never generated from implementation output or changed
to make an implementation pass; a change needs a citation of the specification.
Each record lists the sections it relies on in `clauses`. Each output column
is either `{"ok": text}` with the exact expected bytes, or `{"error": {...}}`
with the expected `kind`, `detail`, `site`, `path` and `related` (`message` is
not compared). The columns are `load` (the wire envelope), `plain`, `emit`,
`ijson` and `lint`. `excluded` maps any column the specification does not
determine to the reason; that column is `null`. A `null` column without a
reason is one whose operation does not run for the case (`emit` after a failed
load, `plain` when `check_plain` is false). `make crosscheck` grades the Rust
output against every expected column and requires a record for every
YAML-source case; the Go, TypeScript and Python outputs must match Rust byte
for byte.

For pinned [`yaml-test-suite`](https://github.com/yaml/yaml-test-suite)
(`data-2022-01-17`, `402` cases) coverage, known differences, and CI gating,
see [`docs/yaml-test-suite.md`](../docs/yaml-test-suite.md) and
[`pins/yaml-test-suite-2022-01-17.json`](pins/yaml-test-suite-2022-01-17.json).
