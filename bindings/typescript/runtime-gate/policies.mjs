// SPDX-License-Identifier: MIT OR Apache-2.0
// The browser gate's two Content-Security-Policy headers (server.mjs serves
// them; reports.mjs requires each report to name its document's policy).
// report-uri is a reporting directive: it relaxes nothing.
export const POLICIES = {
  strict: "default-src 'none'; script-src 'self'; report-uri /csp-report",
  wasm: "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; report-uri /csp-report",
};
