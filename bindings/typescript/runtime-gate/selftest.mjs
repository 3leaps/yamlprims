// SPDX-License-Identifier: MIT OR Apache-2.0
// Self-test of the runtime gate's checker, on synthetic reports (no browser,
// no workerd). Every valid report of each kind must pass. Every invalid
// report must fail; each changes exactly one property of a valid report: a
// refusal that succeeds, the right error class with a wrong message, a wrong
// class with the right message, a missing, extra or misdirected violation,
// wrong corpus lines, a failed load, a failed positive control, the wrong
// document type, or a script error.
//
// Usage: node selftest.mjs <check.mjs> <node-lines.txt> <work-dir>
// Exit 0 when every verdict is right; 1 (listing each wrong verdict) if not.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [checker, linesPath, workDir] = process.argv.slice(2);
const lines = readFileSync(linesPath, "utf8").trimEnd().split("\n");
const dir = join(workDir, "selftest");
mkdirSync(dir, { recursive: true });

const clone = (x) => JSON.parse(JSON.stringify(x));
const v = (uri, directive = "script-src") => ({ effectiveDirective: directive, violatedDirective: directive, blockedURI: uri, disposition: "enforce" });
const CSP_EVAL =
  "Evaluating a string as JavaScript violates the following Content Security Policy directive because 'unsafe-eval' is not an allowed source of script: script-src 'self'";
const CSP_WASM =
  "WebAssembly.Module(): Compiling or instantiating WebAssembly module violates the following Content Security policy directive because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive";
const WD_WASM = "WebAssembly.Module(): Wasm code generation disallowed by embedder";
const WD_EVAL = "Code generation from strings disallowed for this context";
const WD_FS = "Module not found: node:fs";

const valid = {
  "strict-probe": { doc: "probe", trivial: "ran", eval: { ok: false, name: "EvalError", message: CSP_EVAL }, wasm: { ok: false, name: "CompileError", message: CSP_WASM }, violations: [v("eval"), v("wasm-eval")] },
  "wasm-probe": { doc: "probe", trivial: "ran", eval: { ok: false, name: "EvalError", message: CSP_EVAL }, wasm: { ok: true }, violations: [v("eval")] },
  "strict-page": { doc: "page", trivial: "ran", load: "ok", lines, violations: [] },
  "wasm-page": { doc: "page", trivial: "ran", load: "ok", lines, violations: [] },
  "workerd-probe": { doc: "probe", trivial: "ran", wasm: { ok: false, name: "CompileError", message: WD_WASM }, eval: { ok: false, name: "EvalError", message: WD_EVAL }, nodeFs: { ok: false, name: "Error", message: WD_FS } },
  "workerd-package": { doc: "package", trivial: "ran", load: "ok", lines },
};

const good = [];
const bad = [];
const variant = (kind, what, edit) => {
  const r = clone(valid[kind]);
  edit(r);
  bad.push({ kind, what, report: r });
};

for (const [kind, report] of Object.entries(valid)) {
  good.push({ kind, what: "valid", report });
  // Common to every kind.
  variant(kind, "script error", (r) => { r.error = "boom"; });
  variant(kind, "positive control (trivial module) did not run", (r) => { r.trivial = "failed"; });
  variant(kind, "wrong document type", (r) => { r.doc = r.doc === "probe" ? "page" : "probe"; });
}

