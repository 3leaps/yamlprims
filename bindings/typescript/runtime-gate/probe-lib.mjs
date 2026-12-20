// SPDX-License-Identifier: MIT OR Apache-2.0
// The probes' shared helpers. Loaded only by the probe page and the probe
// worker, never together with yamlprims, so the package cannot change what
// a probe reports.

// The smallest valid WebAssembly module: the magic number and version 1.
export const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

// Runs `f` and describes the outcome: { ok: true }, or the error's class name
// and message.
export function attempt(f) {
  try {
    f();
    return { ok: true };
  } catch (e) {
    return { ok: false, name: e?.constructor?.name ?? typeof e, message: String(e?.message ?? e) };
  }
}
