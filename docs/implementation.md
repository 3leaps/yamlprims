# Rust, Go and binding implementation status

The workspace contains a working Rust `yamlprims` core, a `Profile B` pure-Go
twin (`yaml/` in root `go.mod`, `github.com/3leaps/yamlprims/yaml`,
`CGO_ENABLED=0`, standard library only) with its conformance and crosscheck
driver (`cmd/structcorpus-driver`), a native TypeScript implementation
([`bindings/typescript/`](../bindings/typescript/README.md), `@3leaps/yamlprims`,
zero runtime dependencies, zero WebAssembly per [ADR-0006](decisions/ADR-0006-native-typescript-implementation.md)),
an isolated Python `PyO3/maturin` ([`bindings/python/`](../bindings/python/README.md),
`yamlprims`) binding, and the `yamlprims-cli` command-line binary (see
[docs/releases/](releases/)).
Package versions, specification tags and wire versions are separate namespaces.

Available operations include single-document and stream loading from UTF-8 strings,
byte slices, and bounded readers (`v0.3.0+` `load_reader`, `load_all_reader`, `from_slice`,
`from_reader` in Rust; `v0.3.0+` `LoadReader`, `LoadAllReader`, `Unmarshal`, `UnmarshalReader`
in Go; `load` and `v0.3.0+` `parse`, `parseAll` in TypeScript; `load` and `v0.3.0+` `safe_load`, `safe_load_all`
in Python), owned values with exact integers and arbitrary keys, explicit merge policy,
source spans, checked caller-tree constructors (`Document::new`, `Tag::try_new`,
`Tagged::new`), stack-safe heap-worklist `Drop`/`Clone`/`PartialEq` and bounded
`Debug`, typed Serde conversion (`Deserialize` and `Serialize`), canonical
wire/error encoding and symmetric `decode_wire`, plain JSON projection,
deterministic 2-space block-first YAML 1.2.2 Core emission (`emit`, `emit_all`,
and `v0.3.0+` `emit_writer`, `emit_all_writer`, `to_writer`, `CompatQuoting::Yaml11Safe`),
strict RFC 7493 I-JSON projection (`encode_ijson`, `load_ijson`), and YAML 1.1
migration lint (`v0.3.0+` `lint_yaml11*`, `LintYAML11*`, `lintYaml11`, `encode_lint`,
`yamlprims-lint/1`, and CLI `check --lint-yaml11`). The core forbids unsafe code and performs no
filesystem, environment or network access. Granit-parser 2.0.0 is the internal
engine.

The engine adapter translates backend events, styles, tags, locations and
scanner/parser syntax errors (`ErrorKind::Syntax(SyntaxKind)`, `SyntaxKind::ALL`,
81 closed syntax codes mapped explicitly without `Debug`-name reflection) into
owned types. The iterative
builder owns tree construction, anchor lifecycle, merges and node-span
normalization; a separate budget module owns cumulative logical charges and copy
metrics. Raw input admission remains ahead of parsing. Production parsing is
strict-only in both passes. Compatibility experiments are outside the package;
no lenient feature is exported.

Included validation covers contract regressions, revision 1.2/1.3 additions,
truth tables, wire snapshots, Error compile probes and parser-created trees on
2 MiB threads. The tests include allocation instrumentation in separate test
binaries. Fixtures are package-local, retain exact bytes and are included in
extracted-package tests. Full pinned corpus checks are described in
[conformance](../conformance/README.md).

Scalar construction charges decoded text bytes only for String values under the
existing logical-weight formula. Focused regressions cover owned/key-byte
boundaries, core and retained tags, anchor registration, alias copies and stream
totals. The scalar-input byte limit remains independent of that logical weight.

Completed mapping metrics describe the final entries and retained tag after
merging. Anchor registration and later copies use those node counts, weights and
collection heights. Construction, directive/source work and logical copy charges
remain cumulative. Focused controls cover shadowing, source lists, empty/tagged
subtrees, mapping keys, repeated/nested anchors and streams.

Anchor-cache registration charges the completed subtree's full logical weight
before cloning, without additional materialized or expanded nodes. Focused
controls cover the seven normative totals, registration-specific boundaries,
nested and redefined bindings, retained/core tags, document-local names and
whole-call charges, original-byte sites and earlier failures. Test-only crate
unit witnesses count actual registration clone attempts, including admitted
copies before a later refusal; they do not measure physical allocation or RSS.

