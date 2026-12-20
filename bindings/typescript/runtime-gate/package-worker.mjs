// SPDX-License-Identifier: MIT OR Apache-2.0
// The workerd package worker: the positive control and the yamlprims corpus
// lines, under the same configuration as the probe worker. Policy evidence
// comes only from the probe worker, a separate worker the package is not part
// of.

import { corpusLines } from "./corpus-lines.mjs";
import { trivial } from "./trivial.mjs";

export default {
  async fetch() {
    const report = { doc: "package", trivial, load: null, lines: null };
    try {
      const yamlprims = await import("./yamlprims/index.js");
      const { default: cases } = await import("./cases.mjs");
      report.load = "ok";
      report.lines = corpusLines(yamlprims, cases);
    } catch (e) {
      report.load = `${e?.constructor?.name}: ${e?.message}`;
    }
    return new Response(JSON.stringify(report), { headers: { "content-type": "application/json" } });
  },
};