// Each refusal a probe report records: [kind, field, violation uri or null].
const refusals = [
  ["strict-probe", "eval", "eval"],
  ["strict-probe", "wasm", "wasm-eval"],
  ["wasm-probe", "eval", "eval"],
  ["workerd-probe", "wasm", null],
  ["workerd-probe", "eval", null],
  ["workerd-probe", "nodeFs", null],
];
const otherClass = { EvalError: "TypeError", CompileError: "TypeError", Error: "TypeError" };
for (const [kind, field, uri] of refusals) {
  const ok = valid[kind][field];
  variant(kind, `${field}: succeeds instead of refused`, (r) => { r[field] = { ok: true }; });
  variant(kind, `${field}: ok true with the refusal's class and message`, (r) => { r[field] = { ...ok, ok: true }; });
  variant(kind, `${field}: missing`, (r) => { delete r[field]; });
  variant(kind, `${field}: right class, unrelated message`, (r) => { r[field] = { ...ok, message: "something else went wrong" }; });
  variant(kind, `${field}: right class, empty message`, (r) => { r[field] = { ...ok, message: "" }; });
  variant(kind, `${field}: wrong class, right message`, (r) => { r[field] = { ...ok, name: otherClass[ok.name] }; });
  variant(kind, `${field}: no class, right message`, (r) => { delete r[field].name; r[field] = { ...r[field] }; });
  if (uri === null) {
    // workerd messages are exact: the right words inside a longer message are not enough.
    variant(kind, `${field}: right message with a prefix`, (r) => { r[field] = { ...ok, message: `x ${ok.message}` }; });
    variant(kind, `${field}: right message with a suffix`, (r) => { r[field] = { ...ok, message: `${ok.message} (x)` }; });
    variant(kind, `${field}: only the word disallowed`, (r) => { r[field] = { ...ok, message: "disallowed" }; });
  } else {
    variant(kind, `${field}: its violation missing`, (r) => { r.violations = r.violations.filter((x) => x.blockedURI !== uri); });
    variant(kind, `${field}: its violation twice`, (r) => { r.violations.push(v(uri)); });
    variant(kind, `${field}: its violation under another directive`, (r) => {
      r.violations = r.violations.map((x) => (x.blockedURI === uri ? v(uri, "default-src") : x));
    });
    variant(kind, `${field}: message without the unsafe-eval reason`, (r) => {
      r[field] = { ...ok, message: ok.message.replace("'unsafe-eval' is not an allowed source of script", "x") };
    });
  }
}

// Probe pages: no violation other than the probes'.
for (const kind of ["strict-probe", "wasm-probe"]) {
  variant(kind, "an unrelated violation", (r) => { r.violations.push(v("inline")); });
  variant(kind, "an unrelated violation under another directive", (r) => { r.violations.push(v("https://example.invalid/x.js", "script-src-elem")); });
}
// The wasm page's positive control, and no wasm-eval violation there.
variant("wasm-probe", "wasm positive control refused", (r) => { r.wasm = { ok: false, name: "CompileError", message: CSP_WASM }; });
variant("wasm-probe", "wasm positive control missing", (r) => { delete r.wasm; });
variant("wasm-probe", "a wasm-eval violation", (r) => { r.violations.push(v("wasm-eval")); });
variant("strict-probe", "violations not recorded", (r) => { delete r.violations; });

// Package reports: the package loads, agrees on every line, and (pages) causes
// no violation.
for (const kind of ["strict-page", "wasm-page", "workerd-package"]) {
  variant(kind, "load failed", (r) => { r.load = "EvalError: x"; });
  variant(kind, "no lines", (r) => { delete r.lines; });
  variant(kind, "one line short", (r) => { r.lines = lines.slice(0, -1); });
  variant(kind, "one line extra", (r) => { r.lines = [...lines, lines[0]]; });
  variant(kind, "one line changed", (r) => { r.lines = lines.map((l, i) => (i === lines.length >> 1 ? `${l}0` : l)); });
  variant(kind, "two lines swapped", (r) => { r.lines = [lines[1], lines[0], ...lines.slice(2)]; });
}
for (const kind of ["strict-page", "wasm-page"]) {
  variant(kind, "an eval violation", (r) => { r.violations = [v("eval")]; });
  variant(kind, "a wasm-eval violation", (r) => { r.violations = [v("wasm-eval")]; });
  variant(kind, "an unrelated violation", (r) => { r.violations = [v("inline")]; });
  variant(kind, "violations not recorded", (r) => { delete r.violations; });
}

