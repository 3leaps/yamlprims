// SPDX-License-Identifier: MIT OR Apache-2.0
// Direct TypeScript port of yaml/lint.go (YAML 1.1 compatibility lint, spec-v1.6 §10.3).

import type {
  LimitKind,
  Limits,
  LintCode,
  LintDiagnostic,
  LintResult,
  Node,
  Options,
  PathSegment,
  Span,
  YamlprimsError,
} from "../index.js";
import { ENTRY_OVERHEAD, NODE_OVERHEAD, tagBytes, utf8ByteLength } from "./budget.js";
import { cloneNode, loadStreamNative, type BuildHost, type LintHook } from "./build.js";

const MAX_FIELD_BYTES = 1024;
const MAX_MESSAGE_BYTES = 4096;
const TRUNCATED_MARK = "...(truncated)";

const enum ScalarHazard {
  None = 0,
  BooleanTruthy = 1,
  BooleanFalsity = 2,
  SexagesimalInt = 3,
  SexagesimalFloat = 4,
  LegacyOctal = 5,
  BinaryInt = 6,
  SignedHexInt = 7,
  UnderscoreNumber = 8,
}

function isValidSexagesimalTail(parts: string[], startIdx: number): boolean {
  if (startIdx >= parts.length) {
    return false;
  }
  for (let i = startIdx; i < parts.length; i++) {
    const seg = parts[i]!;
    if (seg.length === 1) {
      const c = seg.charCodeAt(0);
      if (c < 0x30 || c > 0x39) return false;
    } else if (seg.length === 2) {
      const c0 = seg.charCodeAt(0);
      const c1 = seg.charCodeAt(1);
      if (c0 < 0x30 || c0 > 0x35 || c1 < 0x30 || c1 > 0x39) return false;
    } else {
      return false;
    }
  }
  return true;
}

function isDigitsAndUnderscores(s: string, nonZeroStart: boolean): boolean {
  if (s.length === 0) return false;
  const c0 = s.charCodeAt(0);
  if (nonZeroStart) {
    if (c0 < 0x31 || c0 > 0x39) return false;
  } else {
    if (c0 < 0x30 || c0 > 0x39) return false;
  }
  for (let i = 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c < 0x30 || c > 0x39) && c !== 0x5f) return false;
  }
  return true;
}

function matchYAML11Sexagesimal(raw: string): [boolean, boolean] {
  let rest = raw;
  if (rest.length > 0 && (rest.charCodeAt(0) === 0x2b || rest.charCodeAt(0) === 0x2d)) {
    rest = rest.slice(1);
  }
  const dotIdx = rest.indexOf(".");
  if (dotIdx >= 0) {
    const beforeDot = rest.slice(0, dotIdx);
    const afterDot = rest.slice(dotIdx + 1);
    for (let i = 0; i < afterDot.length; i++) {
      const c = afterDot.charCodeAt(i);
      if ((c < 0x30 || c > 0x39) && c !== 0x5f) return [false, false];
    }
    const parts = beforeDot.split(":");
    if (parts.length < 2 || !isDigitsAndUnderscores(parts[0]!, false) || !isValidSexagesimalTail(parts, 1)) {
      return [false, false];
    }
    return [true, true];
  }
  const parts = rest.split(":");
  if (parts.length < 2 || !isDigitsAndUnderscores(parts[0]!, true) || !isValidSexagesimalTail(parts, 1)) {
    return [false, false];
  }
  return [false, true];
}

function matchLegacyOctalNoUnderscore(raw: string): boolean {
  let digits = raw;
  if (digits.length > 0 && (digits.charCodeAt(0) === 0x2b || digits.charCodeAt(0) === 0x2d)) {
    digits = digits.slice(1);
  }
  if (digits.length < 3 || digits.charCodeAt(0) !== 0x30) {
    return false;
  }
  let hasMidNonZero = false;
  for (let i = 0; i < digits.length; i++) {
    const c = digits.charCodeAt(i);
    if (c < 0x30 || c > 0x37) return false;
    if (i >= 1 && i < digits.length - 1 && c >= 0x31 && c <= 0x37) {
      hasMidNonZero = true;
    }
  }
  return hasMidNonZero;
}

