#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Native TypeScript `--crosscheck-jsonl` driver for yaml-test-suite and
// three-way differential testing (Rust / Go / TypeScript).

import { readFileSync } from "node:fs";
import {
  YamlprimsError,
  decodeWire,
  defaultOptions,
  dumpAll,
  encode,
  encodeError,
  encodeLint,
  encodePlain,
  lintYaml11,
  loadAllBytes,
  loadBytes,
  loadIjson,
  validateOptions,
} from "../bindings/typescript/dist/index.js";

function makeWidenedOpts(opts) {
  const def = defaultOptions();
  return {
    mergeKeys: opts.mergeKeys,
    unknownTags: opts.unknownTags,
    limits: {
      ...def.limits,
      maxDepth: Math.max(def.limits.maxDepth, opts.limits.maxDepth, 255),
      maxNodes: Math.max(def.limits.maxNodes, opts.limits.maxNodes),
      maxExpandedNodes: Math.max(def.limits.maxExpandedNodes, opts.limits.maxExpandedNodes),
      maxAliasEvents: Math.max(def.limits.maxAliasEvents, opts.limits.maxAliasEvents),
      maxOwnedBytes: Math.max(def.limits.maxOwnedBytes, opts.limits.maxOwnedBytes),
      maxScalarBytes: Math.max(def.limits.maxScalarBytes, opts.limits.maxScalarBytes),
      maxKeyBytes: Math.max(def.limits.maxKeyBytes, opts.limits.maxKeyBytes),
      maxMappingEntries: Math.max(def.limits.maxMappingEntries, opts.limits.maxMappingEntries),
      maxDocuments: Math.max(def.limits.maxDocuments, opts.limits.maxDocuments),
      maxOutputBytes: Math.max(def.limits.maxOutputBytes, opts.limits.maxOutputBytes, 64 * 1024 * 1024),
      maxWarnings: Math.max(def.limits.maxWarnings, opts.limits.maxWarnings),
    },
  };
}

const defaultWidened = makeWidenedOpts(defaultOptions());

const input = readFileSync(0, "utf8");
for (const line of input.split("\n")) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  const bytes = r.input_hex
    ? Uint8Array.from(Buffer.from(r.input_hex, "hex"))
    : new TextEncoder().encode(r.input ?? "");

  let opts;
  try {
    opts = validateOptions({
      mergeKeys: r.merge ?? "reject",
      unknownTags: r.unknown_tags ?? "preserve",
      ...(r.limits ? { limits: r.limits } : {}),
    });
  } catch (e) {
    if (e instanceof YamlprimsError) {
      const wire = encodeError(e, defaultWidened);
      let roundtrip = "";
      try {
        const decoded = decodeWire(wire, defaultWidened);
        roundtrip =
          decoded.kind === "documents"
            ? encode(decoded.documents, defaultWidened)
            : encodeError(decoded.error, defaultWidened);
      } catch (rtErr) {
        if (rtErr instanceof YamlprimsError) roundtrip = encodeError(rtErr, defaultWidened);
        else throw rtErr;
      }
      const plain = r.check_plain ? wire : "";
      process.stdout.write(
        JSON.stringify({ id: r.id, wire, roundtrip, plain, emit: "", ijson: wire, lint: wire }) + "\n",
      );
      continue;
    }
    throw e;
  }
  const widened = makeWidenedOpts(opts);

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
      wire = encodeError(e, widened);
    } else {
      throw e;
    }
  }

  try {
    const decoded = decodeWire(wire, widened, bytes);
    roundtrip =
      decoded.kind === "documents"
        ? encode(decoded.documents, widened)
        : encodeError(decoded.error, widened);
  } catch (e) {
    if (e instanceof YamlprimsError) {
      roundtrip = encodeError(e, widened);
    } else {
      throw e;
    }
  }

  if (r.check_plain) {
    try {
      const singleDoc = loadBytes(bytes, opts);
      plain = encodePlain(singleDoc, opts);
    } catch (e) {
      if (e instanceof YamlprimsError) {
        plain = encodeError(e, widened);
      } else {
        throw e;
      }
    }
  }

  if (docs !== null) {
    try {
      emit = dumpAll(docs);
    } catch (e) {
      if (e instanceof YamlprimsError) {
        emit = encodeError(e, widened);
      } else {
        throw e;
      }
    }
  }

  {
    const ijOpts = { ...opts, unknownTags: "reject" };
    try {
      ijson = loadIjson(bytes, ijOpts);
    } catch (e) {
      if (e instanceof YamlprimsError) {
        ijson = encodeError(e, widened);
      } else {
        throw e;
      }
    }
  }

  {
    try {
      lint = encodeLint(lintYaml11(bytes, opts), opts);
    } catch (e) {
      if (e instanceof YamlprimsError) {
        lint = encodeError(e, widened);
      } else {
        throw e;
      }
    }
  }

  process.stdout.write(JSON.stringify({ id: r.id, wire, roundtrip, plain, emit, ijson, lint }) + "\n");
}
