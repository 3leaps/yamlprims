// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as yamlprims from "@3leaps/yamlprims";
import {
  YamlprimsError,
  dump,
  lintYaml11,
  load,
  loadAll,
  loadIjson,
} from "@3leaps/yamlprims";

test("removed WASM-only exports and internal test harness are absent (ADR-0006)", () => {
  for (const name of [
    "ABI_VERSION",
    "MAX_OPTIONS_BYTES",
    "MAX_WASM_INPUT_CEILING",
    "MAX_WASM_MEMORY_BYTES",
    "MAX_WASM_MEMORY_PAGES",
    "WASM_HIGH_WATER_RECYCLE_BYTES",
  ]) {
    assert.equal(name in yamlprims, false, `${name} must not be exported`);
  }
  assert.equal(
    Reflect.get(load, Symbol.for("yamlprims.internal.wasmTestHarness")),
    undefined,
  );
});

test("native Limits are enforced without a 64 MiB WASM ceiling", () => {
  assert.throws(
    () => load("a: 1234567890", { limits: { maxInputBytes: 5 } }),
    (err) => err instanceof YamlprimsError && err.kind === "limit_exceeded" && err.detail.limit === "max_input_bytes",
  );
  assert.throws(
    () => load("[[[[1]]]]", { limits: { maxDepth: 3 } }),
    (err) => err instanceof YamlprimsError && err.kind === "limit_exceeded" && err.detail.limit === "max_depth",
  );
  assert.throws(
    () => load("[1, 2, 3, 4]", { limits: { maxNodes: 3 } }),
    (err) => err instanceof YamlprimsError && err.kind === "limit_exceeded" && err.detail.limit === "max_nodes",
  );
  assert.throws(
    () => load("a: &x [1, 2, 3]\nb: [*x, *x]", { limits: { maxExpandedNodes: 4 } }),
    (err) => err instanceof YamlprimsError && err.kind === "limit_exceeded" && err.detail.limit === "max_expanded_nodes",
  );
  assert.throws(
    () => load("a: &x 1\nb: [*x, *x]", { limits: { maxAliasEvents: 1 } }),
    (err) => err instanceof YamlprimsError && err.kind === "limit_exceeded" && err.detail.limit === "max_alias_events",
  );
  assert.throws(
    () => load("a: 1234567890", { limits: { maxScalarBytes: 4 } }),
    (err) => err instanceof YamlprimsError && err.kind === "limit_exceeded" && err.detail.limit === "max_scalar_bytes",
  );
  assert.throws(
    () => load("a: 1\nb: 2\nc: 3", { limits: { maxMappingEntries: 2 } }),
    (err) => err instanceof YamlprimsError && err.kind === "limit_exceeded" && err.detail.limit === "max_mapping_entries",
  );
  assert.throws(
    () => loadAll("---\n1\n---\n2\n---\n3\n", { limits: { maxDocuments: 2 } }),
    (err) => err instanceof YamlprimsError && err.kind === "limit_exceeded" && err.detail.limit === "max_documents",
  );
  assert.throws(
    () => loadIjson("a: " + "x".repeat(100), { limits: { maxOutputBytes: 50 } }),
    (err) => err instanceof YamlprimsError && err.kind === "output_limit_exceeded",
  );
  assert.throws(
    () =>
      dump(
        ["x".repeat(60), "y".repeat(60)],
        { limits: { maxOutputBytes: 100, maxScalarBytes: 100, maxKeyBytes: 100 } },
      ),
    (err) => err instanceof YamlprimsError && err.kind === "output_limit_exceeded",
  );
  const lint = lintYaml11("a: yes\nb: no\nc: on\n", { limits: { maxWarnings: 2 } });
  assert.equal(lint.warningCount, 3);
  assert.equal(lint.truncated, true);
  assert.equal(lint.diagnostics.length, 2);
});

