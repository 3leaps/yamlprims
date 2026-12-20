// SPDX-License-Identifier: MIT OR Apache-2.0
// A static file server for the browser gate (Node standard library only). It
// serves one directory under two path prefixes, each with its own
// Content-Security-Policy header, on 127.0.0.1 and an ephemeral port, and
// prints "port <n>" on stdout once it is listening.
//
//   /strict/  default-src 'none'; script-src 'self'; report-uri /csp-report
//   /wasm/    default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; report-uri /csp-report
//
// report-uri is a reporting directive: it relaxes nothing. Chrome itself
// POSTs each violation report to /csp-report; every POST there is appended
// to <reports.ndjson> with its content type, as one JSON line. Page script
// cannot send one: default-src 'none' blocks fetch and beacons, and a form
// cannot set the application/csp-report content type the judge requires
// (reports.mjs).
//
// Usage: node server.mjs <root> <reports.ndjson>

import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";

import { POLICIES } from "./policies.mjs";


const TYPES = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript", ".js": "text/javascript" };

const root = resolve(process.argv[2] ?? ".");
const reports = process.argv[3];
if (!reports) {
  process.stderr.write("usage: node server.mjs <root> <reports.ndjson>\n");
  process.exit(2);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "POST" && url.pathname === "/csp-report") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const entry = { contentType: req.headers["content-type"] ?? null, body: Buffer.concat(chunks).toString("utf8") };
    appendFileSync(reports, JSON.stringify(entry) + "\n");
    res.writeHead(204);
    res.end();
    return;
  }
  const match = /^\/(strict|wasm)\/(.*)$/.exec(url.pathname);
  const rel = match ? normalize(match[2] === "" ? "index.html" : match[2]) : null;
  const file = rel === null ? null : join(root, rel);
  if (!match || rel.startsWith("..") || !file.startsWith(root + sep) || !(extname(file) in TYPES)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found\n");
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      "Content-Type": TYPES[extname(file)],
      "Content-Security-Policy": POLICIES[match[1]],
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found\n");
  }
});

server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`port ${server.address().port}\n`);
});