function matchBinaryInt(raw: string): boolean {
  let rest = raw;
  if (rest.length > 0 && (rest.charCodeAt(0) === 0x2b || rest.charCodeAt(0) === 0x2d)) {
    rest = rest.slice(1);
  }
  if (!rest.startsWith("0b")) return false;
  const bin = rest.slice(2);
  if (bin.length === 0) return false;
  let hasBit = false;
  for (let i = 0; i < bin.length; i++) {
    const c = bin.charCodeAt(i);
    if (c === 0x30 || c === 0x31) hasBit = true;
    else if (c !== 0x5f) return false;
  }
  return hasBit;
}

function isHexDigit(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46);
}

function matchSignedHexInt(raw: string): boolean {
  if (raw.length === 0 || (raw.charCodeAt(0) !== 0x2b && raw.charCodeAt(0) !== 0x2d)) {
    return false;
  }
  const rest = raw.slice(1);
  if (!rest.startsWith("0x")) return false;
  const hex = rest.slice(2);
  if (hex.length === 0) return false;
  let hasHex = false;
  for (let i = 0; i < hex.length; i++) {
    const c = hex.charCodeAt(i);
    if (isHexDigit(c)) hasHex = true;
    else if (c !== 0x5f) return false;
  }
  return hasHex;
}

function matchUnderscoreNumber(raw: string): boolean {
  if (!raw.includes("_")) return false;
  if (raw.startsWith("0x")) {
    const hex = raw.slice(2);
    if (hex.length === 0) return false;
    let hasHex = false;
    for (let i = 0; i < hex.length; i++) {
      const c = hex.charCodeAt(i);
      if (isHexDigit(c)) hasHex = true;
      else if (c !== 0x5f) return false;
    }
    return hasHex;
  }
  let rest = raw;
  if (rest.length > 0 && (rest.charCodeAt(0) === 0x2b || rest.charCodeAt(0) === 0x2d)) {
    rest = rest.slice(1);
  }
  if (rest.length >= 2 && rest.charCodeAt(0) === 0x30) {
    let allOct = true;
    for (let i = 0; i < rest.length; i++) {
      const c = rest.charCodeAt(i);
      if ((c < 0x30 || c > 0x37) && c !== 0x5f) {
        allOct = false;
        break;
      }
    }
    if (allOct) return true;
  }
  if (isDigitsAndUnderscores(rest, true)) return true;

  let eIdx = -1;
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charCodeAt(i);
    if (c === 0x65 || c === 0x45) {
      eIdx = i;
      break;
    }
  }
  const mant = eIdx >= 0 ? rest.slice(0, eIdx) : rest;
  if (eIdx >= 0) {
    const exp = rest.slice(eIdx + 1);
    if (exp.length < 2 || (exp.charCodeAt(0) !== 0x2b && exp.charCodeAt(0) !== 0x2d)) {
      return false;
    }
    for (let i = 1; i < exp.length; i++) {
      const c = exp.charCodeAt(i);
      if (c < 0x30 || c > 0x39) return false;
    }
  }
  const dotIdx = mant.indexOf(".");
  if (dotIdx < 0) return false;
  const intPart = mant.slice(0, dotIdx);
  const fracPart = mant.slice(dotIdx + 1);
  if (intPart.length === 0) {
    return isDigitsAndUnderscores(fracPart, false);
  }
  if (!isDigitsAndUnderscores(intPart, false)) return false;
  for (let i = 0; i < fracPart.length; i++) {
    const c = fracPart.charCodeAt(i);
    if ((c < 0x30 || c > 0x39) && c !== 0x5f) return false;
  }
  return true;
}

function classifyUntaggedPlain(raw: string): ScalarHazard {
  switch (raw) {
    case "y":
    case "Y":
    case "yes":
    case "Yes":
    case "YES":
    case "on":
    case "On":
    case "ON":
      return ScalarHazard.BooleanTruthy;
    case "n":
    case "N":
    case "no":
    case "No":
    case "NO":
    case "off":
    case "Off":
    case "OFF":
      return ScalarHazard.BooleanFalsity;
  }
  const [isFloat, isSexa] = matchYAML11Sexagesimal(raw);
  if (isSexa) {
    return isFloat ? ScalarHazard.SexagesimalFloat : ScalarHazard.SexagesimalInt;
  }
  if (matchLegacyOctalNoUnderscore(raw)) return ScalarHazard.LegacyOctal;
  if (matchBinaryInt(raw)) return ScalarHazard.BinaryInt;
  if (matchSignedHexInt(raw)) return ScalarHazard.SignedHexInt;
  if (matchUnderscoreNumber(raw)) return ScalarHazard.UnderscoreNumber;
  return ScalarHazard.None;
}

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

