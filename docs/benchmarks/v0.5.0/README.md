# `yamlprims` `v0.5.0`: Within-Language Load Benchmarks and Native TypeScript Transition

This page records performance and memory measurements for `yamlprims` `v0.5.0`
(Rust `yamlprims` `0.5.0`, pure-Go `github.com/3leaps/yamlprims` `v0.5.0`, and
native TypeScript `@3leaps/yamlprims` `0.5.0`). `v0.5.1` was not re-measured; it
makes no changes to any engine or binding runtime source.

For adversarial containment (`alias-pyramid`, `anchor-churn`, `deep-nesting`,
where both `yamlprims` drivers refused all hostile inputs within configured
budgets) and YAML 1.1 → YAML 1.2.2 Core divergence evidence, see
[`../v0.3.0/README.md`](../v0.3.0/README.md). Throughput measurements on benign
inputs are not evidence of adversarial safety.

## 1. Within-Language Repeat-Loop Load Comparison (`docpresser` `v0.3.0`)

`docpresser` runs each loader in a separate process on the same generated
inputs, verifies the loaded values against the generator's expected result, and
reports median throughput, interquartile variation, and peak process memory.
All `72` raw trial records (including per-iteration `samples_ns` nanosecond
durations, quartile rates, child peak RSS in bytes, input digests, and driver
digests) are published alongside this report in [`load.ndjson`](load.ndjson)
(SHA-256 `3a5a4bfc0e0a100e7eb0f190e7ec1fd9f5e805ccddea984d7a9851345a59f0ef`). You can verify [`load.ndjson`](load.ndjson) or rerun
the comparison on your own machine from the released `docpresser` `v0.3.0` tag
using the commands below. The tables include every measured workload and size,
including cases where `yamlprims` took longer.

On this host, Go and Rust `yamlprims` had higher median throughput on the flat
`wide` mappings and lower median throughput on the nested `k8s` deployment lists
and `openapi` documents than their respective counterparts. The native
TypeScript implementation had lower median throughput than `js-yaml` on all nine
inputs. The Rust `yamlprims` driver recorded lower whole-child peak RSS across
all nine inputs; the Go `yamlprims` driver recorded higher whole-child peak RSS
than `gopkg.in/yaml.v3` across all nine inputs, and the native TypeScript
driver recorded higher whole-child peak RSS than `js-yaml` on eight of the nine
inputs (lower on `wide` `8 MiB`).

### Run Environment

| Item | Value |
| --- | --- |
| `docpresser` | `v0.3.0` (signed tag object `eb4141ca4036`, commit `ce5412482e9ada2894262a9715451ad205a824d9`, `dirty: false`) |
| Harness source digests | `experiments/yaml-load/bench.py` (`827cd56d16c175830e747d4aa6873529fb168424ec873a7b6126a57d697dd379`), `experiments/yaml-load/workloads.py` (`a57774c1c2b94785d6f984899d07e5c4c6d6d944e8be2c44d1defe61ab16e731`) |
| Raw sample artifact | [`load.ndjson`](load.ndjson) (`72` trials, `1,512` timed loads; SHA-256 `3a5a4bfc0e0a100e7eb0f190e7ec1fd9f5e805ccddea984d7a9851345a59f0ef`) |
| Host hardware class | Apple M2 Max SoC, 12-core CPU (8 performance + 4 efficiency cores, `arm64`), 64 GiB unified memory |
| Host OS / platform | macOS 27.3 (`macOS-27.3-arm64-arm-64bit`) |
| Host load averages (1, 5, 15 min across 12 logical CPUs) | `13.58`, `13.28`, `14.40` before driver builds; `23.04`, `15.68`, `15.23` at `bench.py` launch immediately after driver builds; `7.42`, `7.68`, `9.49` after `bench.py` completion and report validation |
| Toolchains | `rustc 1.89.0 (29483883e 2025-08-04)`, `go version go1.27.5 darwin/arm64`, Node.js `v22.23.4`, `Python 3.12.13` (coordinator) |
| Rust pair | `yamlprims-rust` (`yamlprims` `=0.5.0`) vs `serde-yaml-rust` (`serde_yaml` `0.9.34+deprecated`) |
| Go pair | `yamlprims-go` (`github.com/3leaps/yamlprims` `v0.5.0`) vs `go-yamlv3` (`gopkg.in/yaml.v3` `v3.0.1`) |
| TypeScript pair (Node.js) | `yamlprims-ts` (`@3leaps/yamlprims` `0.5.0` native TypeScript) vs `node-yaml` (`js-yaml` `4.1.0`) |

