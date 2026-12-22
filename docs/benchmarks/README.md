# Benchmarks and Containment Evidence

Benchmark and adversarial-containment results are organized by the released
`yamlprims` version that was measured. Results are never carried forward across
engine changes; a release that does not modify engine sources (such as `v0.5.1`)
refers to the measured engine release (`v0.5.0`).

## Measured Releases

- **[`v0.5.0/`](v0.5.0/README.md)** — `yamlprims` `v0.5.0` (Rust core, pure-Go
  twin, and native TypeScript engine):
  - Within-language repeat-loop load throughput and child peak RSS (`docpresser`,
    `1`, `4`, and `8 MiB` single-document workloads across Rust vs `serde_yaml`,
    Go vs `gopkg.in/yaml.v3`, and native TypeScript vs `js-yaml`).
  - [ADR-0006](../decisions/ADR-0006-native-typescript-implementation.md)
    TypeScript transition measurements (`v0.4.0` WebAssembly vs `v0.5.0` native
    TypeScript throughput, peak RSS, and packed tarball size).
- **[`v0.3.0/`](v0.3.0/README.md)** — `yamlprims` `v0.3.0` (`docpresser`
  `v0.2.2` out-of-process supervision):
  - Adversarial alias-pyramid, anchor-churn, and deep-nesting containment.
  - YAML 1.1 → YAML 1.2.2 Core Schema divergence and `--lint-yaml11` checks.
  - Per-process small-document synthetic workload timings (`k8s-bundle` and
    combined 22-case synthetic pack).

## Measurement and Comparison Rules

1. **Version binding:** Every folder names the exact `yamlprims` version,
   comparator versions, `docpresser` tag, host hardware, and reproduction
   commands used to produce its tables. When an engine changes in a later
   release, new measurements are recorded under that release's folder rather
   than overwriting or re-attributing earlier results.
2. **Within-language comparisons only:** Load throughput and memory tables
   compare each `yamlprims` implementation only against a baseline in the same
   language and runtime (`yamlprims` Rust vs `serde_yaml`, `yamlprims` Go vs
   `gopkg.in/yaml.v3`, `@3leaps/yamlprims` native TypeScript vs `js-yaml`),
   giving rows where `yamlprims` is slower the same weight as rows where it is
   faster.
3. **Dispersion handling (`IQR > 20%`):** Repeat-loop runs record 3 warmups and
   21 timed loads per cell. Any cell whose interquartile range (`Q3 - Q1`)
   exceeds 20% of its median rate is flagged in the table, kept visible, and
   excluded (along with any comparison pair containing it) from comparative
   speed claims.
4. **Scope and unmeasured surfaces:** Every report states what the workload
   exercises (for example, untyped value-tree construction on single-document
   ASCII inputs up to the default `8 MiB` input limit, and whole-child OS peak
   RSS rather than isolated heap allocations) and names surfaces not yet
   measured (`yamlprims` Python wheel, alternative pure-Rust loaders, and Linux
   `x86_64` repeat-loop throughput).
