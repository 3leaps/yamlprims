// SPDX-License-Identifier: MIT OR Apache-2.0
// Direct TypeScript port of yaml/emit.go (deterministic 2-space block-first YAML 1.2.2 Core emitter).

import type {
  Document,
  EmitOptions,
  ErrorDetail,
  ErrorKind,
  ErrorSite,
  LimitKind,
  Node,
  Tag,
  YamlprimsError,
} from "../index.js";
import { ENTRY_OVERHEAD, NODE_OVERHEAD, utf8ByteLength } from "./budget.js";

export interface EmitHost {
  makeError(init: {
    kind: ErrorKind;
    detail: ErrorDetail;
    site: ErrorSite;
    message: string;
  }): YamlprimsError;
  isValidNonCoreTagUri(uri: string): boolean;
}

function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= s.length) return true;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

class EmitOutBuf {
  private readonly chunks: string[] = [];
  private bytes = 0;
  private readonly maxBytes: number;
  private readonly host: EmitHost;

  constructor(maxBytes: number, host: EmitHost) {
    this.maxBytes = maxBytes;
    this.host = host;
  }

  push(s: string): void {
    const len = utf8ByteLength(s);
    const next = this.bytes + len;
    if (next > this.maxBytes) {
      throw this.host.makeError({
        kind: "output_limit_exceeded",
        detail: { configured: this.maxBytes },
        site: { notSource: { lastKnown: null } },
        message: `max_output_bytes (${this.maxBytes}) exceeded`,
      });
    }
    this.chunks.push(s);
    this.bytes = next;
  }

  pushSpaces(count: number): void {
    if (count <= 0) return;
    const next = this.bytes + count;
    if (next > this.maxBytes) {
      throw this.host.makeError({
        kind: "output_limit_exceeded",
        detail: { configured: this.maxBytes },
        site: { notSource: { lastKnown: null } },
        message: `max_output_bytes (${this.maxBytes}) exceeded`,
      });
    }
    this.chunks.push(" ".repeat(count));
    this.bytes = next;
  }

  finish(): string {
    return this.chunks.join("");
  }
}

function emitSimpleErr(host: EmitHost, kind: ErrorKind, message: string): YamlprimsError {
  return host.makeError({
    kind,
    detail: {},
    site: { notSource: { lastKnown: null } },
    message,
  });
}

function emitLimitErr(host: EmitHost, limit: LimitKind, configured: number, msg: string): YamlprimsError {
  return host.makeError({
    kind: "limit_exceeded",
    detail: { limit, configured },
    site: { notSource: { lastKnown: null } },
    message: `${msg} (${configured})`,
  });
}

function emitInvalidUtf8Err(host: EmitHost, message: string): YamlprimsError {
  return host.makeError({
    kind: "invalid_utf8",
    detail: { invalid_len: null },
    site: { notSource: { lastKnown: null } },
    message,
  });
}

type PreflightFrame =
  | { op: "node"; node: Node; depth: number; inKey: boolean; isKeyRoot: boolean }
  | { op: "seq"; seq: readonly Node[]; idx: number; depth: number; inKey: boolean }
  | {
      op: "map";
      entries: ReadonlyArray<readonly [Node, Node]>;
      idx: number;
      nextVal: Node | null;
      depth: number;
      inKey: boolean;
    };

function checkEmitKeyWeight(keyRoot: Node, maxKeyBytes: number, host: EmitHost): void {
  let total = 0n;
  const maxU = BigInt(maxKeyBytes);
  const stack: PreflightFrame[] = [{ op: "node", node: keyRoot, depth: 0, inKey: true, isKeyRoot: false }];

  while (stack.length > 0) {
    const f = stack.pop()!;
    let n: Node;
    if (f.op === "node") {
      n = f.node;
    } else if (f.op === "seq") {
      if (f.idx >= f.seq.length) continue;
      n = f.seq[f.idx]!;
      if (f.idx + 1 < f.seq.length) {
        stack.push({ op: "seq", seq: f.seq, idx: f.idx + 1, depth: f.depth, inKey: f.inKey });
      }
    } else {
      if (f.nextVal !== null) {
        n = f.nextVal;
        if (f.idx + 1 < f.entries.length) {
          stack.push({
            op: "map",
            entries: f.entries,
            idx: f.idx + 1,
            nextVal: null,
            depth: f.depth,
            inKey: f.inKey,
          });
        }
      } else {
        if (f.idx >= f.entries.length) continue;
        const e = f.entries[f.idx]!;
        n = e[0];
        stack.push({
          op: "map",
          entries: f.entries,
          idx: f.idx,
          nextVal: e[1],
          depth: f.depth,
          inKey: f.inKey,
        });
      }
    }

    total += NODE_OVERHEAD;
    if (total > maxU) {
      throw emitLimitErr(host, "max_key_bytes", maxKeyBytes, "mapping key exceeds max_key_bytes");
    }
    switch (n.kind) {
      case "string":
        total += BigInt(utf8ByteLength(n.value));
        if (total > maxU) {
          throw emitLimitErr(host, "max_key_bytes", maxKeyBytes, "mapping key exceeds max_key_bytes");
        }
        break;
      case "sequence":
        if (n.items.length > 0) {
          stack.push({ op: "seq", seq: n.items, idx: 0, depth: 0, inKey: true });
        }
        break;
      case "mapping":
        total += BigInt(n.entries.length) * ENTRY_OVERHEAD;
        if (total > maxU) {
          throw emitLimitErr(host, "max_key_bytes", maxKeyBytes, "mapping key exceeds max_key_bytes");
        }
        if (n.entries.length > 0) {
          stack.push({ op: "map", entries: n.entries, idx: 0, nextVal: null, depth: 0, inKey: true });
        }
        break;
      case "tagged":
        total += BigInt(utf8ByteLength(n.tag.uri)) * 2n;
        if (total > maxU) {
          throw emitLimitErr(host, "max_key_bytes", maxKeyBytes, "mapping key exceeds max_key_bytes");
        }
        stack.push({ op: "node", node: n.value, depth: 0, inKey: true, isKeyRoot: false });
        break;
    }
  }
}

