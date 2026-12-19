# @3leaps/yamlprims

Native TypeScript YAML 1.2.2 Core Schema value loader, deterministic emitter,
YAML 1.1 migration linter, RFC 7493 I-JSON projector, strict wire decoder, and
canonical encoder (`yamlprims-value/1`).

Zero runtime dependencies, zero WebAssembly, zero `eval` / `Function`, and zero
Node-only imports (uses only ECMAScript built-ins and `TextEncoder`/`TextDecoder`).
Runs in Node.js, Deno, Bun, browsers under strict Content Security Policy
(without `'unsafe-eval'` or `'wasm-unsafe-eval'`), and edge worker runtimes.

```ts
import {
  load,
  parse,
  stringify,
  lintYaml11,
  loadIjson,
  encode,
  decodeWire,
} from "@3leaps/yamlprims";

const doc = load("port: 8080\nenabled: true\n");
const plain = parse("port: 8080\nenabled: true\n");
const yamlOut = stringify(plain);
const lint = lintYaml11("flag: yes\n");
const ijson = loadIjson(yamlOut);
const wire = encode([doc]);
const decoded = decodeWire(wire);
```

See the repository `README.md` and `docs/spec/yamlprims-spec.md` for the full
value model, resource limits, error taxonomy, and `yamlprims-value/1` wire
contract.