const wrong = [];
const run = ({ kind, what, report }, i, want) => {
  const file = join(dir, `${want ? "good" : "bad"}-${i}.json`);
  writeFileSync(file, JSON.stringify(report));
  const res = spawnSync(process.execPath, [checker, kind, file, linesPath], { encoding: "utf8" });
  const passed = res.status === 0;
  if (passed !== want) wrong.push(`${want ? "refused a valid" : "accepted an invalid"} ${kind} report (${what})`);
};
good.forEach((c, i) => run(c, i, true));
bad.forEach((c, i) => run(c, i, false));
// Chrome's own CSP reports (reports.mjs). Each fixture holds every
// document's valid reports, so the judge must pick out its document; each
// invalid fixture changes exactly one property of the judged document's.
const { judge, EXPECT } = await import(pathToFileURL(join(dirname(checker), "reports.mjs")).href);
const origin = "http://127.0.0.1:1";
const cspReport = (kind, blocked, src) => ({
  "document-uri": origin + EXPECT[kind].doc,
  "violated-directive": "script-src",
  "effective-directive": "script-src",
  "original-policy": EXPECT[kind].policy,
  disposition: "enforce",
  "blocked-uri": blocked,
  "source-file": origin + src,
  "line-number": 1,
});
const post = (report) => ({ contentType: "application/csp-report", body: JSON.stringify({ "csp-report": report }) });
const validReports = (kind) => EXPECT[kind].want.map(([blocked, src]) => cspReport(kind, blocked, src));
const everyone = () => Object.keys(EXPECT).flatMap((k) => validReports(k).map(post));
const reportCases = [];
for (const kind of Object.keys(EXPECT)) {
  reportCases.push({ kind, what: "valid", entries: everyone(), want: true });
  const others = Object.keys(EXPECT).filter((k) => k !== kind).flatMap((k) => validReports(k).map(post));
  const mineVariant = (what, edit) => {
    const mine = validReports(kind);
    const result = edit(mine);
    reportCases.push({ kind, what, entries: [...others, ...(result ?? mine).map((r) => (r && "contentType" in r ? r : post(r)))], want: false });
  };
  const prefix = EXPECT[kind].doc.split("/")[1];
  mineVariant("a report missing", (m) => m.slice(1));
  mineVariant("a report twice", (m) => [...m, m[0]]);
  mineVariant("an extra report from the package", (m) => [...m, cspReport(kind, "eval", `/${prefix}/yamlprims/index.js`)]);
  mineVariant("an extra wasm-eval report", (m) => [...m, cspReport(kind, "wasm-eval", m[0]["source-file"].slice(origin.length))]);
  mineVariant("wrong blocked-uri", (m) => { m[0]["blocked-uri"] = "inline"; });
  mineVariant("wrong source file", (m) => { m[0]["source-file"] = `${origin}/${prefix}/yamlprims/index.js`; });
  mineVariant("wrong effective directive", (m) => { m[0]["effective-directive"] = "default-src"; });
  mineVariant("wrong violated directive", (m) => { m[0]["violated-directive"] = "default-src"; });
  mineVariant("report-only disposition", (m) => { m[0].disposition = "report"; });
  mineVariant("policy without report-uri", (m) => { m[0]["original-policy"] = m[0]["original-policy"].replace("; report-uri /csp-report", ""); });
  mineVariant("another policy", (m) => { m[0]["original-policy"] = "default-src 'none'; script-src 'self' 'unsafe-eval'; report-uri /csp-report"; });
  mineVariant("reported for another document", (m) => { m[0]["document-uri"] = `${origin}/${prefix}/other.html`; });
  mineVariant("a report sent as text/plain instead", (m) => [{ contentType: "text/plain", body: JSON.stringify({ "csp-report": m[0] }) }, ...m.slice(1)]);
  // Every expected report is present; only the content-type rule can refuse
  // the extra POST (a duplicate if it were accepted as a report).
  mineVariant("an extra POST as text/plain", (m) => [...m, { contentType: "text/plain", body: JSON.stringify({ "csp-report": m[0] }) }]);
  mineVariant("an extra POST without a content type", (m) => [...m, { contentType: undefined, body: JSON.stringify({ "csp-report": m[0] }) }]);
  mineVariant("a report that is not JSON", (m) => [...m, { contentType: "application/csp-report", body: "{" }]);
  mineVariant("a report without csp-report", (m) => [...m, { contentType: "application/csp-report", body: "{}" }]);
}
// An unknown document kind is refused, never judged as passing.
if (judge("no-such-kind", everyone()).length === 0) wrong.push("accepted a CSP report set for an unknown kind");
let reportGood = 0;
let reportBad = 0;
for (const c of reportCases) {
  const passed = judge(c.kind, c.entries).length === 0;
  if (c.want) reportGood += 1;
  else reportBad += 1;
  if (passed !== c.want) wrong.push(`${c.want ? "refused a valid" : "accepted an invalid"} ${c.kind} CSP report set (${c.what})`);
}

if (wrong.length) {
  for (const w of wrong) console.error(`runtime-gate self-test: the checker ${w}`);
  process.exit(1);
}
console.error(
  `runtime-gate self-test: ${good.length} valid and ${bad.length} invalid synthetic reports, ` +
    `${reportGood} valid and ${reportBad} invalid CSP report sets judged correctly`,
);