function preflightEmitNode(
  root: Node,
  opts: EmitOptions,
  nodesVisited: { count: number },
  host: EmitHost,
): void {
  const stack: PreflightFrame[] = [{ op: "node", node: root, depth: 0, inKey: false, isKeyRoot: false }];

  while (stack.length > 0) {
    const f = stack.pop()!;
    let node: Node;
    let depth: number;
    let inKey: boolean;
    let isKeyRoot: boolean;

    if (f.op === "node") {
      node = f.node;
      depth = f.depth;
      inKey = f.inKey;
      isKeyRoot = f.isKeyRoot;
    } else if (f.op === "seq") {
      if (f.idx >= f.seq.length) continue;
      node = f.seq[f.idx]!;
      depth = f.depth;
      inKey = f.inKey;
      isKeyRoot = false;
      if (f.idx + 1 < f.seq.length) {
        stack.push({ op: "seq", seq: f.seq, idx: f.idx + 1, depth: f.depth, inKey: f.inKey });
      }
    } else {
      if (f.nextVal !== null) {
        node = f.nextVal;
        depth = f.depth;
        inKey = f.inKey;
        isKeyRoot = false;
        if (f.idx + 1 < f.entries.length) {
          stack.push({
            op: "map",
            entries: f.entries,
            idx: f.idx + 1,
            nextVal: null,
            depth: f.depth,
            inKey: f.inKey,
          });
        }
      } else {
        if (f.idx >= f.entries.length) continue;
        const e = f.entries[f.idx]!;
        node = e[0];
        depth = f.depth;
        inKey = true;
        isKeyRoot = true;
        stack.push({
          op: "map",
          entries: f.entries,
          idx: f.idx,
          nextVal: e[1],
          depth: f.depth,
          inKey: f.inKey,
        });
      }
    }

    nodesVisited.count++;
    if (nodesVisited.count > opts.limits.maxNodes) {
      throw emitLimitErr(host, "max_nodes", opts.limits.maxNodes, "node count exceeds max_nodes");
    }
    if (isKeyRoot) {
      checkEmitKeyWeight(node, opts.limits.maxKeyBytes, host);
    }

    switch (node.kind) {
      case "null":
      case "bool":
      case "int":
        break;
      case "float":
        if (inKey && Number.isNaN(node.value)) {
          throw emitSimpleErr(host, "invalid_key", "NaN float is not valid inside a mapping key");
        }
        break;
      case "string":
        if (hasUnpairedSurrogate(node.value)) {
          throw emitInvalidUtf8Err(host, "string value is not valid UTF-8");
        }
        if (utf8ByteLength(node.value) > opts.limits.maxScalarBytes) {
          throw emitLimitErr(
            host,
            "max_scalar_bytes",
            opts.limits.maxScalarBytes,
            "scalar byte length exceeds max_scalar_bytes",
          );
        }
        break;
      case "tagged": {
        const t = node.tag;
        if (hasUnpairedSurrogate(t.uri) || hasUnpairedSurrogate(t.handle) || hasUnpairedSurrogate(t.suffix)) {
          throw emitInvalidUtf8Err(host, "Tag contains invalid UTF-8");
        }
        if (utf8ByteLength(t.uri) > opts.limits.maxTagBytes || !host.isValidNonCoreTagUri(t.uri)) {
          throw emitSimpleErr(host, "invalid_options", "Tagged node contains invalid or oversized tag URI");
        }
        const innerKind = node.value.kind;
        if (t.uri === "tag:yaml.org,2002:merge") {
          if (inKey || innerKind !== "string") {
            throw emitSimpleErr(
              host,
              "tag_kind_mismatch",
              "tag:yaml.org,2002:merge may only wrap a non-key String node",
            );
          }
        } else if (innerKind !== "string" && innerKind !== "sequence" && innerKind !== "mapping") {
          throw emitSimpleErr(host, "tag_kind_mismatch", "Tagged node must wrap String, Sequence, or Mapping");
        }
        stack.push({ op: "node", node: node.value, depth, inKey, isKeyRoot: false });
        break;
      }
      case "sequence": {
        const nextDepth = depth + 1;
        if (nextDepth > opts.limits.maxDepth) {
          throw emitLimitErr(host, "max_depth", opts.limits.maxDepth, "collection nesting exceeds max_depth");
        }
        if (node.items.length > 0) {
          stack.push({ op: "seq", seq: node.items, idx: 0, depth: nextDepth, inKey });
        }
        break;
      }
      case "mapping": {
        const nextDepth = depth + 1;
        if (nextDepth > opts.limits.maxDepth) {
          throw emitLimitErr(host, "max_depth", opts.limits.maxDepth, "collection nesting exceeds max_depth");
        }
        if (node.entries.length > opts.limits.maxMappingEntries) {
          throw emitLimitErr(
            host,
            "max_mapping_entries",
            opts.limits.maxMappingEntries,
            "mapping entry count exceeds max_mapping_entries",
          );
        }
        if (node.entries.length > 0) {
          stack.push({ op: "map", entries: node.entries, idx: 0, nextVal: null, depth: nextDepth, inKey });
        }
        break;
      }
    }
  }
}

