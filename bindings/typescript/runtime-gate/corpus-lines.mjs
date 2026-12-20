// SPDX-License-Identifier: MIT OR Apache-2.0
// One result line per shared conformance vector case, the same code in every
// runtime the gate runs (Node, Deno, Bun, headless Chrome package pages,
// workerd package worker): `<id> <JSON summary of wire, plain, emit, ijson, lint>`.
// Inputs arrive as an ES module (cases.mjs), so no runtime needs file or
// network access, and no Node.js built-ins are used.

const encoder = new TextEncoder();

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function makeWidenedOpts(yamlprims, opts) {
  const base = yamlprims.defaultOptions();
  return {
    ...opts,
    limits: {
      ...base.limits,
      ...opts.limits,
      maxOutputBytes: Math.max(opts.limits.maxOutputBytes, 1024 * 1024),
      maxDepth: Math.max(opts.limits.maxDepth, 255),
      maxNodes: Math.max(opts.limits.maxNodes, 100000),
      maxExpandedNodes: Math.max(opts.limits.maxExpandedNodes, 100000),
      maxOwnedBytes: Math.max(opts.limits.maxOwnedBytes, 16 * 1024 * 1024),
      maxScalarBytes: Math.max(opts.limits.maxScalarBytes, 16 * 1024 * 1024),
      maxKeyBytes: Math.max(opts.limits.maxKeyBytes, 16 * 1024 * 1024),
      maxMappingEntries: Math.max(opts.limits.maxMappingEntries, 100000),
      maxDocuments: Math.max(opts.limits.maxDocuments, 1000),
    },
  };
}

export function corpusLines(yamlprims, cases) {
  const defaultWidened = makeWidenedOpts(yamlprims, yamlprims.defaultOptions());
  const lines = [];
  for (const r of cases) {
    const bytes = r.input_hex ? fromHex(r.input_hex) : encoder.encode(r.input ?? "");
    let opts;
    try {
      opts = yamlprims.validateOptions({
        mergeKeys: r.merge ?? "reject",
        unknownTags: r.unknown_tags ?? "preserve",
        ...(r.limits ? { limits: r.limits } : {}),
      });
    } catch (e) {
      if (e instanceof yamlprims.YamlprimsError) {
        const wire = yamlprims.encodeError(e, defaultWidened);
        const plain = r.check_plain ? wire : "";
        lines.push(`${r.id} ${JSON.stringify({ wire, plain, emit: "", ijson: wire, lint: wire })}`);
        continue;
      }
      throw e;
    }
    const widened = makeWidenedOpts(yamlprims, opts);

    let wire = "";
    let emit = "";
    try {
      const docs = r.single ? [yamlprims.loadBytes(bytes, opts)] : yamlprims.loadAllBytes(bytes, opts);
      wire = yamlprims.encode(docs, opts);
      try {
        emit = r.single ? yamlprims.dump(docs[0]) : yamlprims.dumpAll(docs);
      } catch (emitErr) {
        if (emitErr instanceof yamlprims.YamlprimsError) emit = yamlprims.encodeError(emitErr, widened);
        else throw emitErr;
      }
    } catch (e) {
      if (e instanceof yamlprims.YamlprimsError) wire = yamlprims.encodeError(e, widened);
      else throw e;
    }

    let plain = "";
    if (r.check_plain) {
      try {
        const doc = yamlprims.loadBytes(bytes, opts);
        plain = yamlprims.encodePlain(doc, opts);
      } catch (e) {
        if (e instanceof yamlprims.YamlprimsError) plain = yamlprims.encodeError(e, widened);
        else throw e;
      }
    }

    let ijson = "";
    try {
      ijson = yamlprims.loadIjson(bytes, opts);
    } catch (e) {
      if (e instanceof yamlprims.YamlprimsError) ijson = yamlprims.encodeError(e, widened);
      else throw e;
    }

    let lint = "";
    try {
      const rep = yamlprims.lintYaml11(bytes, opts);
      lint = yamlprims.encodeLint(rep);
    } catch (e) {
      if (e instanceof yamlprims.YamlprimsError) lint = yamlprims.encodeError(e, widened);
      else throw e;
    }

    lines.push(`${r.id} ${JSON.stringify({ wire, plain, emit, ijson, lint })}`);
  }
  return lines;
}
