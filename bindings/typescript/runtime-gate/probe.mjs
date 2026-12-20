// SPDX-License-Identifier: MIT OR Apache-2.0
// The probe page's only script. It never loads yamlprims: it proves the
// page's policy is in force (compiling WebAssembly and code from a string,
// each with its CSP violation), so the package, which runs in a separate
// document and browser profile, cannot change this evidence. The report
// leaves through the DOM (#result), dumped by headless Chrome.

import { attempt, EMPTY_WASM } from "./probe-lib.mjs";

const violations = [];
window.addEventListener(
  "securitypolicyviolation",
  (e) => {
    violations.push({
      effectiveDirective: e.effectiveDirective,
      violatedDirective: e.violatedDirective,
      blockedURI: e.blockedURI,
      disposition: e.disposition,
    });
  },
  true,
);

const report = { doc: "probe", page: location.pathname, trivial: null, wasm: null, eval: null, violations };

async function run() {
  try {
    report.trivial = (await import("./trivial.mjs")).trivial;
  } catch (e) {
    report.trivial = `${e?.constructor?.name}: ${e?.message}`;
  }
  report.wasm = attempt(() => new WebAssembly.Module(EMPTY_WASM));
  report.eval = attempt(() => new Function("return 1")());
}

run()
  .catch((e) => {
    report.error = `${e?.constructor?.name}: ${e?.message}`;
  })
  .finally(() => {
    // Violation events arrive as tasks after the refused call.
    setTimeout(() => {
      document.getElementById("result").textContent = JSON.stringify(report);
    }, 250);
  });
