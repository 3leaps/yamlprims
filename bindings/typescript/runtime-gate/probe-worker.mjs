// SPDX-License-Identifier: MIT OR Apache-2.0
// The workerd probe worker. It never imports yamlprims (the package is not
// even a module of this worker), so its evidence cannot be changed by the
// package: under the gate's configuration (`no_nodejs_compat`) the isolate
// must refuse to compile WebAssembly from bytes and code from a string, and
// a Node.js module must be missing.

import { attempt, EMPTY_WASM } from "./probe-lib.mjs";
import { trivial } from "./trivial.mjs";

export default {
  async fetch() {
    const report = { doc: "probe", trivial, wasm: null, eval: null, nodeFs: null };
    report.wasm = attempt(() => new WebAssembly.Module(EMPTY_WASM));
    report.eval = attempt(() => new Function("return 1")());
    try {
      await import("node:fs");
      report.nodeFs = { ok: true };
    } catch (e) {
      report.nodeFs = { ok: false, name: e?.constructor?.name ?? typeof e, message: String(e?.message ?? e) };
    }
    return new Response(JSON.stringify(report), { headers: { "content-type": "application/json" } });
  },
};
