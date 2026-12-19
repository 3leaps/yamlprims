// SPDX-License-Identifier: MIT OR Apache-2.0
// Minimal runtime globals used by @3leaps/yamlprims (Node.js, Deno, Bun, browsers).
// Declaring them directly keeps the build free of DOM or Node type packages and
// excludes WebAssembly and dynamic code-evaluation APIs at compile time.
declare class TextEncoder {
  encode(input: string): Uint8Array;
}
declare class TextDecoder {
  constructor(label: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
  decode(input: Uint8Array): string;
}