Ordinary keys are checked for NaN after their completed logical weight is
admitted, before diagnostic-key cloning or associated value construction.
Focused controls cover competing value failures, earlier construction failures,
source syntax, nested keys and alias definition/use provenance, with allocation
and bounded parser-key stack checks.

Merge completion validates all source kinds before admitting entries. Explicit
keys and earlier sources shadow later entries before capacity admission. Each
remaining entry must fit the result's entry limit before logical copy charges
or insertion. Focused controls cover competing copy budgets, partial capacity,
inline and aliased sources, nested merges, exact directive provenance and
cumulative source/copy accounting. Test-only instrumentation observes logical
copy and insertion attempts; source entries move rather than physically clone.

Source validation counts yielded sequence and mapping starts together before
owned construction, including empty collections, keys, implicit mappings,
indentless sequences and merge sources. Tags add no collection level and each
document starts at level zero. The first yielded engine error or excess start
terminates validation at its original-input site. Both parser passes keep finite
native nesting guards with headroom for the pinned scanner's simple-key
lookahead. Focused controls cover depth boundaries, native and adapter error
precedence, coordinates, pass counts and the native resource fallback.

## Conformance and specification revision integration

The working specification is at revision 1.9 (`SPEC_VERSION` `1.9`,
incorporating accepted [ADR-0005](decisions/ADR-0005-data-layer-emitter-and-ijson-projection.md)
and [ADR-0006](decisions/ADR-0006-native-typescript-implementation.md)). Historical
specification tags (`spec-v1.0` through `spec-v1.9`) and conformance pins
retain their exact bindings. The pinned external conformance baseline is the
signed `structcorpus` `v0.1.0` release (tag object
`d9d37e9d937041cebc41c31380dd02381f34dc23`, commit
`d04cd325262717b2fcec1884536c6f72398e3b63`, `conformance/pins/pin-d04cd32.json`),
whose inventory, hydration, and 20 result rows are byte-identical to `2f055c1`
(which added `manifests/formats.json` and moved the `b52fcd0` YAML manifests
under `manifests/yaml/` without changing their bytes or result rows). It includes the four
revision 5 policy profiles citing specification 1.5 (same
source-loader policy fields as revision 4, zero shipped corpus records),
the 18 explicit-limit revision 1.4 records (`yamlprims-core-depth128` r1,
`yamlprims-core-depth255` r1, and `yamlprims-core-entries2` r1), and synthetic driver controls
(`conformance/scripts/structcorpus_probes_v14.py`) for the four revision 4
and four revision 5 policy profiles (`yamlprims-core`, `yamlprims-core-stream`,
`yamlprims-core-merge-apply`, `yamlprims-core-merge-as-key` r4 and r5), which
carry zero shipped corpus records in `v0.1.0`:

| Revision 1.4 rule | Conformance and unit coverage |
| --- | --- |
| Bytes-only anchor registration | Focused unit/integration controls plus `yaml.limits.anchor-registration-bytes-not-nodes` (`yamlprims-core-entries2` r1) |
| Combined source depth and bounded validation precedence | Focused unit/integration controls plus the six `yamlprims-core-depth128` r1 depth-boundary and alias-subtree records (`depth-127`, `depth-128`, `depth-129`, `alias-125`, `alias-126`, `alias-127`) and the six `yamlprims-core-depth255` r1 native parser ceiling records (`depth-254`, `depth-255`, `depth-256`, `alias-252`, `alias-253`, `alias-254`) |
| Merged-entry capacity before copy admission | Focused unit/integration controls plus `yaml.limits.merge-shadowed-fits-entries2` and `yaml.limits.merge-partial-entries-before-copy` (`yamlprims-core-entries2` r1) |
| Ordinary-entry, copy-tie and completed-key rules | Focused unit/integration controls plus `yaml.limits.ordinary-entry-before-value-nodes` and the two completed-key NaN precedence records (`nan-key-before-value-nodes`, `nan-key-after-key-owned-bytes`) under `yamlprims-core-entries2` r1 |

Passing the pinned conformance gate establishes bounded corpus transfer for
these 18 records and the historical 61,348-case baseline (`61,366` total cases /
`90,988` expectations, including `load -> emit_all_with -> load` semantic
round-trip verification across all positive value expectations in both the Rust
and Go drivers); it does not close the broader M1 release gates below.

## Remaining gates before API freeze

