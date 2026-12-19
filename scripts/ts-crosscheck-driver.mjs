#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Native TypeScript `--crosscheck-jsonl` driver for yaml-test-suite and
// three-way differential testing (Rust / Go / TypeScript).

import { readFileSync } from "node:fs";
import {
  YamlprimsError,
  decodeWire,
  defaultIjsonOptions,
  dumpAll,
  encode,
  encodeError,
  encodeLint,
  encodePlain,
  lintYaml11,
  loadAllBytes,
  loadBytes,
  loadIjson,
} from "../bindings/typescript/dist/index.js";

const input = readFileSync(0, "utf8");
for (const line of input.split("\n")) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  const bytes = r.input_hex
    ? Uint8Array.from(Buffer.from(r.input_hex, "hex"))
    : new TextEncoder().encode(r.input ?? "");
  const opts = {
    mergeKeys: r.merge ?? "reject",
    unknownTags: r.unknown_tags ?? "preserve",
    ...(r.limits ? { limits: r.limits } : {}),
  };

  let wire = "";
  let roundtrip = "";
  let plain = "";
  let emit = "";
  let ijson = "";
  let lint = "";

  let docs = null;
  try {
    docs = r.single ? [loadBytes(bytes, opts)] : loadAllBytes(bytes, opts);
    wire = encode(docs, opts);
  } catch (e) {
    if (e instanceof YamlprimsError) {
      wire = encodeError(e, opts);
    } else {
      throw e;
    }
  }

  try {
    const decoded = decodeWire(wire, opts, bytes);
    roundtrip = decoded.kind === "documents" ? encode(decoded.documents, opts) : encodeError(decoded.error, opts);
  } catch (e) {
    if (e instanceof YamlprimsError) {
      roundtrip = encodeError(e, opts);
    } else {
      throw e;
    }
  }

  if (r.check_plain) {
    if (docs !== null && docs.length === 1) {
      try {
        plain = encodePlain(docs[0], opts);
      } catch (e) {
        if (e instanceof YamlprimsError) plain = encodeError(e, opts);
        else throw e;
      }
    } else {
      plain = wire;
    }
  }

  if (docs !== null) {
    try {
      emit = dumpAll(docs);
    } catch (e) {
      if (e instanceof YamlprimsError) emit = encodeError(e, opts);
      else throw e;
    }
  }

  {
    const ijOpts = {
      ...defaultIjsonOptions(),
      mergeKeys: opts.mergeKeys,
      ...(r.limits ? { limits: { ...defaultIjsonOptions().limits, ...r.limits } } : {}),
    };
    try {
      ijson = loadIjson(bytes, ijOpts);
    } catch (e) {
      if (e instanceof YamlprimsError) ijson = encodeError(e, opts);
      else throw e;
    }
  }

  {
    try {
      lint = encodeLint(lintYaml11(bytes, opts), opts);
    } catch (e) {
      if (e instanceof YamlprimsError) lint = encodeError(e, opts);
      else throw e;
    }
  }

  process.stdout.write(JSON.stringify({ id: r.id, wire, roundtrip, plain, emit, ijson, lint }) + "\n");
}
