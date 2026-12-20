// SPDX-License-Identifier: MIT OR Apache-2.0
// Judges one runtime report. Probe reports come from a document or worker
// that never loads yamlprims and prove the environment's policy; package
// reports come from a separate document or worker and prove the package loads
// and agrees with Node on every corpus case. Every control must give its
// expected result, for the expected reason; any other result fails.
//
// Usage: node check.mjs <kind> <report.json> [<node-lines.txt>]
//   kind: strict-probe | wasm-probe | strict-page | wasm-page
//         | workerd-probe | workerd-package

import { readFileSync } from "node:fs";

const [kind, reportPath, linesPath] = process.argv.slice(2);
const report = JSON.parse(readFileSync(reportPath, "utf8"));
const failures = [];
const fail = (why) => failures.push(why);
let want = null;

function checkLines() {
  want = readFileSync(linesPath, "utf8").trimEnd().split("\n");
  if (report.load !== "ok") fail(`yamlprims did not load: ${report.load}`);
  if (!Array.isArray(report.lines)) fail("no corpus lines");
  else if (report.lines.length !== want.length || report.lines.some((l, i) => l !== want[i])) {
    const i = report.lines.findIndex((l, j) => l !== want[j]);
    fail(`corpus lines differ from Node (${report.lines.length} vs ${want.length}; first at ${i}: ${report.lines[i]} / ${want[i]})`);
  }
}

// A refusal for the expected reason: the error's class and message both.
function refused(r, name, message) {
  return r?.ok === false && r.name === name && message.test(r.message ?? "");
}

if (report.error) fail(`the script failed: ${report.error}`);
if (report.trivial !== "ran") fail(`positive control (trivial module) did not run: ${report.trivial}`);

if (kind === "strict-probe" || kind === "wasm-probe") {
  if (report.doc !== "probe") fail(`not a probe report: ${report.doc}`);
  const v = report.violations ?? [];
  const by = (uri) => v.filter((x) => x.blockedURI === uri && x.effectiveDirective === "script-src");
  // Code from a string is refused on both pages, by script-src, with exactly
  // one violation (the probe's).
  // Chrome's wording: "... violates the following Content Security Policy
  // directive because 'unsafe-eval' is not an allowed source of script ...".
  const csp = /Content Security [Pp]olicy directive because 'unsafe-eval' is not an allowed source of script/;
  if (!refused(report.eval, "EvalError", csp)) {
    fail(`eval probe was not refused by the policy: ${JSON.stringify(report.eval)}`);
  }
  if (by("eval").length !== 1) fail(`eval probe: want exactly one script-src violation for 'eval', got ${by("eval").length}`);
  if (kind === "strict-probe") {
    if (!refused(report.wasm, "CompileError", csp)) {
      fail(`wasm probe was not refused by the policy: ${JSON.stringify(report.wasm)}`);
    }
    if (by("wasm-eval").length !== 1) fail(`wasm probe: want exactly one script-src violation for 'wasm-eval', got ${by("wasm-eval").length}`);
  } else {
    // Positive control: 'wasm-unsafe-eval' allows it.
    if (report.wasm?.ok !== true) fail(`wasm positive control failed under 'wasm-unsafe-eval': ${JSON.stringify(report.wasm)}`);
  }
  const expected = new Set(kind === "strict-probe" ? ["eval", "wasm-eval"] : ["eval"]);
  const other = v.filter((x) => !expected.has(x.blockedURI) || x.effectiveDirective !== "script-src");
  if (other.length) fail(`unexpected violations: ${JSON.stringify(other)}`);
} else if (kind === "strict-page" || kind === "wasm-page") {
  if (report.doc !== "page") fail(`not a package page report: ${report.doc}`);
  checkLines();
  // The package causes no violation at all, caught or not.
  const v = report.violations;
  if (!Array.isArray(v)) fail("no violation record");
  else if (v.length) fail(`the package page caused violations: ${JSON.stringify(v)}`);
} else if (kind === "workerd-probe") {
  if (report.doc !== "probe") fail(`not a probe report: ${report.doc}`);
  if (!refused(report.wasm, "CompileError", /^WebAssembly\.Module\(\): Wasm code generation disallowed by embedder$/)) {
    fail(`wasm probe not refused by the isolate: ${JSON.stringify(report.wasm)}`);
  }
  if (!refused(report.eval, "EvalError", /^Code generation from strings disallowed for this context$/)) {
    fail(`eval probe not refused by the isolate: ${JSON.stringify(report.eval)}`);
  }
  if (!refused(report.nodeFs, "Error", /^(Module not found: node:fs|No such module "node:fs"\.?)$/)) {
    fail(`node:fs import was not refused as a missing module: ${JSON.stringify(report.nodeFs)}`);
  }
} else if (kind === "workerd-package") {
  if (report.doc !== "package") fail(`not a package report: ${report.doc}`);
  checkLines();
} else {
  fail(`unknown kind ${kind}`);
}

if (failures.length) {
  for (const f of failures) console.error(`runtime-gate (${kind}): ${f}`);
  process.exit(1);
}
const what = want
  ? `${want.length} corpus cases agree with Node${kind.endsWith("-page") ? ", no violations" : ""}`
  : kind === "workerd-probe"
    ? `policy in force (wasm: ${report.wasm.name}: ${report.wasm.message}; eval: ${report.eval.name}: ${report.eval.message}; node:fs: ${report.nodeFs.message})`
    : "policy in force (controls as expected)";
console.error(`runtime-gate (${kind}): ${what}`);