function boundUtf8Str(s: string, maxBytes: number): string {
  const bytes = utf8Enc.encode(s);
  if (bytes.byteLength <= maxBytes) {
    return s;
  }
  const markBytes = utf8Enc.encode(TRUNCATED_MARK);
  let cut = maxBytes - markBytes.byteLength;
  if (cut <= 0) return "";
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) {
    cut--;
  }
  return utf8Dec.decode(bytes.subarray(0, cut)) + TRUNCATED_MARK;
}

function jsonEscapeString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c === 0x08) out += "\\b";
    else if (c === 0x0c) out += "\\f";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0d) out += "\\r";
    else if (c === 0x09) out += "\\t";
    else if (c < 0x20) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += s[i]!;
  }
  out += '"';
  return out;
}

function formatStringResolution(raw: string): string {
  return boundUtf8Str(`string (${jsonEscapeString(raw)})`, MAX_FIELD_BYTES);
}

function formatOctalResolution(raw: string, resolved: Node): string {
  if (resolved.kind === "int") {
    return boundUtf8Str(`int (${resolved.value.toString()})`, MAX_FIELD_BYTES);
  }
  const neg = raw.startsWith("-");
  let start = neg || raw.startsWith("+") ? 1 : 0;
  while (start < raw.length && raw.charCodeAt(start) === 0x30) {
    start++;
  }
  const digits = start === raw.length ? "0" : (neg ? "-" : "") + raw.slice(start);
  return boundUtf8Str(`int (${digits})`, MAX_FIELD_BYTES);
}

function formatLintMessage(
  code: LintCode,
  rawInput: string,
  yaml12Resolution: string,
  yaml11Note: string,
): string {
  return boundUtf8Str(
    `YAML 1.1 compatibility hazard (${code}): unquoted ${jsonEscapeString(rawInput)} resolves as ${yaml12Resolution} in YAML 1.2 Core (${yaml11Note})`,
    MAX_MESSAGE_BYTES,
  );
}

function measurePathKey(root: Node, limits: Limits): [bigint, bigint, LimitKind | null] {
  let nodes = 1n;
  let weight = NODE_OVERHEAD;
  const maxKey = BigInt(limits.maxKeyBytes);
  if (weight > maxKey) {
    return [0n, 0n, "max_key_bytes"];
  }
  const stack: Array<{ node: Node; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const top = stack.pop()!;
    const n = top.node;
    const depth = top.depth;
    let moreNodes = 0n;
    let moreWeight = 0n;
    let children = 0;
    switch (n.kind) {
      case "string":
        moreWeight = BigInt(utf8ByteLength(n.value));
        break;
      case "tagged":
        moreNodes = 1n;
        moreWeight = tagBytes(n.tag) + NODE_OVERHEAD;
        children = 1;
        break;
      case "sequence":
        moreNodes = BigInt(n.items.length);
        moreWeight = NODE_OVERHEAD * BigInt(n.items.length);
        children = n.items.length;
        break;
      case "mapping":
        moreNodes = 2n * BigInt(n.entries.length);
        moreWeight = (2n * NODE_OVERHEAD + ENTRY_OVERHEAD) * BigInt(n.entries.length);
        children = 2 * n.entries.length;
        break;
    }
    nodes += moreNodes;
    weight += moreWeight;
    if (weight > maxKey) {
      return [0n, 0n, "max_key_bytes"];
    }
    if (children > 0 && n.kind !== "tagged" && depth + 1 > limits.maxDepth) {
      return [0n, 0n, "max_depth"];
    }
    if (n.kind === "tagged") {
      stack.push({ node: n.value, depth });
    } else if (n.kind === "sequence") {
      for (const it of n.items) {
        stack.push({ node: it, depth: depth + 1 });
      }
    } else if (n.kind === "mapping") {
      for (const [k, v] of n.entries) {
        stack.push({ node: k, depth: depth + 1 });
        stack.push({ node: v, depth: depth + 1 });
      }
    }
  }
  return [nodes, weight, null];
}

