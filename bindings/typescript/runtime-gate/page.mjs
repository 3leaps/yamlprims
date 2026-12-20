// SPDX-License-Identifier: MIT OR Apache-2.0
// The package page's only script. It records CSP violations with a
// capture-phase listener registered before anything is imported, then runs
// the positive control and the yamlprims corpus. The package must load,
// agree with Node on every case, and cause no violation at all; the policy
// itself is proven on the separate probe page. The report leaves through the
// DOM (#result), dumped by headless Chrome.
//
// The DOM report is not the violation evidence: page script, the package
// included, can rewrite it. Chrome's own CSP reports (server.mjs, judged by
// reports.mjs) are. After everything else, the page compiles code from a
// string once with the Function constructor it captured before importing
// anything: a canary whose report must arrive, and be the only one, so a
// report the package caused cannot be missed for lack of time.

const CapturedFunction = Function;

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

const report = { doc: "page", page: location.pathname, trivial: null, load: null, lines: null, violations };

async function run() {
  try {
    report.trivial = (await import("./trivial.mjs")).trivial;
  } catch (e) {
    report.trivial = `${e?.constructor?.name}: ${e?.message}`;
  }
  try {
    const { corpusLines } = await import("./corpus-lines.mjs");
    const yamlprims = await import("./yamlprims/index.js");
    const { default: cases } = await import("./cases.mjs");
    report.load = "ok";
    report.lines = corpusLines(yamlprims, cases);
  } catch (e) {
    report.load = `${e?.constructor?.name}: ${e?.message}`;
  }
}

run()
  .catch((e) => {
    report.error = `${e?.constructor?.name}: ${e?.message}`;
  })
  .finally(() => {
    setTimeout(() => {
      const before = violations.slice();
      try {
        CapturedFunction("return 1");
        report.canary = "not refused";
      } catch (e) {
        report.canary = e?.constructor?.name ?? "refused";
      }
      document.getElementById("result").textContent = JSON.stringify({ ...report, violations: before });
    }, 250);
  });