function decomposeShortestFloat(abs: number): [string, number] {
  const s = String(abs);
  const eIdx = s.indexOf("e");
  if (eIdx >= 0) {
    const mant = s.slice(0, eIdx);
    const sciExp = Number.parseInt(s.slice(eIdx + 1), 10);
    let digits = mant.replace(".", "");
    while (digits.length > 1 && digits.endsWith("0")) {
      digits = digits.slice(0, -1);
    }
    return [digits, sciExp + 1];
  }
  const dotIdx = s.indexOf(".");
  if (dotIdx < 0) {
    let digits = s;
    const k = digits.length;
    while (digits.length > 1 && digits.endsWith("0")) {
      digits = digits.slice(0, -1);
    }
    return [digits, k];
  }
  const intPart = s.slice(0, dotIdx);
  const fracPart = s.slice(dotIdx + 1);
  if (intPart === "0") {
    let z = 0;
    while (z < fracPart.length && fracPart.charCodeAt(z) === 0x30) {
      z++;
    }
    let digits = fracPart.slice(z);
    while (digits.length > 1 && digits.endsWith("0")) {
      digits = digits.slice(0, -1);
    }
    return [digits, -z];
  }
  let digits = intPart + fracPart;
  while (digits.length > 1 && digits.endsWith("0")) {
    digits = digits.slice(0, -1);
  }
  return [digits, intPart.length];
}

function formatYamlFloat(f: number): string {
  if (Number.isNaN(f)) return ".nan";
  if (!Number.isFinite(f)) return f < 0 ? "-.inf" : ".inf";
  if (f === 0) return Object.is(f, -0) ? "-0.0" : "0.0";
  const sign = f < 0 ? "-" : "";
  const [digits, k] = decomposeShortestFloat(Math.abs(f));
  const n = digits.length;
  const sciExp = k - 1;
  if (sciExp >= -6 && sciExp < 21) {
    if (k >= n) {
      return sign + digits + "0".repeat(k - n) + ".0";
    }
    if (k > 0) {
      return sign + digits.slice(0, k) + "." + digits.slice(k);
    }
    return sign + "0." + "0".repeat(-k) + digits;
  }
  const frac = digits.length === 1 ? "0" : digits.slice(1);
  const expStr = sciExp >= 0 ? `e+${sciExp}` : `e${sciExp}`;
  return `${sign}${digits[0]}.${frac}${expStr}`;
}

function isEscapedCodepoint(cp: number): boolean {
  return (
    (cp <= 0x1f && cp !== 0x0a) ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0xfeff ||
    cp === 0xfffe ||
    cp === 0xffff
  );
}

function needsDoubleQuotedStyle1(s: string, isKey: boolean, enclosingCollections: number): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isEscapedCodepoint(c)) {
      return true;
    }
  }
  if (s.length > 0) {
    let allNewlines = true;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) !== 0x0a) {
        allNewlines = false;
        break;
      }
    }
    if (allNewlines) return true;
  }
  if (s.includes("\n")) {
    if (isKey) return true;
    const c0 = s.charCodeAt(0);
    if (enclosingCollections === 0 && (c0 === 0x20 || c0 === 0x0a)) {
      return true;
    }
  }
  return false;
}