export function lintYaml11Native(bytes: Uint8Array, opts: Options, host: BuildHost): LintResult {
  const diagnostics: LintDiagnostic[] = [];
  let warningCount = 0;
  let truncated = false;

  const admitAndCommit = (
    docIndex: number,
    path: readonly PathSegment[],
    span: Span,
    charge: (count: bigint, weight: bigint) => YamlprimsError | null,
    code: LintCode,
    rawInput: string,
    yaml12Resolution: string,
    yaml11Note: string,
  ): YamlprimsError | null => {
    warningCount++;
    if (diagnostics.length >= opts.limits.maxWarnings) {
      truncated = true;
      return null;
    }
    for (const seg of path) {
      if ("index" in seg) continue;
      const [kNodes, kWeight, limitKind] = measurePathKey(seg.key, opts.limits);
      if (limitKind !== null) {
        const configured = limitKind === "max_depth" ? opts.limits.maxDepth : opts.limits.maxKeyBytes;
        return host.makeError({
          kind: "limit_exceeded",
          detail: { limit: limitKind, configured },
          site: { source: span.start },
          path: path.slice(),
          message: `${limitKind} (${configured}) exceeded`,
        });
      }
      const cerr = charge(kNodes, kWeight);
      if (cerr !== null) {
        return cerr;
      }
    }
    const raw = boundUtf8Str(rawInput, MAX_FIELD_BYTES);
    const message = formatLintMessage(code, rawInput, yaml12Resolution, yaml11Note);
    const diagWeight =
      64n +
      8n * BigInt(path.length) +
      BigInt(
        utf8ByteLength(raw) +
          utf8ByteLength(yaml12Resolution) +
          utf8ByteLength(yaml11Note) +
          utf8ByteLength(message),
      );
    const cerr = charge(1n, diagWeight);
    if (cerr !== null) {
      return cerr;
    }
    const clonedPath: PathSegment[] = path.map((seg) =>
      "index" in seg ? { index: seg.index } : { key: cloneNode(seg.key, true) },
    );
    diagnostics.push({
      code,
      span,
      documentIndex: docIndex,
      path: clonedPath,
      raw,
      yaml12Resolution,
      yaml11Note,
      message,
    });
    return null;
  };

  const hook: LintHook = {
    classifyUntaggedPlain,
    recordMergeKey(docIndex, path, span, charge) {
      let res: string;
      if (opts.mergeKeys === "reject") {
        res = 'rejected (MergeKeys::Reject default; literal string "<<" under MergeKeys::AsKey)';
      } else if (opts.mergeKeys === "apply") {
        res = "merge applied (MergeKeys::Apply opt-in; not part of YAML 1.2.2 Core)";
      } else {
        res = 'string ("<<" under MergeKeys::AsKey)';
      }
      return admitAndCommit(
        docIndex,
        path,
        span,
        charge,
        "yaml11_merge_key",
        "<<",
        res,
        "YAML 1.1 merge key specification (https://yaml.org/type/merge.html)",
      );
    },
    recordScalar(docIndex, path, hazard, raw, node, span, charge) {
      let code: LintCode;
      let res: string;
      let note: string;
      switch (hazard as ScalarHazard) {
        case ScalarHazard.BooleanTruthy:
          code = "yaml11_boolean";
          res = formatStringResolution(raw);
          note = "YAML 1.1 boolean literal (true)";
          break;
        case ScalarHazard.BooleanFalsity:
          code = "yaml11_boolean";
          res = formatStringResolution(raw);
          note = "YAML 1.1 boolean literal (false)";
          break;
        case ScalarHazard.SexagesimalInt:
          code = "yaml11_sexagesimal";
          res = formatStringResolution(raw);
          note = "YAML 1.1 sexagesimal integer literal";
          break;
        case ScalarHazard.SexagesimalFloat:
          code = "yaml11_sexagesimal";
          res = formatStringResolution(raw);
          note = "YAML 1.1 sexagesimal float literal";
          break;
        case ScalarHazard.LegacyOctal:
          code = "yaml11_number";
          res = formatOctalResolution(raw, node);
          note = "YAML 1.1 base-8 (octal) integer literal; use 0o prefix for octal in YAML 1.2 or quote as string";
          break;
        case ScalarHazard.BinaryInt:
          code = "yaml11_number";
          res = formatStringResolution(raw);
          note = "YAML 1.1 base-2 (binary) integer literal";
          break;
        case ScalarHazard.SignedHexInt:
          code = "yaml11_number";
          res = formatStringResolution(raw);
          note = "YAML 1.1 signed hexadecimal integer literal";
          break;
        case ScalarHazard.UnderscoreNumber:
          code = "yaml11_number";
          res = formatStringResolution(raw);
          note = "YAML 1.1 underscore-grouped numeric literal";
          break;
        default:
          return null;
      }
      return admitAndCommit(docIndex, path, span, charge, code, raw, res, note);
    },
  };

  loadStreamNative(bytes, opts, false, true, host, hook);
  return {
    diagnostics,
    warningCount,
    truncated,
  };
}
