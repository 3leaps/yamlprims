# `yaml-test-suite` Results (`data-2022-01-17`)

`yamlprims` runs the pinned [`yaml/yaml-test-suite`](https://github.com/yaml/yaml-test-suite)
snapshot in CI against all three independent engines — the Rust reference core,
the pure-Go twin, and the native TypeScript engine — and verifies byte-for-byte
wire parity across all `402` cases (`308` valid: `279` with `in.json` and `29`
without `in.json`; `94` invalid).

- **Pinned release:** tag `data-2022-01-17` (tag object `5f49729577242103ae23838ac2ad4d9145aec126`, commit `6e6c296ae9c9d2d5c4134b4b64d01b29ac19ff6f`)
- **Committed pin and known differences:** [`conformance/pins/yaml-test-suite-2022-01-17.json`](../conformance/pins/yaml-test-suite-2022-01-17.json)
- **Runner:** [`scripts/yaml-test-suite.sh`](../scripts/yaml-test-suite.sh) / [`conformance/scripts/yaml_test_suite.py`](../conformance/scripts/yaml_test_suite.py) (reads suite files as raw bytes; fails closed if the observed difference or refusal set changes in either direction)

## Per-Engine Summary

| Engine / Binding | Valid accepted (equal `in.json` value) | Valid accepted (no `in.json`) | Valid accepted (different value) | Valid refused | Invalid refused | Invalid accepted |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Rust core (`yamlprims`) | 277 | 27 | 2 (`JEF9/02`, `L24T/01`) | 2 (`2JQS`, `X38W`) | 94 | 0 |
| Pure Go twin (`github.com/3leaps/yamlprims/yaml`) | 277 | 27 | 2 (`JEF9/02`, `L24T/01`) | 2 (`2JQS`, `X38W`) | 94 | 0 |
| Native TypeScript (`@3leaps/yamlprims`) | 277 | 27 | 2 (`JEF9/02`, `L24T/01`) | 2 (`2JQS`, `X38W`) | 94 | 0 |
| Python `PyO3` (`yamlprims`)\* | 277 | 27 | 2 (`JEF9/02`, `L24T/01`) | 2 (`2JQS`, `X38W`) | 94 | 0 |

\* The Python `PyO3` row runs the Rust core (`crates/yamlprims`) through its
binding; it is not an independent parser engine. Rust, pure Go, and native
TypeScript ([ADR-0006](decisions/ADR-0006-native-typescript-implementation.md))
are three independent parser implementations, and all four produce byte-identical
`yamlprims-value/1` wire output across all `402` cases.

## Known Differences (4 of 402 cases)

Every case below is recorded in
[`conformance/pins/yaml-test-suite-2022-01-17.json`](../conformance/pins/yaml-test-suite-2022-01-17.json).
CI fails if any new difference or refusal appears **or** if any listed difference
or refusal disappears.

| Case | Category | Spec section | Direction and detail |
| --- | --- | --- | --- |
| `JEF9/02` | Valid accepted, different value | `spec-v1.9 §7.2` | Input `- \|+\n   ` (no trailing LF): `yaml-test-suite` `in.json` expects `["\n"]` (the value `yamlprims` `v0.3.x` gave), while `yamlprims` `v0.4.0+` loads `[""]`, matching YAML 1.2.2 production [165] and reproduced `libyaml` `0.2.5`, `PyYAML` `6.0.5` (`SafeLoader`/`CSafeLoader`), and `gopkg.in/yaml.v3` `v3.0.1`. |
| `L24T/01` | Valid accepted, different value | `spec-v1.9 §7.2` | Input `foo: \|\n  x\n   ` (no trailing LF): `yaml-test-suite` `in.json` expects `{"foo": "x\n \n"}` (the value `yamlprims` `v0.3.x` gave), while `yamlprims` `v0.4.0+` loads `{"foo": "x\n "}`, matching YAML 1.2.2 production [171] and reproduced `libyaml` `0.2.5`, `PyYAML` `6.0.5` (`SafeLoader`/`CSafeLoader`), and `gopkg.in/yaml.v3` `v3.0.1`. |
| `2JQS` | Valid refused | `spec-v1.9 §5.2` | Duplicate null mapping keys. Marked valid in `yaml-test-suite`; refused by `yamlprims` as `DuplicateKey`. |
| `X38W` | Valid refused | `spec-v1.9 §5.2` | Duplicate complex mapping keys. Marked valid in `yaml-test-suite`; refused by `yamlprims` as `DuplicateKey`. |

## Reproducing Locally

```sh
# Downloads the pinned archive to a temporary directory outside the repo,
# verifies its SHA-256 against conformance/pins/yaml-test-suite-2022-01-17.json,
# and grades both the Rust core and the pure-Go twin:
make yaml-test-suite

# Or reuse an already-downloaded copy of the pinned archive:
YAML_TEST_SUITE_ARCHIVE=/path/to/yaml-test-suite-6e6c296.tar.gz make yaml-test-suite
```