function renderDoubleQuoted(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c === 0x08) out += "\\b";
    else if (c === 0x09) out += "\\t";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0c) out += "\\f";
    else if (c === 0x0d) out += "\\r";
    else if (isEscapedCodepoint(c)) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += s[i]!;
  }
  out += '"';
  return out;
}

function isUnicodeWhitespaceCp(cp: number): boolean {
  return (
    (cp >= 0x0009 && cp <= 0x000d) ||
    cp === 0x0020 ||
    cp === 0x0085 ||
    cp === 0x00a0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
}

function isAllAsciiDigits(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return false;
  }
  return true;
}

function matchesCoreNonString(s: string): boolean {
  switch (s) {
    case "":
    case "~":
    case "null":
    case "Null":
    case "NULL":
    case "true":
    case "True":
    case "TRUE":
    case "false":
    case "False":
    case "FALSE":
    case ".nan":
    case ".NaN":
    case ".NAN":
      return true;
  }
  if (s.startsWith("0o") && s.length > 2) {
    let ok = true;
    for (let i = 2; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x30 || c > 0x37) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  if (s.startsWith("0x") && s.length > 2) {
    let ok = true;
    for (let i = 2; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  const u = s.startsWith("-") || s.startsWith("+") ? s.slice(1) : s;
  if (u === ".inf" || u === ".Inf" || u === ".INF") return true;

  let eIdx = -1;
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c === 0x65 || c === 0x45) {
      eIdx = i;
      break;
    }
  }
  const mant = eIdx >= 0 ? u.slice(0, eIdx) : u;
  if (eIdx >= 0) {
    let ed = u.slice(eIdx + 1);
    if (ed.startsWith("-") || ed.startsWith("+")) ed = ed.slice(1);
    if (!isAllAsciiDigits(ed)) return false;
  }
  const dotIdx = mant.indexOf(".");
  if (dotIdx >= 0) {
    const intPart = mant.slice(0, dotIdx);
    const fracPart = mant.slice(dotIdx + 1);
    if (intPart.length === 0) return isAllAsciiDigits(fracPart);
    if (!isAllAsciiDigits(intPart)) return false;
    for (let i = 0; i < fracPart.length; i++) {
      const c = fracPart.charCodeAt(i);
      if (c < 0x30 || c > 0x39) return false;
    }
    return true;
  }
  return isAllAsciiDigits(mant);
}

function matchesYaml11Hazard(s: string): boolean {
  const lower = s.toLowerCase();
  switch (lower) {
    case "y":
    case "n":
    case "yes":
    case "no":
    case "on":
    case "off":
    case "true":
    case "false":
    case "null":
    case ".nan":
      return true;
  }
  const u = s.startsWith("-") || s.startsWith("+") ? s.slice(1) : s;
  if (u.toLowerCase() === ".inf") return true;

  if (u.startsWith("0b") && u.length > 2) {
    let ok = true;
    for (let i = 2; i < u.length; i++) {
      const c = u.charCodeAt(i);
      if (c !== 0x30 && c !== 0x31 && c !== 0x5f) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  if (u.startsWith("0x") && u.length > 2) {
    let ok = true;
    for (let i = 2; i < u.length; i++) {
      const c = u.charCodeAt(i);
      if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46) || c === 0x5f)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  if (u.startsWith("0") && u.length > 1) {
    let ok = true;
    for (let i = 1; i < u.length; i++) {
      const c = u.charCodeAt(i);
      if (!((c >= 0x30 && c <= 0x39) || c === 0x5f)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }

  let eIdx = -1;
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c === 0x65 || c === 0x45) {
      eIdx = i;
      break;
    }
  }
  const mant = eIdx >= 0 ? u.slice(0, eIdx) : u;
  let expOk = true;
  if (eIdx >= 0) {
    let ed = u.slice(eIdx + 1);
    if (ed.startsWith("-") || ed.startsWith("+")) ed = ed.slice(1);
    if (ed.length === 0) {
      expOk = false;
    } else {
      for (let i = 0; i < ed.length; i++) {
        const c = ed.charCodeAt(i);
        if (!((c >= 0x30 && c <= 0x39) || c === 0x5f)) {
          expOk = false;
          break;
        }
      }
    }
  }
  if (expOk) {
    let hasDigit = false;
    for (let i = 0; i < mant.length; i++) {
      const c = mant.charCodeAt(i);
      if (c >= 0x30 && c <= 0x39) {
        hasDigit = true;
        break;
      }
    }
    const dotIdx = mant.indexOf(".");
    if (dotIdx >= 0 && hasDigit) {
      let dotOk = false;
      if (dotIdx === 0) {
        const rest = mant.slice(1);
        if (rest.length > 0 && ((rest.charCodeAt(0) >= 0x30 && rest.charCodeAt(0) <= 0x39) || rest.charCodeAt(0) === 0x5f)) {
          dotOk = true;
          for (let i = 0; i < rest.length; i++) {
            const c = rest.charCodeAt(i);
            if (!((c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x2e)) {
              dotOk = false;
              break;
            }
          }
        }
      } else {
        const head = mant.slice(0, dotIdx);
        const tail = mant.slice(dotIdx + 1);
        dotOk = true;
        for (let i = 0; i < head.length; i++) {
          const c = head.charCodeAt(i);
          if (!((c >= 0x30 && c <= 0x39) || c === 0x5f)) {
            dotOk = false;
            break;
          }
        }
        if (dotOk) {
          for (let i = 0; i < tail.length; i++) {
            const c = tail.charCodeAt(i);
            if (!((c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x2e)) {
              dotOk = false;
              break;
            }
          }
        }
      }
      if (dotOk) return true;
    }
    if (mant.length > 0 && mant.charCodeAt(0) >= 0x30 && mant.charCodeAt(0) <= 0x39) {
      let intOk = true;
      for (let i = 1; i < mant.length; i++) {
        const c = mant.charCodeAt(i);
        if (!((c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x2c)) {
          intOk = false;
          break;
        }
      }
      if (intOk) return true;
    }
  }

  // Class 3: sexagesimal
  if (u.includes(":")) {
    const dotIdx = u.indexOf(".");
    const sexInt = dotIdx >= 0 ? u.slice(0, dotIdx) : u;
    let sexFracOk = true;
    if (dotIdx >= 0) {
      const frac = u.slice(dotIdx + 1);
      for (let i = 0; i < frac.length; i++) {
        const c = frac.charCodeAt(i);
        if (!((c >= 0x30 && c <= 0x39) || c === 0x5f)) {
          sexFracOk = false;
          break;
        }
      }
    }
    if (sexFracOk) {
      const parts = sexInt.split(":");
      if (parts.length >= 2) {
        const first = parts[0]!;
        let firstOk = first.length > 0 && first.charCodeAt(0) >= 0x30 && first.charCodeAt(0) <= 0x39;
        for (let i = 1; firstOk && i < first.length; i++) {
          const c = first.charCodeAt(i);
          if (!((c >= 0x30 && c <= 0x39) || c === 0x5f)) firstOk = false;
        }
        if (firstOk) {
          let allOk = true;
          for (let j = 1; j < parts.length; j++) {
            const seg = parts[j]!;
            const segOk =
              (seg.length === 1 && seg.charCodeAt(0) >= 0x30 && seg.charCodeAt(0) <= 0x39) ||
              (seg.length === 2 &&
                seg.charCodeAt(0) >= 0x30 &&
                seg.charCodeAt(0) <= 0x35 &&
                seg.charCodeAt(1) >= 0x30 &&
                seg.charCodeAt(1) <= 0x39);
            if (!segOk) {
              allOk = false;
              break;
            }
          }
          if (allOk) return true;
        }
      }
    }
  }

  // Class 4: YAML 1.1 timestamp
  if (s.length >= 8 && isAllAsciiDigits(s.slice(0, 4)) && s.charCodeAt(4) === 0x2d) {
    let idx = 5;
    const mStart = idx;
    while (idx < s.length && idx - mStart < 2 && s.charCodeAt(idx) >= 0x30 && s.charCodeAt(idx) <= 0x39) {
      idx++;
    }
    if (idx > mStart && idx < s.length && s.charCodeAt(idx) === 0x2d) {
      idx++;
      const dStart = idx;
      while (idx < s.length && idx - dStart < 2 && s.charCodeAt(idx) >= 0x30 && s.charCodeAt(idx) <= 0x39) {
        idx++;
      }
      if (
        idx > dStart &&
        (idx === s.length ||
          s.charCodeAt(idx) === 0x54 ||
          s.charCodeAt(idx) === 0x74 ||
          s.charCodeAt(idx) === 0x20 ||
          s.charCodeAt(idx) === 0x09)
      ) {
        return true;
      }
    }
  }

  return false;
}

function canEmitPlain(s: string, quoting: "yaml11_safe" | "core_only"): boolean {
  if (s.length === 0 || utf8ByteLength(s) > 1024 || s.includes("\n")) {
    return false;
  }
  const firstCp = s.codePointAt(0)!;
  const lastCp = s.codePointAt(s.length - 1)!;
  if (isUnicodeWhitespaceCp(firstCp) || isUnicodeWhitespaceCp(lastCp)) {
    return false;
  }
  const c0 = s.charCodeAt(0);
  if (
    c0 === 0x2c ||
    c0 === 0x5b ||
    c0 === 0x5d ||
    c0 === 0x7b ||
    c0 === 0x7d ||
    c0 === 0x23 ||
    c0 === 0x26 ||
    c0 === 0x2a ||
    c0 === 0x21 ||
    c0 === 0x7c ||
    c0 === 0x3e ||
    c0 === 0x27 ||
    c0 === 0x22 ||
    c0 === 0x25 ||
    c0 === 0x40 ||
    c0 === 0x60
  ) {
    return false;
  }
  if (c0 === 0x2d || c0 === 0x3f || c0 === 0x3a) {
    if (s.length === 1 || s.charCodeAt(1) === 0x20 || s.charCodeAt(1) === 0x09) {
      return false;
    }
  }
  for (const marker of ["---", "..."]) {
    if (s.startsWith(marker)) {
      if (s.length === 3) return false;
      const cp = s.codePointAt(3)!;
      if (isUnicodeWhitespaceCp(cp)) return false;
    }
  }
  if (s.includes(": ") || s.includes(":\t") || s.includes(" #") || s.includes("\t#")) {
    return false;
  }
  if (s.charCodeAt(s.length - 1) === 0x3a || s === "<<" || s === "=") {
    return false;
  }
  if (matchesCoreNonString(s)) {
    return false;
  }
  if (quoting === "yaml11_safe" && matchesYaml11Hazard(s)) {
    return false;
  }
  return true;
}

function renderString(
  s: string,
  isKey: boolean,
  enclosingCollections: number,
  quoting: "yaml11_safe" | "core_only",
): { singleLine: string; blockHeader: string; isBlock: boolean } {
  if (needsDoubleQuotedStyle1(s, isKey, enclosingCollections)) {
    return { singleLine: renderDoubleQuoted(s), blockHeader: "", isBlock: false };
  }
  if (s.includes("\n")) {
    const c0 = s.charCodeAt(0);
    const needsIndentDigit = enclosingCollections >= 1 && (c0 === 0x20 || c0 === 0x0a);
    let header: string;
    if (!s.endsWith("\n")) {
      header = needsIndentDigit ? "|2-" : "|-";
    } else if (s.endsWith("\n\n")) {
      header = needsIndentDigit ? "|2+" : "|+";
    } else {
      header = needsIndentDigit ? "|2" : "|";
    }
    return { singleLine: "", blockHeader: header, isBlock: true };
  }
  if (canEmitPlain(s, quoting)) {
    return { singleLine: s, blockHeader: "", isBlock: false };
  }
  if (!s.includes("'")) {
    return { singleLine: `'${s}'`, blockHeader: "", isBlock: false };
  }
  return { singleLine: renderDoubleQuoted(s), blockHeader: "", isBlock: false };
}

function writeLiteralBlock(out: EmitOutBuf, header: string, body: string, bodyIndent: number): void {
  out.push(header);
  out.push("\n");
  const trimmed = body.endsWith("\n") ? body.slice(0, -1) : body;
  const lines = trimmed.split("\n");
  for (const line of lines) {
    if (line.length > 0) {
      out.pushSpaces(bodyIndent);
      out.push(line);
    }
    out.push("\n");
  }
}

const utf8Enc = new TextEncoder();
const HEX_UPPER = "0123456789ABCDEF";

function isNsTagCharNoPct(b: number): boolean {
  if ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) {
    return true;
  }
  switch (b) {
    case 0x23: // #
    case 0x3b: // ;
    case 0x2f: // /
    case 0x3f: // ?
    case 0x3a: // :
    case 0x40: // @
    case 0x26: // &
    case 0x3d: // =
    case 0x2b: // +
    case 0x24: // $
    case 0x5f: // _
    case 0x2e: // .
    case 0x7e: // ~
    case 0x2a: // *
    case 0x27: // '
    case 0x28: // (
    case 0x29: // )
    case 0x2d: // -
      return true;
  }
  return false;
}

function isVerbatimUriCharNoPct(b: number): boolean {
  if ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) {
    return true;
  }
  switch (b) {
    case 0x3b: // ;
    case 0x2f: // /
    case 0x3f: // ?
    case 0x3a: // :
    case 0x40: // @
    case 0x26: // &
    case 0x3d: // =
    case 0x2b: // +
    case 0x24: // $
    case 0x5f: // _
    case 0x2e: // .
    case 0x7e: // ~
    case 0x2a: // *
    case 0x27: // '
    case 0x28: // (
    case 0x29: // )
    case 0x2d: // -
    case 0x2c: // ,
    case 0x21: // !
      return true;
  }
  return false;
}

function percentEncode(s: string, allow: (b: number) => boolean): string {
  const bytes = utf8Enc.encode(s);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (allow(b)) {
      out += String.fromCharCode(b);
    } else {
      out += "%" + HEX_UPPER[b >> 4]! + HEX_UPPER[b & 0x0f]!;
    }
  }
  return out;
}

function renderTag(tag: Tag): string {
  const uri = tag.uri;
  if (uri.startsWith("!")) {
    return "!" + percentEncode(uri.slice(1), isNsTagCharNoPct);
  }
  if (uri.startsWith("tag:yaml.org,2002:")) {
    const rest = uri.slice("tag:yaml.org,2002:".length);
    if (rest.length > 0) {
      return "!!" + percentEncode(rest, isNsTagCharNoPct);
    }
  }
  return "!<" + percentEncode(uri, isVerbatimUriCharNoPct) + ">";
}

function renderScalarSingleLine(
  n: Node,
  isKey: boolean,
  enclosingCollections: number,
  quoting: "yaml11_safe" | "core_only",
): [string, boolean] {
  switch (n.kind) {
    case "null":
      return ["null", true];
    case "bool":
      return [n.value ? "true" : "false", true];
    case "int":
      return [n.value.toString(), true];
    case "float":
      return [formatYamlFloat(n.value), true];
    case "string": {
      const r = renderString(n.value, isKey, enclosingCollections, quoting);
      return r.isBlock ? ["", false] : [r.singleLine, true];
    }
    case "sequence":
      return n.items.length === 0 ? ["[]", true] : ["", false];
    case "mapping":
      return n.entries.length === 0 ? ["{}", true] : ["", false];
    case "tagged":
      return ["", false];
  }
}

function renderImplicitKey(
  key: Node,
  enclosing: number,
  quoting: "yaml11_safe" | "core_only",
): [string, boolean] {
  switch (key.kind) {
    case "null":
      return ["null", true];
    case "bool":
      return [key.value ? "true" : "false", true];
    case "int":
      return [key.value.toString(), true];
    case "float":
      return [formatYamlFloat(key.value), true];
    case "string":
      if (!key.value.includes("\n")) {
        const r = renderString(key.value, true, enclosing, quoting);
        if (!r.isBlock && utf8ByteLength(r.singleLine) <= 1024) {
          return [r.singleLine, true];
        }
      }
      return ["", false];
    default:
      return ["", false];
  }
}

type EmitFrame =
  | { kind: "seq"; seq: readonly Node[]; idx: number; indent: number; enclosing: number }
  | {
      kind: "map";
      entries: ReadonlyArray<readonly [Node, Node]>;
      idx: number;
      indent: number;
      enclosing: number;
    }
  | { kind: "explicitMapValue"; val: Node; indent: number; enclosing: number };

function emitAfterPrefix(
  out: EmitOutBuf,
  stack: EmitFrame[],
  indent: number,
  prefix: string,
  node: Node,
  enclosing: number,
  isKey: boolean,
  quoting: "yaml11_safe" | "core_only",
): void {
  out.pushSpaces(indent);
  out.push(prefix);

  const [single, ok] = renderScalarSingleLine(node, isKey, enclosing, quoting);
  if (ok) {
    out.push(" ");
    out.push(single);
    out.push("\n");
    return;
  }

  switch (node.kind) {
    case "string": {
      const r = renderString(node.value, isKey, enclosing, quoting);
      out.push(" ");
      if (!r.isBlock) {
        out.push(r.singleLine);
        out.push("\n");
      } else {
        writeLiteralBlock(out, r.blockHeader, node.value, indent + 2);
      }
      break;
    }
    case "sequence":
      out.push("\n");
      stack.push({ kind: "seq", seq: node.items, idx: 0, indent: indent + 2, enclosing: enclosing + 1 });
      break;
    case "mapping":
      out.push("\n");
      stack.push({ kind: "map", entries: node.entries, idx: 0, indent: indent + 2, enclosing: enclosing + 1 });
      break;
    case "tagged": {
      const tagStr = renderTag(node.tag);
      out.push(" ");
      out.push(tagStr);
      const [innerSingle, innerOk] = renderScalarSingleLine(node.value, isKey, enclosing, quoting);
      if (innerOk) {
        out.push(" ");
        out.push(innerSingle);
        out.push("\n");
        break;
      }
      const inner = node.value;
      if (inner.kind === "string") {
        const r = renderString(inner.value, isKey, enclosing, quoting);
        out.push(" ");
        if (!r.isBlock) {
          out.push(r.singleLine);
          out.push("\n");
        } else {
          writeLiteralBlock(out, r.blockHeader, inner.value, indent + 2);
        }
      } else if (inner.kind === "sequence") {
        out.push("\n");
        stack.push({ kind: "seq", seq: inner.items, idx: 0, indent: indent + 2, enclosing: enclosing + 1 });
      } else if (inner.kind === "mapping") {
        out.push("\n");
        stack.push({ kind: "map", entries: inner.entries, idx: 0, indent: indent + 2, enclosing: enclosing + 1 });
      }
      break;
    }
  }
}

function emitRootNode(out: EmitOutBuf, root: Node, quoting: "yaml11_safe" | "core_only"): void {
  const [single, ok] = renderScalarSingleLine(root, false, 0, quoting);
  if (ok) {
    out.push(single);
    out.push("\n");
    return;
  }

  const stack: EmitFrame[] = [];
  switch (root.kind) {
    case "string": {
      const r = renderString(root.value, false, 0, quoting);
      if (!r.isBlock) {
        out.push(r.singleLine);
        out.push("\n");
      } else {
        writeLiteralBlock(out, r.blockHeader, root.value, 2);
      }
      return;
    }
    case "sequence":
      stack.push({ kind: "seq", seq: root.items, idx: 0, indent: 0, enclosing: 1 });
      break;
    case "mapping":
      stack.push({ kind: "map", entries: root.entries, idx: 0, indent: 0, enclosing: 1 });
      break;
    case "tagged": {
      const tagStr = renderTag(root.tag);
      out.push(tagStr);
      const [innerSingle, innerOk] = renderScalarSingleLine(root.value, false, 0, quoting);
      if (innerOk) {
        out.push(" ");
        out.push(innerSingle);
        out.push("\n");
        return;
      }
      const inner = root.value;
      if (inner.kind === "string") {
        const r = renderString(inner.value, false, 0, quoting);
        out.push(" ");
        if (!r.isBlock) {
          out.push(r.singleLine);
          out.push("\n");
        } else {
          writeLiteralBlock(out, r.blockHeader, inner.value, 2);
        }
        return;
      } else if (inner.kind === "sequence") {
        out.push("\n");
        stack.push({ kind: "seq", seq: inner.items, idx: 0, indent: 0, enclosing: 1 });
      } else if (inner.kind === "mapping") {
        out.push("\n");
        stack.push({ kind: "map", entries: inner.entries, idx: 0, indent: 0, enclosing: 1 });
      }
      break;
    }
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "seq") {
      if (frame.idx < frame.seq.length) {
        if (frame.idx + 1 < frame.seq.length) {
          stack.push({
            kind: "seq",
            seq: frame.seq,
            idx: frame.idx + 1,
            indent: frame.indent,
            enclosing: frame.enclosing,
          });
        }
        emitAfterPrefix(out, stack, frame.indent, "-", frame.seq[frame.idx]!, frame.enclosing, false, quoting);
      }
    } else if (frame.kind === "map") {
      if (frame.idx < frame.entries.length) {
        if (frame.idx + 1 < frame.entries.length) {
          stack.push({
            kind: "map",
            entries: frame.entries,
            idx: frame.idx + 1,
            indent: frame.indent,
            enclosing: frame.enclosing,
          });
        }
        const entry = frame.entries[frame.idx]!;
        const [keyStr, implicitOk] = renderImplicitKey(entry[0], frame.enclosing, quoting);
        if (implicitOk) {
          emitAfterPrefix(out, stack, frame.indent, `${keyStr}:`, entry[1], frame.enclosing, false, quoting);
        } else {
          stack.push({
            kind: "explicitMapValue",
            val: entry[1],
            indent: frame.indent,
            enclosing: frame.enclosing,
          });
          emitAfterPrefix(out, stack, frame.indent, "?", entry[0], frame.enclosing, true, quoting);
        }
      }
    } else {
      emitAfterPrefix(out, stack, frame.indent, ":", frame.val, frame.enclosing, false, quoting);
    }
  }
}

export function emitAllNative(docs: readonly Document[], opts: EmitOptions, host: EmitHost): string {
  if (docs.length > opts.limits.maxDocuments) {
    throw emitLimitErr(host, "max_documents", opts.limits.maxDocuments, "document count exceeds max_documents");
  }
  const nodesVisited = { count: 0 };
  for (const doc of docs) {
    if (doc.yamlVersion !== null) {
      const [major, minor] = doc.yamlVersion;
      if (major !== 1 || minor < 0 || minor > 999_999_999 || !Number.isInteger(minor)) {
        throw emitSimpleErr(
          host,
          "unsupported_yaml_version",
          `unsupported YAML directive version ${major}.${minor}`,
        );
      }
    }
    preflightEmitNode(doc.root, opts, nodesVisited, host);
  }
  if (docs.length === 0) {
    return "";
  }
  const out = new EmitOutBuf(opts.limits.maxOutputBytes, host);
  for (let idx = 0; idx < docs.length; idx++) {
    const doc = docs[idx]!;
    if (idx === 0) {
      if (doc.yamlVersion !== null) {
        out.push(`%YAML 1.${doc.yamlVersion[1]}\n---\n`);
      } else if (doc.explicitStart) {
        out.push("---\n");
      }
    } else if (doc.yamlVersion !== null) {
      out.push(`...\n%YAML 1.${doc.yamlVersion[1]}\n---\n`);
    } else {
      out.push("---\n");
    }
    emitRootNode(out, doc.root, opts.compatQuoting);
  }
  return out.finish();
}