- External corpus qualification of the `spec-v1.5` through `spec-v1.9` additions
  (checked caller-tree constructors, heap-worklist `Drop`/`Clone`/`PartialEq` and
  bounded `Debug`, symmetric `decode_wire`, Core YAML emission, strict RFC 7493
  I-JSON projection, reader/writer ergonomics, YAML 1.1 migration lint
  `yamlprims-lint/1`, and native TypeScript behavioral parity), which are
  verified in-tree across all four bindings, `conformance/vectors/cases.jsonl`
  (`296` independently derived vectors), and the pinned 3-way
  [`yaml-test-suite`](yaml-test-suite.md) gate (`402` cases across Rust, Go, and
  native TypeScript).
- Every open M1 item in [the design review](design-review.md): external corpus
  qualification of error precedence, construction-time error bounds,
  anchor-cache accounting, checked construction, wire decoding, metadata ranges,
  enum source-style handling and nested provenance (the closed 81-code
  `SyntaxKind` parser vocabulary is implemented and unit-tested in
  `crates/yamlprims`).
- A contract-to-test matrix for every implemented MUST and reviewed disposition
  of uncovered cases. Existing passing tests do not settle those design questions.
- The [CLI](../crates/yamlprims-cli/README.md) (`spec-v1.6` §10.4) has bounded
  file/stdin reads, multi-document `check` (with optional `--lint-yaml11` and
  `--format=text|json`), `dump` (`yamlprims-value/1` wire default, `--plain` for
  a single non-empty document, and `--ijson`), and `emit`
  (`--compat-quoting=yaml11_safe|core_only`), buffering complete output payloads
  before writing to `stdout` and exiting `0` on success, `1` on
  YAML/validation/limit/lint refusal, and `2` on CLI usage or I/O errors.
  Operating-system write failures can still leave partial output on `stdout`.

CI runs Linux (`x86_64` and `aarch64`), macOS, and Windows core tests alongside
Rust `1.88.0` MSRV and Go `1.21` floor gates, Rust and Go dependency/license
audits (`make deny` via `cargo-deny` and `make vulncheck` via `govulncheck`),
replay-only fuzz seed regression (`make fuzz-replay`), the pinned 3-way
`yaml-test-suite` gate (`make yaml-test-suite`), and strict-CSP browser /
`workerd` runtime gates (`make ts-runtime-gate`); local `make prepush` also runs
leaf/stdlib dependency-graph boundary checks (`make deps-check`), and
`make fuzz-differential` is a separate local target that runs the 3-way
Rust/Go/TypeScript seed differential. Still open before M1 API
freeze: Miri and mutation testing, Python dependency auditing, published fuzz
coverage reports and continuous scheduled fuzzing, phase-specific internal
allocation/time breakdowns, and external `structcorpus` qualification of
post-`1.4` surfaces. Logical weight limits are
deterministic accounting bounds, not physical RSS limits. The `Profile B` pure-Go
twin (`yaml/` in root `go.mod`, `CGO_ENABLED=0`, standard library only) and its
conformance driver (`cmd/structcorpus-driver`) are verified against all 20 result
rows of `conformance/pins/pin-d04cd32.json` (`conformance/requalify.sh`) and
verified for byte-for-byte wire, `DecodeWire` round-trip, plain-JSON, `emit_all`,
`encode_ijson`, and `encode_lint` (`yamlprims-lint/1`) parity with the Rust core
via `make crosscheck`. The native TypeScript implementation (`bindings/typescript/`,
verified across Node.js, Deno, Bun, strict-CSP headless Chrome, and `workerd` via
`make ts-check` and `make ts-runtime-gate`) and the isolated Python `PyO3/maturin`
`abi3-py310` binding (`bindings/python/`, via `make python-check`)
are verified in-tree against `conformance/vectors/cases.jsonl` (`296` vectors)
and `structcorpus --crosscheck-jsonl`,
and ship as signed release assets for npm (`@3leaps/yamlprims`) and PyPI
(`yamlprims`) ([build specification](build-spec.md),
[ADR-0004](decisions/ADR-0004-profile-b-go-twin-and-wasm-pyo3-bindings.md),
[ADR-0005](decisions/ADR-0005-data-layer-emitter-and-ijson-projection.md),
[ADR-0006](decisions/ADR-0006-native-typescript-implementation.md)).

The working specification is at revision `1.9`; tagged specifications remain at
their immutable baselines. Historical draft-status prose inside those tags does
not describe current package availability; this page and the repository README
describe current implementation status.