test("linear-time scaling: string building, long digit runs, and emitter/lint scans (ADR-0006)", () => {
  // 1. Large string building (block scalar + double-quoted scalar)
  const bigStr = "a".repeat(200_000);
  const t0 = performance.now();
  const doc = load(`text: "${bigStr}"\n`);
  const emitted = dump(doc);
  const elapsedStr = performance.now() - t0;
  assert.equal(doc.root.kind, "mapping");
  assert.ok(emitted.length >= 200_000);
  assert.ok(elapsedStr < 5000, `large string load+emit took ${elapsedStr.toFixed(1)}ms`);

  // 2. Long digit run (200k digits) must reject in O(N) without quadratic BigInt conversion
  const bigDigits = "9".repeat(200_000);
  const t1 = performance.now();
  assert.throws(
    () => load(`n: ${bigDigits}\n`),
    (err) => err instanceof YamlprimsError && err.kind === "integer_out_of_range",
  );
  const elapsedDigits = performance.now() - t1;
  assert.ok(elapsedDigits < 2000, `200k-digit integer_out_of_range took ${elapsedDigits.toFixed(1)}ms`);

  // 3. Long leading-zero digit run (200k zeros + '1') must resolve in O(N)
  const zeroDigits = "0".repeat(200_000) + "1";
  const t2 = performance.now();
  const docZero = load(`n: ${zeroDigits}\n`);
  const elapsedZero = performance.now() - t2;
  assert.equal(docZero.root.kind, "mapping");
  assert.equal(docZero.root.entries[0][1].kind, "int");
  assert.equal(docZero.root.entries[0][1].value, 1n);
  assert.ok(elapsedZero < 2000, `200k leading-zero int took ${elapsedZero.toFixed(1)}ms`);

  // 4. Large lint input with many YAML 1.1 hazards
  const manyLines = Array.from({ length: 5000 }, (_, i) => `k${i}: yes`).join("\n") + "\n";
  const t3 = performance.now();
  const lintRes = lintYaml11(manyLines, { limits: { maxWarnings: 100 } });
  const elapsedLint = performance.now() - t3;
  assert.equal(lintRes.warningCount, 5000);
  assert.equal(lintRes.truncated, true);
  assert.ok(elapsedLint < 5000, `5000-entry lint took ${elapsedLint.toFixed(1)}ms`);
});

test("leading U+FEFF inside scalars, mapping keys, local tags, and emit/reload is preserved", () => {
  // Quoted scalar and block scalar retain leading U+FEFF
  const quoted = load('"\uFEFFabc"\n');
  assert.equal(quoted.root.kind, "string");
  assert.equal(quoted.root.value, "\uFEFFabc");

  const block = load("|\n  \uFEFFabc\n");
  assert.equal(block.root.kind, "string");
  assert.equal(block.root.value, "\uFEFFabc\n");

  // Distinct mapping keys "\uFEFFabc" and "abc" must not collide
  const mapDoc = load('"\uFEFFabc": 1\n"abc": 2\n');
  assert.equal(mapDoc.root.kind, "mapping");
  assert.equal(mapDoc.root.entries.length, 2);
  assert.equal(mapDoc.root.entries[0][0].value, "\uFEFFabc");
  assert.equal(mapDoc.root.entries[1][0].value, "abc");

  // Local tag percent-encoded U+FEFF retains leading U+FEFF in both uri and suffix
  const tagged = load("!%EF%BB%BFtag val\n");
  assert.equal(tagged.root.kind, "tagged");
  assert.equal(tagged.root.tag.uri, "!\uFEFFtag");
  assert.equal(tagged.root.tag.suffix, "\uFEFFtag");

  // Emit and reload round-trip preserves leading U+FEFF
  const emitted = dump(mapDoc);
  const reloaded = load(emitted);
  assert.equal(reloaded.root.kind, "mapping");
  assert.equal(reloaded.root.entries.length, 2);
  assert.equal(reloaded.root.entries[0][0].value, "\uFEFFabc");
  assert.equal(reloaded.root.entries[1][0].value, "abc");
});

test("module import performs no global-scope CSPRNG call (edge-worker compatible)", async () => {
  // Fresh dynamic import via query string to exercise top-level module init
  // while asserting crypto.getRandomValues is not called at import time.
  const orig = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  let calls = 0;
  Object.defineProperty(globalThis.crypto, "getRandomValues", {
    configurable: true,
    writable: true,
    value(arr) {
      calls += 1;
      return orig(arr);
    },
  });
  try {
    const resolved = import.meta.resolve("@3leaps/yamlprims");
    const mod = await import(`${resolved}?edge_probe=${Date.now()}`);
    assert.equal(calls, 0, "module import must not call crypto.getRandomValues in global scope");
    const doc = mod.load("a: 1\nb: 2\n");
    assert.equal(doc.root.kind, "mapping");
    assert.ok(calls >= 1, "first mapping hash must lazily initialize SipHash keys");
  } finally {
    Object.defineProperty(globalThis.crypto, "getRandomValues", {
      configurable: true,
      writable: true,
      value: orig,
    });
  }
});
