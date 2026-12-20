// SPDX-License-Identifier: MIT OR Apache-2.0
// Judges the CSP violation reports Chrome itself sent for one document of the
// browser gate (server.mjs records them). Page script cannot write or remove
// these: they are the violation evidence, where the DOM report is not.
//
// Each document must produce exactly its expected reports, every one an
// application/csp-report POST for that document, enforced by script-src under
// the document's exact policy, blocking the expected thing from the expected
// script:
//   strict-probe  wasm-eval and eval, from probe.mjs
//   wasm-probe    eval, from probe.mjs
//   strict-page   eval, from page.mjs (the canary), and nothing else
//   wasm-page     eval, from page.mjs (the canary), and nothing else
// A POST to the endpoint that is not a well-formed csp-report, for any
// document, fails every judgement.
//
// Usage: node reports.mjs <kind> <reports.ndjson> [<wait-ms>]
//   waits (up to wait-ms, default 5000) for the document's expected number
//   of reports, then a further settle period, then judges.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { POLICIES } from "./policies.mjs";

export const EXPECT = {
  "strict-probe": { doc: "/strict/probe.html", policy: POLICIES.strict, want: [["wasm-eval", "/strict/probe.mjs"], ["eval", "/strict/probe.mjs"]] },
  "wasm-probe": { doc: "/wasm/probe.html", policy: POLICIES.wasm, want: [["eval", "/wasm/probe.mjs"]] },
  "strict-page": { doc: "/strict/", policy: POLICIES.strict, want: [["eval", "/strict/page.mjs"]] },
  "wasm-page": { doc: "/wasm/", policy: POLICIES.wasm, want: [["eval", "/wasm/page.mjs"]] },
};

const pathOf = (u) => {
  try {
    return new URL(u).pathname;
  } catch {
    return null;
  }
};

// Parse every recorded POST. Returns { reports: [{doc, report}], failures }.
export function parse(entries) {
  const failures = [];
  const reports = [];
  for (const entry of entries) {
    if (entry?.contentType !== "application/csp-report") {
      failures.push(`a POST to the report endpoint is not application/csp-report: ${JSON.stringify(entry?.contentType)}`);
      continue;
    }
    let body;
    try {
      body = JSON.parse(entry.body);
    } catch {
      failures.push("a report is not JSON");
      continue;
    }
    const report = body?.["csp-report"];
    if (report === null || typeof report !== "object" || Array.isArray(report)) {
      failures.push("a report has no csp-report object");
      continue;
    }
    reports.push({ doc: pathOf(report["document-uri"]), report });
  }
  return { reports, failures };
}

export function judge(kind, entries) {
  const spec = EXPECT[kind];
  if (!spec) return [`unknown kind ${kind}`];
  const { reports, failures } = parse(entries);
  const mine = reports.filter((r) => r.doc === spec.doc).map((r) => r.report);
  const remaining = spec.want.map(([blocked, src]) => ({ blocked, src, seen: 0 }));
  for (const r of mine) {
    const where = `${r["blocked-uri"]} from ${pathOf(r["source-file"])}`;
    if (r["effective-directive"] !== "script-src" || r["violated-directive"] !== "script-src") {
      failures.push(`report (${where}) is not for script-src: ${r["effective-directive"]} / ${r["violated-directive"]}`);
    }
    if (r.disposition !== "enforce") failures.push(`report (${where}) is not enforced: ${r.disposition}`);
    if (r["original-policy"] !== spec.policy) failures.push(`report (${where}) is under another policy: ${r["original-policy"]}`);
    const match = remaining.find((w) => w.blocked === r["blocked-uri"] && w.src === pathOf(r["source-file"]));
    if (match) match.seen += 1;
    else failures.push(`unexpected report: ${where}`);
  }
  for (const w of remaining) {
    if (w.seen !== 1) failures.push(`want exactly one report blocking ${w.blocked} from ${w.src}, got ${w.seen}`);
  }
  return failures;
}

export function readEntries(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { contentType: "unparsable log line" };
      }
    });
}

async function main() {
  const [kind, file, waitArg] = process.argv.slice(2);
  const spec = EXPECT[kind];
  if (!spec || !file) {
    console.error("usage: node reports.mjs <kind> <reports.ndjson> [<wait-ms>]");
    process.exit(2);
  }
  const deadline = Date.now() + Number(waitArg ?? 5000);
  const count = () => parse(readEntries(file)).reports.filter((r) => r.doc === spec.doc).length;
  while (count() < spec.want.length && Date.now() < deadline) await sleep(100);
  await sleep(300); // a late extra report still counts
  const failures = judge(kind, readEntries(file));
  if (failures.length) {
    for (const f of failures) console.error(`runtime-gate (${kind} CSP reports): ${f}`);
    process.exit(1);
  }
  console.error(`runtime-gate (${kind} CSP reports): exactly the expected reports from Chrome (${spec.want.map((w) => w[0]).join(", ")})`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) await main();
