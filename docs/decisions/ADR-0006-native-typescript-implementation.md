---
id: ADR-0006
title: Native TypeScript implementation
status: proposed
supersedes_in_part: [ADR-0004]
date: 2026-12-07
---

# ADR-0006: Native TypeScript implementation

## Decision

Replace the WebAssembly build behind `@3leaps/yamlprims`
([ADR-0004](ADR-0004-profile-b-go-twin-and-wasm-pyo3-bindings.md) section 3) with a
native TypeScript implementation of the same contract. Under the repository profile
rules of [Crucible ADR-0018](https://github.com/3leaps/crucible/blob/main/docs/decisions/ADR-0018-prims-multi-language-commitment.md),
TypeScript becomes a third native tree beside Rust and Go, declared as the
`native-typescript-implementation` extension in `.fulmen/repo.yaml`. Rust and Go are
unchanged. Python remains a `PyO3` binding of the Rust core.

1. **Same package, same API.** `@3leaps/yamlprims` keeps the public surface and host
   value model of specification §11.2: `bigint` integers, float `bits`, `Mapping` of
   node pairs, `YamlprimsError` with `byteOffset`, `utf16Offset`, `line`, `column`,
   `path` and `related`. The change ships as the next minor version. Exports that only
   describe the WebAssembly module are removed: `ABI_VERSION`, `MAX_OPTIONS_BYTES`,
   `MAX_WASM_INPUT_CEILING`, `MAX_WASM_MEMORY_BYTES`, `MAX_WASM_MEMORY_PAGES` and
   `WASM_HIGH_WATER_RECYCLE_BYTES`. The release notes list them.
2. **Runtime posture.** One ECMAScript module with no runtime dependencies. It uses no
   WebAssembly, no `eval` or `Function` constructor, no dynamic code loading and no
   platform-specific built-in modules; it needs only ECMAScript built-ins and
   `TextEncoder`/`TextDecoder`. The same package runs on Node.js, Deno, Bun, browsers
   (including pages whose Content Security Policy allows neither `'unsafe-eval'` nor
   `'wasm-unsafe-eval'`) and edge worker runtimes without a Node.js compatibility layer.
3. **Bytes in, byte offsets out.** The implementation works over UTF-8 bytes. A string
   input is checked for unpaired surrogates and then encoded, as today. Offsets, spans
   and every limit mean what the specification says in bytes; `utf16Offset` is added
   from the validated source as today.
4. **Engine.** The scanner and parser are an in-tree port of the engine the Go tree
   carries (itself a port of `granit-parser =2.0.0`), keeping its token, marker and
   state structure so the two ports can be reviewed side by side; that structure is
   a porting choice. Attribution is recorded in `NOTICE`. Equivalence is required at
   the parser output boundary (§9): under the pinned options the port produces the
   engine's events, markers and syntax-error kinds, and the specification governs
   any conflict with the pinned engine.
5. **Limits.** The configured `Limits` and `EmitLimits` are the only bounds. The
   64 MiB WebAssembly wire and owned-weight domain of specification 1.7 §11.5, and its
   `LimitExceeded(..., configured: 67_108_864)` refusals, no longer apply to
   TypeScript. TypeScript emits natively from its node tree, as Rust and Go do. The
   Python bridge keeps its 64-bit bridge bounds.
6. **Conformance.** The TypeScript tree is graded like Rust and Go: against the shared
   conformance vectors and pinned corpus profiles, whose expectations are authored
   independently and never generated from an implementation (§13). Once the native
   tree replaces the WebAssembly build, the same-change lockstep rule covers all three
   native trees and the Python binding. Comparing implementations with each other is
   an additional detector. A difference is resolved against the specification and the
   vectors and fixed in whichever implementation is wrong. Where a shared vector lacks
   an expected result, one is added under independent review before the TypeScript
   tree claims conformance for it.
7. **Specification first.** Specification revision 1.8 records the contract change
   (§2, §7.2, §9, §11.2, §11.4, §11.5, §13.2). The WebAssembly package remains the shipped
   TypeScript surface until the native tree meets the acceptance criteria below; one
   release then replaces it. No release ships both.
8. **Declaration timing.** Until the swap, `.fulmen/repo.yaml` and the package
   documentation keep describing the shipped WebAssembly binding
   (`typescript-wasm-binding`). Staging the native tree in the repository, including
   switching the package build while qualification continues, does not declare it
   operating. The change that swaps the package, made once the TypeScript tree runs in
   locked CI against the common expectation baseline, replaces the WebAssembly
   extension and binding description with `native-typescript-implementation`; the
   release notes record the swap.

## Context

A WebAssembly module needs `'wasm-unsafe-eval'` under a strict Content Security Policy
and is unavailable or restricted in some edge runtimes. It also forces a second,
smaller resource domain (bounded linear memory) onto TypeScript callers. A native
tree removes both, together with the WebAssembly ABI entrypoints (the only `unsafe`
code in a published package), the status-code fallback and trap recovery. The cost
is a third native implementation held in lockstep: the TypeScript engine becomes a
hand port, where today it is the Rust engine compiled.

## Consequences

- TypeScript callers get the same results within the full configured limit domain;
  the WebAssembly-specific ceilings and constants disappear.
- Contract changes cost one more implementation per change.
- The shared vectors must carry expected results for every case they cover, so that
  each tree is graded against the same file rather than against another tree.
- Rust and Go behavior, the wire format `yamlprims-value/1`, the 81-code `SyntaxKind`
  vocabulary and the Python package are unaffected.

## Acceptance

Before the native tree replaces the WebAssembly build:

- Every shared conformance case carries an independently authored expected result,
  or is listed as excluded with a reason. The release notes at the swap give the
  counts.
- The shared vectors and the pinned corpus profiles pass through a TypeScript driver,
  with byte-identical wire, plain, I-JSON, emitter and lint output and error envelopes.
- The fuzz differential runs three ways (Rust, Go, TypeScript) with a TypeScript
  driver over the stored fuzz corpora, with a per-input time bound so that
  non-termination fails, and shows no unlisted differences.
- A mutation fuzzing campaign against the TypeScript tree, sized like the campaigns
  run on the Rust and Go trees, closes with no open findings.
- Scaling tests show time linear in input size on the TypeScript tree, with the same
  shapes as the Rust and Go scaling tests, covering string building, long digit runs
  converted to `bigint`, and regular expressions applied to input text.
- A runtime gate passes on supported Node.js releases, Deno, Bun, a headless browser
  under a Content Security Policy without `'unsafe-eval'` or `'wasm-unsafe-eval'`, and
  an edge worker runtime without Node.js compatibility.
- The published package contains no WebAssembly, no dynamic code evaluation and no
  platform-specific module imports, checked by a scan of the packed tarball.
- Throughput and peak memory against the WebAssembly build are measured on the
  published benchmark profiles and recorded in `docs/benchmarks.md`. If either is
  more than 2x worse, the swap returns to the maintainers for a decision before it
  ships.
- The release notes at the swap lead with the breaking changes: the six removed
  exports and the removed 64 MiB refusals. They state that the previous minor
  version remains the WebAssembly build. No WebAssembly subpath export is kept.