### Methodology and Protocol

Measurements are produced out of process by
[`3leaps/docpresser`](https://github.com/3leaps/docpresser)
(`experiments/yaml-load`), running each engine serially in its own child
process:

- **Warmups and samples:** Each `(workload, size, engine)` cell runs in a fresh
  child process with **3 warmups** followed by **21 timed loads** and a `900 s`
  child timeout. Process startup, fixture generation, SHA-256 value-tree
  verification, and result serialization happen outside the timed region.
- **Equivalence check:** Every warmup and timed load must produce the same
  compact sorted-key UTF-8 JSON SHA-256 digest as the generator's expected value
  tree; any mismatch fails the run.
- **API boundary:** Byte-oriented APIs (`yamlprims` Rust, `serde_yaml`,
  `yamlprims` Go, `gopkg.in/yaml.v3`, and `@3leaps/yamlprims` native TypeScript)
  receive the raw UTF-8 byte buffer; `js-yaml` and `PyYAML` decode UTF-8 once
  before timing. All `yamlprims` engines run with their default `Limits`
  (`max_input_bytes: 8 MiB`, `max_depth: 128`, `max_nodes: 250,000`,
  `max_expanded_nodes: 100,000`, `max_owned_bytes: 64 MiB`) and duplicate-key
  rejection enabled.
- **Rate and dispersion rule:** Each sample rate divides the exact input size
  (`1`, `4`, or `8 MiB`) by elapsed seconds. Tables report the inclusive first
  quartile (`Q1`), `Median`, inclusive third quartile (`Q3`), and interquartile
  range (`IQR = Q3 - Q1`) in `MiB/s`. Any cell with `IQR > 20%` of its median is
  marked `High` in the `Dispersion` column, retained in the table, and excluded
  (together with any pair containing it) from comparative speed claims. None of
  the 54 within-language comparison rows in §§1.1–1.3 exceeded the 20%
  dispersion threshold.
- **Within-language scope:** Comparisons are strictly within each language and
  runtime (`yamlprims` Rust vs `serde_yaml`, `yamlprims` Go vs
  `gopkg.in/yaml.v3`, and `@3leaps/yamlprims` native TypeScript vs `js-yaml`).
  Rows where `yamlprims` is slower carry the same weight as rows where it is
  faster.

### Workloads and Deterministic Fixture Digests

Each fixture is a deterministic single-document ASCII YAML file with quoted
string keys, no anchors or aliases, and one trailing comment padding the final
bytes to reach `1 MiB` (`1,048,576` bytes), `4 MiB` (`4,194,304` bytes), or
`8 MiB` (`8,388,608` bytes) exactly:

- **`k8s`:** Number of deployment maps in one top-level list with labels,
  20-entry rollout history annotations, and pod specs by size — `1 MiB` (`521`),
  `4 MiB` (`2,084`), `8 MiB` (`4,169`).
- **`openapi`:** Number of `/v1/items/<id>` paths in one `"paths"` mapping with
  nested response schemas and 14-line block descriptions by size — `1 MiB`
  (`484`), `4 MiB` (`1,937`), `8 MiB` (`3,874`).
- **`wide`:** Number of `setting_<id>` sibling keys in one flat top-level
  configuration mapping of mixed integer, boolean, and URL-list scalars by
  size — `1 MiB` (`5,855`), `4 MiB` (`23,399`), `8 MiB` (`46,782`).

| Workload | MiB | Bytes | Records / keys | Input YAML SHA-256 | Expected normalized JSON SHA-256 |
| --- | ---: | ---: | ---: | --- | --- |
| `k8s` | 1 | 1,048,576 | 521 | `bf4c13c966ce9f795ed23d7d452bd79225c794d5c49860846bc58546a489ff4d` | `44547833748d353f77ed459d85e366913a656eacb1d4dba1951d8f5178ca7da4` |
| `k8s` | 4 | 4,194,304 | 2,084 | `e60f844980b31872e16834ff3202cb75d4e8a61b8cde114466f22b58ab5591d5` | `69fab5515b64554236882c934c228fe9cf016cbbc814513d354adba736fcaa45` |
| `k8s` | 8 | 8,388,608 | 4,169 | `a6b5ad2bab71db1ff86e6b06c56d3de5c23e62a23f6ee39e13453bfa1b672571` | `c449b1263f941998c7a42efc2f69e5ccdd292247cf13169415c95b6eea07bf17` |
| `openapi` | 1 | 1,048,576 | 484 | `44cb5d77ff81cd55d768aef5bb240785f27e624f6f931e2cd0333f6d0c906322` | `4f3dbd16aede419841a7dd4f88e3eb0bc1494208d6d16d0e96d7b9cc969176fd` |
| `openapi` | 4 | 4,194,304 | 1,937 | `794bc02b599d167a794eb2d7fcfa44c7751c0cb37431ab37b10f68c4ad43ccf2` | `da7ba25ead9b7dfbede8ee39df1245d104f1e0879a840be09f2bdf6ebf48239c` |
| `openapi` | 8 | 8,388,608 | 3,874 | `5e1b542546aca92e93ec76680eac3eadc7c880a1f45343691002534405141a9c` | `f81bf1a1ab8537e61859701d147106c7a167de279c3b49caaa648221b6b27283` |
| `wide` | 1 | 1,048,576 | 5,855 | `19a6f80865f1d862d1eb279ddcc4770fe556565597325a840ecb317827d70bf8` | `d25e824e7941391b3925d99e7a96acb35493758ef4b2f490d5e203e4af89aaf4` |
| `wide` | 4 | 4,194,304 | 23,399 | `bcadac0d3b2ce19f51d7be6ac8992a2df19942102ef98685f5e1ad575bf5ef76` | `274a7f24648ca715c64a964acb6a1af25eadf054ab35996fd387d66d0ef30488` |
| `wide` | 8 | 8,388,608 | 46,782 | `a8d8eb2f30d5fc9958b19ba455aef07c410aada44403acc4f92488f08b4655df` | `43457f873a94cf1d9c0c5837c0b213b2b94905847c7cab7f072768d6e6a49d35` |

### Driver Identities

Drivers that share an interpreter entrypoint script (`drivers/node-yaml/driver.mjs`
for `node-yaml` and `yamlprims-ts`, and `drivers/python-yaml/driver.py` for
`python-pyyaml-csafe` and `python-pyyaml-safe`, selected via `--engine`) record
the same entrypoint SHA-256.

| Driver ID | Reported version | Driver binary / entrypoint SHA-256 |
| --- | --- | --- |
| `yamlprims-go` | `v0.5.0` | `b373ee3294117f3d853925b3dc466ee42a3a96c22a5740eaed43ee1cd03cbe0e` |
| `go-yamlv3` | `v3.0.1` | `2cdf8440306a03d98d5543b582d691623ff2772ce1eb20f3012a26ef932e4921` |
| `yamlprims-rust` | `0.5.0` | `d273420d1a239b01f72171cbcc6983f0748727708d65d405547d1dbe8ad3943b` |
| `serde-yaml-rust` | `0.9.34+deprecated` | `b26e9c557d665b3885e4e946179f5b70c10a3bea9c679098c107756ada04ef9a` |
| `python-pyyaml-csafe` | `PyYAML 6.0.3 with libyaml 0.2.5 (python 3.12.13)` | `22c9084d21c76ea63431ca1fd1b03b5f9b2ad614602ebb9881ee87dbbfdd9796` |
| `node-yaml` | `js-yaml 4.1.0 (node v22.23.4)` | `e6b166a68acd4cb4dd30a692b593b6f85923d1fb9a341ce8527ddcb427d75e1f` |
| `yamlprims-ts` | `@3leaps/yamlprims 0.5.0 (node v22.23.4)` | `e6b166a68acd4cb4dd30a692b593b6f85923d1fb9a341ce8527ddcb427d75e1f` |
| `python-pyyaml-safe` | `PyYAML 6.0.3 (python 3.12.13)` | `22c9084d21c76ea63431ca1fd1b03b5f9b2ad614602ebb9881ee87dbbfdd9796` |

### 1.1 Rust (`yamlprims` `0.5.0` vs `serde_yaml` `0.9.34+deprecated`)

| Workload | MiB | Engine | Q1 MiB/s | Median MiB/s | Q3 MiB/s | IQR MiB/s | Child peak MiB | Dispersion |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `k8s` | 1 | `yamlprims-rust` | 55.71 | 56.58 | 57.88 | 2.17 | 15.9 | |
| `k8s` | 1 | `serde-yaml-rust` | 76.39 | 78.13 | 79.66 | 3.27 | 21.2 | |
| `k8s` | 4 | `yamlprims-rust` | 55.72 | 56.16 | 56.63 | 0.92 | 126.6 | |
| `k8s` | 4 | `serde-yaml-rust` | 75.87 | 76.30 | 77.05 | 1.18 | 312.1 | |
| `k8s` | 8 | `yamlprims-rust` | 55.80 | 56.03 | 56.16 | 0.35 | 188.9 | |
| `k8s` | 8 | `serde-yaml-rust` | 75.66 | 77.76 | 78.42 | 2.76 | 636.0 | |
| `openapi` | 1 | `yamlprims-rust` | 58.07 | 58.57 | 59.69 | 1.62 | 15.9 | |
| `openapi` | 1 | `serde-yaml-rust` | 89.49 | 90.81 | 91.74 | 2.25 | 20.7 | |
| `openapi` | 4 | `yamlprims-rust` | 58.81 | 59.25 | 59.92 | 1.12 | 55.4 | |
| `openapi` | 4 | `serde-yaml-rust` | 88.94 | 89.14 | 89.95 | 1.01 | 302.0 | |
| `openapi` | 8 | `yamlprims-rust` | 58.56 | 59.05 | 59.25 | 0.69 | 195.3 | |
| `openapi` | 8 | `serde-yaml-rust` | 88.76 | 89.37 | 89.87 | 1.11 | 637.9 | |
| `wide` | 1 | `yamlprims-rust` | 130.71 | 134.50 | 137.74 | 7.03 | 11.7 | |
| `wide` | 1 | `serde-yaml-rust` | 103.62 | 105.17 | 107.00 | 3.38 | 13.7 | |
| `wide` | 4 | `yamlprims-rust` | 130.86 | 132.99 | 134.71 | 3.84 | 122.1 | |
| `wide` | 4 | `serde-yaml-rust` | 104.52 | 106.39 | 106.84 | 2.32 | 228.5 | |
| `wide` | 8 | `yamlprims-rust` | 128.43 | 130.18 | 131.38 | 2.96 | 372.2 | |
| `wide` | 8 | `serde-yaml-rust` | 104.24 | 104.93 | 105.18 | 0.94 | 485.2 | |

### 1.2 Go (`github.com/3leaps/yamlprims` `v0.5.0` vs `gopkg.in/yaml.v3` `v3.0.1`)

| Workload | MiB | Engine | Q1 MiB/s | Median MiB/s | Q3 MiB/s | IQR MiB/s | Child peak MiB | Dispersion |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `k8s` | 1 | `yamlprims-go` | 16.70 | 17.84 | 18.10 | 1.40 | 33.9 | |
| `k8s` | 1 | `go-yamlv3` | 42.90 | 46.26 | 47.47 | 4.57 | 26.4 | |
| `k8s` | 4 | `yamlprims-go` | 18.34 | 18.46 | 18.67 | 0.33 | 106.9 | |
| `k8s` | 4 | `go-yamlv3` | 46.06 | 46.20 | 46.81 | 0.75 | 80.5 | |
| `k8s` | 8 | `yamlprims-go` | 18.58 | 18.72 | 18.90 | 0.33 | 194.9 | |
| `k8s` | 8 | `go-yamlv3` | 46.14 | 46.88 | 47.25 | 1.11 | 161.9 | |
| `openapi` | 1 | `yamlprims-go` | 17.48 | 17.60 | 17.81 | 0.33 | 33.6 | |
| `openapi` | 1 | `go-yamlv3` | 54.47 | 54.82 | 55.80 | 1.33 | 25.4 | |
| `openapi` | 4 | `yamlprims-go` | 19.19 | 19.25 | 19.50 | 0.31 | 103.2 | |
| `openapi` | 4 | `go-yamlv3` | 50.73 | 51.05 | 52.22 | 1.49 | 71.8 | |
| `openapi` | 8 | `yamlprims-go` | 19.08 | 19.30 | 19.54 | 0.46 | 203.2 | |
| `openapi` | 8 | `go-yamlv3` | 40.53 | 41.04 | 42.03 | 1.50 | 163.3 | |
| `wide` | 1 | `yamlprims-go` | 41.03 | 42.98 | 44.49 | 3.46 | 24.5 | |
| `wide` | 1 | `go-yamlv3` | 12.67 | 12.91 | 13.04 | 0.36 | 20.2 | |
| `wide` | 4 | `yamlprims-go` | 45.81 | 46.19 | 46.61 | 0.80 | 69.5 | |
| `wide` | 4 | `go-yamlv3` | 3.58 | 3.61 | 3.64 | 0.06 | 56.1 | |
| `wide` | 8 | `yamlprims-go` | 44.82 | 45.72 | 45.99 | 1.17 | 126.9 | |
| `wide` | 8 | `go-yamlv3` | 1.78 | 1.82 | 1.83 | 0.05 | 89.8 | |

### 1.3 TypeScript on Node.js (`@3leaps/yamlprims` `0.5.0` vs `js-yaml` `4.1.0`)

| Workload | MiB | Engine | Q1 MiB/s | Median MiB/s | Q3 MiB/s | IQR MiB/s | Child peak MiB | Dispersion |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `k8s` | 1 | `yamlprims-ts` | 7.64 | 8.08 | 8.21 | 0.57 | 166.5 | |
| `k8s` | 1 | `node-yaml` | 111.23 | 116.19 | 121.13 | 9.90 | 114.5 | |
| `k8s` | 4 | `yamlprims-ts` | 8.01 | 8.06 | 8.24 | 0.23 | 321.7 | |
| `k8s` | 4 | `node-yaml` | 125.69 | 127.25 | 129.02 | 3.33 | 176.2 | |
| `k8s` | 8 | `yamlprims-ts` | 8.12 | 8.22 | 8.31 | 0.19 | 505.9 | |
| `k8s` | 8 | `node-yaml` | 120.14 | 127.22 | 130.23 | 10.09 | 216.1 | |
| `openapi` | 1 | `yamlprims-ts` | 7.96 | 8.06 | 8.12 | 0.16 | 168.1 | |
| `openapi` | 1 | `node-yaml` | 136.53 | 139.60 | 150.11 | 13.58 | 126.2 | |
| `openapi` | 4 | `yamlprims-ts` | 8.12 | 8.16 | 8.25 | 0.12 | 335.8 | |
| `openapi` | 4 | `node-yaml` | 147.28 | 152.26 | 154.32 | 7.04 | 222.6 | |
| `openapi` | 8 | `yamlprims-ts` | 7.84 | 7.97 | 8.06 | 0.22 | 531.3 | |
| `openapi` | 8 | `node-yaml` | 128.67 | 144.84 | 146.75 | 18.09 | 263.9 | |
| `wide` | 1 | `yamlprims-ts` | 16.26 | 16.54 | 16.82 | 0.56 | 147.1 | |
| `wide` | 1 | `node-yaml` | 116.54 | 125.24 | 126.87 | 10.32 | 110.7 | |
| `wide` | 4 | `yamlprims-ts` | 16.28 | 16.54 | 16.61 | 0.33 | 247.2 | |
| `wide` | 4 | `node-yaml` | 117.05 | 122.74 | 126.84 | 9.79 | 186.5 | |
| `wide` | 8 | `yamlprims-ts` | 15.40 | 15.79 | 16.46 | 1.05 | 266.2 | |
| `wide` | 8 | `node-yaml` | 112.94 | 123.43 | 125.48 | 12.54 | 296.7 | |

### 1.4 Unpaired Runner Output (`PyYAML` — Not a Comparison)

No `yamlprims` Python wheel measurement exists in this run, and this block is
not a comparison. `docpresser` `v0.3.0`'s eight-driver `experiments/yaml-load`
runner also records `PyYAML` `6.0.3` (`CSafeLoader` with `libyaml` `0.2.5` and
pure-Python `SafeLoader` on `Python 3.12.13`); those 18 rows are reproduced here
so every trial in [`load.ndjson`](load.ndjson) appears on this page, including
the three `High` dispersion `python-pyyaml-csafe` cells (`k8s` `8 MiB` and
`openapi` `4` and `8 MiB`).

| Workload | MiB | Engine | Q1 MiB/s | Median MiB/s | Q3 MiB/s | IQR MiB/s | Child peak MiB | Dispersion |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `k8s` | 1 | `python-pyyaml-csafe` | 17.04 | 17.52 | 17.85 | 0.81 | 39.5 | |
| `k8s` | 1 | `python-pyyaml-safe` | 1.45 | 1.46 | 1.47 | 0.02 | 43.4 | |
| `k8s` | 4 | `python-pyyaml-csafe` | 11.62 | 13.75 | 14.13 | 2.51 | 89.2 | |
| `k8s` | 4 | `python-pyyaml-safe` | 1.40 | 1.41 | 1.44 | 0.04 | 113.6 | |
| `k8s` | 8 | `python-pyyaml-csafe` | 10.02 | 12.41 | 12.77 | 2.75 | 185.4 | High |
| `k8s` | 8 | `python-pyyaml-safe` | 1.35 | 1.36 | 1.39 | 0.04 | 201.4 | |
| `openapi` | 1 | `python-pyyaml-csafe` | 18.18 | 18.66 | 18.84 | 0.66 | 39.0 | |
| `openapi` | 1 | `python-pyyaml-safe` | 1.75 | 1.76 | 1.77 | 0.02 | 43.5 | |
| `openapi` | 4 | `python-pyyaml-csafe` | 12.00 | 12.82 | 14.61 | 2.60 | 86.3 | High |
| `openapi` | 4 | `python-pyyaml-safe` | 1.64 | 1.69 | 1.71 | 0.07 | 110.0 | |
| `openapi` | 8 | `python-pyyaml-csafe` | 10.18 | 12.25 | 12.83 | 2.65 | 171.0 | High |
| `openapi` | 8 | `python-pyyaml-safe` | 1.62 | 1.65 | 1.69 | 0.07 | 194.4 | |
| `wide` | 1 | `python-pyyaml-csafe` | 35.34 | 36.15 | 37.26 | 1.92 | 33.1 | |
| `wide` | 1 | `python-pyyaml-safe` | 2.47 | 2.63 | 2.66 | 0.18 | 35.0 | |
| `wide` | 4 | `python-pyyaml-csafe` | 33.39 | 33.98 | 34.73 | 1.34 | 69.0 | |
| `wide` | 4 | `python-pyyaml-safe` | 2.57 | 2.61 | 2.63 | 0.06 | 77.7 | |
| `wide` | 8 | `python-pyyaml-csafe` | 30.80 | 31.26 | 32.19 | 1.39 | 133.9 | |
| `wide` | 8 | `python-pyyaml-safe` | 2.59 | 2.62 | 2.64 | 0.05 | 140.0 | |

### Limits of the Comparison and Unmeasured Surfaces

- **Untyped value-tree construction only:** Every driver materializes a fresh
  in-memory untyped value tree (`yamlprims::Value`, `serde_yaml::Value`, Go
  `any`, JavaScript objects/arrays). Typed struct deserialization, streaming
  event iteration, emission (`emit` / `dump`), and YAML 1.1 linting are not
  measured by this suite.
- **Synthetic ASCII without anchors or complex Unicode:** Inputs use ASCII
  scalars and quoted keys without anchors, aliases, merge keys, multi-document
  streams, or non-ASCII UTF-8 validation paths, up to `yamlprims`'s default
  `8 MiB` input ceiling.
- **Whole-child peak RSS:** Reported peak RSS (`Child peak MiB`) is the
  operating system's high-water mark for the entire child process across input
  loading, 3 warmups, 21 timed loads, runtime garbage collection, and JSON
  digest verification; it does not isolate single-parse heap allocations.
- **Not measured here:**
  - The `yamlprims` Python wheel (`PyO3/maturin` on PyPI); `PyYAML` appears only
    in §1.4's unpaired runner block above and never in any comparison table or
    ratio until the `yamlprims` Python wheel is measured under the same
    protocol.
  - Alternative pure-Rust YAML 1.2 loaders beyond `serde_yaml`.
  - Linux `x86_64` or `aarch64` repeat-loop throughput and RSS (all numbers on
    this page come from macOS `darwin/arm64`).

### Reproducing and Verifying from `docpresser` `v0.3.0`

From a clean detached checkout of the signed `3leaps/docpresser` `v0.3.0` tag
(`ce5412482e9ada2894262a9715451ad205a824d9`), outside the `yamlprims` working tree:

```sh
git tag -v v0.3.0
git checkout --detach v0.3.0

# Optional: verify the committed load.ndjson artifact directly against
# docpresser v0.3.0's deterministic fixture generator and quartile checks:
python3 experiments/yaml-load/report.py /path/to/yamlprims/docs/benchmarks/v0.5.0/load.ndjson >/dev/null

# Full rerun on your own host:
mkdir -p bin
for name in yamlprims-go go-yamlv3; do
    (cd "drivers/$name" && go build -o "../../bin/driver-$name" .) || exit 1
done
for name in yamlprims-rust serde-yaml-rust; do
    (cd "drivers/$name" && cargo build --locked --release) || exit 1
done
work=$(mktemp -d)
python3.12 -m venv "$work/py"
"$work/py/bin/python" -m pip install --only-binary=:all: PyYAML==6.0.3
"$work/py/bin/python" -c 'from yaml import SafeLoader, CSafeLoader'
(cd drivers/node-yaml && npm ci --ignore-scripts --include=optional)
cd experiments/yaml-load
"$work/py/bin/python" -m unittest -q
"$work/py/bin/python" check_drivers.py --python "$work/py/bin/python"
"$work/py/bin/python" bench.py --python "$work/py/bin/python" --out "$work/load.ndjson" --warmups 3 --iterations 21 --timeout 900
"$work/py/bin/python" report.py "$work/load.ndjson" > "$work/load.md"
```

---

## 2. TypeScript: WebAssembly (`v0.4.0`) vs Native TypeScript (`v0.5.0`, ADR-0006)

[ADR-0006](../../decisions/ADR-0006-native-typescript-implementation.md) required
measuring throughput and peak memory of the native TypeScript implementation
against the `v0.4.0` WebAssembly package before the swap (threshold: neither
metric more than 2x worse than WebAssembly).

Measured on Apple M2 Max SoC (12-core CPU: 8 performance + 4 efficiency cores,
`darwin/arm64`, 64 GiB unified memory) under Node.js `v22.23.4`,
one fresh Node.js process per engine/profile with `/usr/bin/time -l` for
process peak RSS (`ru_maxrss`) and 1 warmup + 5 timed iterations (median
reported):

| Workload | Input size | `v0.4.0` WASM | `v0.5.0` Native TypeScript | Speedup | WASM Peak RSS | Native Peak RSS | RSS ratio |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Kubernetes bundle (600 Deployment docs, `loadAllBytes`) | 466 KiB | 250.4 ms (1.82 MiB/s) | 208.4 ms (2.18 MiB/s) | 1.20x | 350.0 MiB | 157.7 MiB | 0.45x |
| OpenAPI 3.1 nested schema (`loadBytes` / `dump`) | 266 KiB | 133.0 ms load / 137.5 ms emit | 123.3 ms load / 51.2 ms emit | 1.08x load / 2.68x emit | 328.9 MiB | 161.6 MiB | 0.49x |
| Flat config (12,000 keys, `loadBytes`) | 305 KiB | 143.9 ms (2.07 MiB/s) | 118.5 ms (2.51 MiB/s) | 1.21x | 273.0 MiB | 156.6 MiB | 0.57x |
| Adversarial containment (`alias-pyramid`, `anchor-churn`, `deep-nesting`) | — | all 3 refused (`limit_exceeded` / `recursive_alias`, 0.3–17.6 ms) | all 3 refused (`limit_exceeded` / `recursive_alias`, 0.6–74.6 ms) | bounded | 73.0 MiB | 134.0 MiB | 1.84x |

- **Packed npm tarball (`@3leaps/yamlprims`):** `v0.4.0` WASM `281,550` bytes (`275.0 KiB`) vs `v0.5.0` native TypeScript `117,408` bytes (`114.7 KiB`, `0.42x`).
- Both throughput (1.08x–2.68x faster on load and emit) and peak RSS (0.45x–0.57x on multi-document/schema/flat workloads, 1.84x on cold single-shot adversarial refusal) meet the ADR-0006 2x acceptance bar.
