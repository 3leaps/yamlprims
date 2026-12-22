# yamlprims

**A specified YAML data layer for Rust and language bindings. Built in public,
starting with the contract.**

The repository contains the [specification](docs/spec/yamlprims-spec.md),
[build specification](docs/build-spec.md), [decision records](docs/decisions/README.md),
the `Profile B` Rust (`crates/yamlprims`, `yamlprims` on crates.io), pure-Go (`github.com/3leaps/yamlprims/yaml`), and native TypeScript (`bindings/typescript/`, `@3leaps/yamlprims` on npm) implementations, the Python `PyO3/maturin` (`bindings/python/`, `yamlprims` on PyPI) binding, and the [CLI](crates/yamlprims-cli/README.md). See [implementation status](docs/implementation.md), the [v0.5.1 release notes](docs/releases/v0.5.1.md), the [`yaml-test-suite` results](docs/yaml-test-suite.md), the [libyaml migration guide](docs/migrating-from-libyaml.md), and the [benchmarks and containment evidence](docs/benchmarks/README.md) for current coverage
and remaining work.

## What we are building

- **Memory-safe YAML reading and writing:** a safe alternative to `libyaml`-backed loaders and dumpers for YAML 1.2.2 Core data, in Rust, pure Go, native TypeScript and Python. Loading is bounded by validated resource limits across strings, byte slices, and readers (`from_str`, `load_bytes`, and `v0.3.0+` `from_slice` / `from_reader` / `load_reader` in Rust; `Load`, `LoadBytes`, and `v0.3.0+` `LoadReader` / `Unmarshal` / `UnmarshalReader` in Go; `load` and `v0.3.0+` `parse` / `parseAll` in TypeScript; `load` and `v0.3.0+` `safe_load` / `safe_load_all` in Python); writing is deterministic 2-space block-first Core emission (`emit` / `emit_all` / `to_string` and `v0.3.0+` `emit_writer` / `emit_all_writer` / `to_writer` in Rust, `Emit` / `EmitAll` / `Marshal` and `v0.3.0+` `EmitWriter` / `EmitAllWriter` / `MarshalWriter` in Go, `dump` / `dumpAll` and `v0.3.0+` `stringify` / `stringifyAll` in TypeScript, `dump` / `dump_all` and `v0.3.0+` `safe_dump` / `safe_dump_all` in Python, `yamlprims emit` on the CLI) with `CompatQuoting::Yaml11Safe` by default, so strings such as `yes`, `on`, `010` or `1:30` are quoted and stay strings for YAML 1.1 readers. See the [libyaml migration guide](docs/migrating-from-libyaml.md) for side-by-side replacements and semantic differences.
- **YAML 1.1 → YAML 1.2.2 Core migration lint (`v0.3.0+`):** `lint_yaml11` (Rust and Python), `LintYAML11` (Go), `lintYaml11` (TypeScript), `encode_lint` (`yamlprims-lint/1`), and `yamlprims check --lint-yaml11 [--format=text|json]` (CLI) inspect YAML streams for four closed classes of unquoted YAML 1.1 compatibility hazards (`yaml11_boolean`, `yaml11_number`, `yaml11_sexagesimal`, `yaml11_merge_key`) with exact source spans and structured paths.
- **YAML to canonical JSON:** strict RFC 7493 I-JSON projection (`load_ijson` / `encode_ijson` in Rust, `LoadIJSON` / `EncodeIJSON` in Go, `loadIjson` in TypeScript, `load_ijson` in Python, `yamlprims dump --ijson` on the CLI) admits only single documents with string keys, finite numbers within the interoperable ranges and no Unicode noncharacters, so its output can be canonicalized with RFC 8785 JCS by [canonprims](https://github.com/3leaps/canonprims) (see [Reading, writing and canonical JSON](#reading-writing-and-canonical-json) and the [YAML + JSON canonical digest pair guide](https://github.com/3leaps/canondocs/blob/main/docs/guides/yaml-json-digest-pair.md)).
- **Strict YAML 1.2.2 Core Schema data layer:** Owned values with exact 128-bit integers (`i128::MIN..=u128::MAX`), IEEE 754 `f64` floats, arbitrary mapping keys (`Value::key_eq`), retained non-core tags (`UnknownTags::Preserve` by default or `UnknownTags::Reject`), and strict flow/block indentation ([ADR-0003](docs/decisions/ADR-0003-strict-indentation.md)). YAML 1.1 boolean words (`yes`, `no`, `on`, `off`, `y`, `n`) resolve as plain strings.
- **Explicit duplicate-key, `NaN`-key and merge policies:** Duplicate mapping keys are always rejected (`ErrorKind::DuplicateKey` with `RelatedRole::FirstDefinition`), `NaN` keys are rejected (`ErrorKind::InvalidKey`), and `<<` merge directives default to `MergeKeys::Reject` with explicit opt-in `MergeKeys::Apply` or `MergeKeys::AsKey` ([ADR-0001](docs/decisions/ADR-0001-explicit-merge-policy.md)).
- **Source locations, provenance and closed syntax taxonomy:** Byte/line/column spans, `Via::Alias` and `Via::Merge` provenance, boxed `Error` ownership ([DDR-0002](docs/decisions/DDR-0002-boxed-error-ownership.md)), and a closed 81-code `SyntaxKind` vocabulary shared across generic loading, typed `serde::Deserialize` (`from_str`, `from_str_with`, `from_node`), and canonical `yamlprims-value/1` wire output.
- **Finite resource budgets before materialization:** 12 validated resource limits (`Limits`), including combined source collection depth, bytes-only anchor registration, capacity-before-copy merge admission, and output-byte preflight ([SecDR-0001](docs/decisions/SecDR-0001-resource-and-native-boundaries.md)).
- **Memory-safe `Profile B` implementations and isolated M2 bindings ([ADR-0002](docs/decisions/ADR-0002-library-first-workspace.md), [ADR-0004](docs/decisions/ADR-0004-profile-b-go-twin-and-wasm-pyo3-bindings.md)):**
  - **Rust (`crates/yamlprims`, `crates/yamlprims-cli`):** `#![forbid(unsafe_code)]` library and thin CLI (`check`, `dump`, `emit`), backed by safe-Rust `granit-parser =2.0.0`.
  - **Go (`yaml/` in root `go.mod`, `github.com/3leaps/yamlprims/yaml`):** Pure-Go twin (`CGO_ENABLED=0`, standard library only, zero `cgo`) locked to the same `yamlprims-value/1` wire contract and `structcorpus` conformance pin.
  - **TypeScript ([`bindings/typescript/`](bindings/typescript/README.md), `@3leaps/yamlprims`):** Native TypeScript implementation ([ADR-0006](docs/decisions/ADR-0006-native-typescript-implementation.md)) with zero runtime dependencies, zero WebAssembly, zero `eval`/`Function`, and zero Node-only imports (runs under strict CSP and in edge worker runtimes).
  - **Python ([`bindings/python/`](bindings/python/README.md), `yamlprims`):** Standalone `PyO3/maturin` (`abi3-py310`, `#![forbid(unsafe_code)]` in crate, crossing CPython's C-extension ABI via `PyO3`) binding isolated from the root Cargo workspace.

The Rust implementation uses `granit-parser` as its internal event source; the pure-Go twin implements its own standard-library scanner/parser and resolver against the applicable `yamlprims` specification semantics and [ADR-0004](docs/decisions/ADR-0004-profile-b-go-twin-and-wasm-pyo3-bindings.md). `yamlprims` owns the value, policy and error contract; it does not expose backend types or promise drop-in compatibility with YAML 1.1 or `unsafe-libyaml`-backed loaders. Runtime scope covers M1–M3 plus the M4 migration lint (`v0.3.0+`): loading and bounded reader/writer ergonomics, validation, typed `serde::Deserialize` / `serde::Serialize` and Go `Unmarshal` / `Marshal`, canonical `yamlprims-value/1` wire encoding and symmetric `decode_wire`, plain JSON projection (`encode_plain` / `to_plain`, plus `v0.3.0+` `parse` / `safe_load`), deterministic 2-space block-first Core YAML emission (`emit` / `Emit` / `dump`, plus `v0.3.0+` `stringify` / `safe_dump` with `CompatQuoting::Yaml11Safe` default), strict RFC 7493 I-JSON projection (`encode_ijson` / `EncodeIJSON` / `loadIjson` / `load_ijson`), YAML 1.1 migration lint (`v0.3.0+` `lint_yaml11` / `LintYAML11` / `lintYaml11` and `yamlprims-lint/1`), and checked caller-tree constructors (`spec-v1.6`, [ADR-0005](docs/decisions/ADR-0005-data-layer-emitter-and-ijson-projection.md)), while incremental document iteration and the Failsafe schema remain consumer-gated. It performs no includes, environment interpolation or network access.

## Status and participation

Current specification: [Revision 1.9](docs/spec/yamlprims-spec.md)
(`SPEC_VERSION` `1.9`; `v0.5.1` implements the full revision `1.9` contract
across Rust, pure Go, native TypeScript per
[ADR-0006](docs/decisions/ADR-0006-native-typescript-implementation.md),
Python, and the CLI). Latest tagged specification:
[**spec-v1.9**](https://github.com/3leaps/yamlprims/tree/spec-v1.9).
Earlier specification tags (`spec-v1.0` through `spec-v1.7`) and their file digests remain immutable, including
historical draft-status wording. A specification tag may include in-development
Rust source; it does not imply a crate release, API freeze or conformance of
that source to every requirement.
Existing corpus profiles remain bound to their cited specification revision.
GitHub release publication is separate from specification tagging.
See [the roadmap and acceptance gates](docs/build-spec.md#delivery-gates) and
[open design items](docs/design-review.md).
The [release procedure](docs/releases.md) covers signed specification and code release tags and
package-publication timing.

Feedback on examples, semantic boundaries and acceptance criteria is welcome.
Please state the specification section and expected behavior when proposing a
change. We will qualify the implementation against pinned, independently reviewed
test material, including [structcorpus](https://github.com/3leaps/structcorpus).

```sh
make check         # checks the specification release; no Rust toolchain required
make test-rust     # runs the included core, truth, wire and stack regressions
make test-go       # runs the pure-Go twin unit, admission, truth and wire tests
make crosscheck    # verifies Rust and Go byte-for-byte wire, round-trip and plain parity
make yaml-test-suite # runs pinned yaml-test-suite (data-2022-01-17) against Rust, Go, and TypeScript
make ts-check      # builds and tests the native @3leaps/yamlprims package and verifies corpus parity
make python-check  # builds and tests the yamlprims abi3 wheel and verifies corpus parity
```

### `yaml-test-suite` (`data-2022-01-17`, 402 cases)

| Engine / Binding | Valid accepted (equal `in.json`) | Valid accepted (no `in.json`) | Valid accepted (diff) | Valid refused | Invalid refused | Invalid accepted |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Rust core (`yamlprims`) | 277 | 27 | 2 (`JEF9/02`, `L24T/01`) | 2 (`2JQS`, `X38W`) | 94 | 0 |
| Pure Go twin (`github.com/3leaps/yamlprims/yaml`) | 277 | 27 | 2 (`JEF9/02`, `L24T/01`) | 2 (`2JQS`, `X38W`) | 94 | 0 |
| Native TypeScript (`@3leaps/yamlprims`) | 277 | 27 | 2 (`JEF9/02`, `L24T/01`) | 2 (`2JQS`, `X38W`) | 94 | 0 |
| Python `PyO3` (`yamlprims`)\* | 277 | 27 | 2 (`JEF9/02`, `L24T/01`) | 2 (`2JQS`, `X38W`) | 94 | 0 |

\* Python `PyO3` wraps the Rust core (`crates/yamlprims`) and is not an independent parser engine; Rust, pure Go, and native TypeScript are three independent parser implementations. See [docs/yaml-test-suite.md](docs/yaml-test-suite.md) for details of the four listed cases and reproduction steps.

## Reading, writing and canonical JSON

The CLI reads YAML, writes canonical Core YAML, and projects to I-JSON for a
JCS canonicalizer such as [canonprims](https://github.com/3leaps/canonprims):

```sh
$ printf 'b: 2\na: [1.0, 1e21]\non: yes\n' > config.yaml
$ yamlprims dump --ijson config.yaml
{"b":2,"a":[1,1e+21],"on":"yes"}
$ yamlprims dump --ijson config.yaml | canonprims jcs
{"a":[1,1e+21],"b":2,"on":"yes"}
```

The same from Python (`pip install yamlprims`; `safe_load` / `safe_dump` in `v0.3.0+`):

```python
import yamlprims

value = yamlprims.safe_load("name: demo\nenabled: on\nports: [80, 443]\n")  # v0.3.0+
# {'name': 'demo', 'enabled': 'on', 'ports': [80, 443]}
print(yamlprims.safe_dump(value), end="")  # v0.3.0+ (or yamlprims.dump(value) in v0.2.0+)
# name: demo
# enabled: 'on'
# ports:
#   - 80
#   - 443
yamlprims.load_ijson("b: 2\na: [1.0, 1e21]\n")  # '{"b":2,"a":[1,1e+21]}'
```

## License

Code and general documentation: [MIT](LICENSE-MIT) OR
[Apache-2.0](LICENSE-APACHE) (with [NOTICE](NOTICE)). The normative specification under `docs/spec/` is
[CC0-1.0](docs/spec/LICENSE). Upstream material retains its own notices.
