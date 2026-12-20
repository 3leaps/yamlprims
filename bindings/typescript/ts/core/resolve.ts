// SPDX-License-Identifier: MIT OR Apache-2.0
// Direct TypeScript port of yaml/resolve.go (YAML 1.2.2 Core Schema scalar resolution).

import type { BStr } from "../engine/char_traits.js";
import { ScalarStyle, Tag as EngineTag } from "../engine/token.js";
import type { ErrorKind, Tag } from "../index.js";

export const YAML_NAMESPACE_PREFIX = "tag:yaml.org,2002:";
export const I128_MIN = -170141183460469231731687303715884105728n;
export const U128_MAX = 340282366920938463463374607431768211455n;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

export function bstrToString(b: BStr): string {
  let ascii = true;
  for (let i = 0; i < b.length; i++) {
    if (b.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) {
    return b;
  }
  const bytes = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) {
    bytes[i] = b.charCodeAt(i);
  }
  return utf8Decoder.decode(bytes);
}

export const enum TagClassKind {
  None = 0,
  NonSpecific = 1,
  Core = 2,
  Merge = 3,
  Other = 4,
}

export interface TagClass {
  kind: TagClassKind;
  coreName: string;
  other: Tag | null;
}

export function classifyEngineTag(t: EngineTag | null): TagClass {
  if (t === null) {
    return { kind: TagClassKind.None, coreName: "", other: null };
  }
  if (t.Handle === "" && t.Suffix === "!") {
    return { kind: TagClassKind.NonSpecific, coreName: "", other: null };
  }
  const [core, ok] = t.CoreSuffix();
  if (ok) {
    return { kind: TagClassKind.Core, coreName: core, other: null };
  }
  if (t.Handle + t.Suffix === YAML_NAMESPACE_PREFIX + "merge") {
    return { kind: TagClassKind.Merge, coreName: "", other: null };
  }
  return {
    kind: TagClassKind.Other,
    coreName: "",
    other: {
      uri: bstrToString(t.String()),
      handle: bstrToString(t.OriginalHandle),
      suffix: bstrToString(t.Suffix),
    },
  };
}

export function isNullLiteral(s: string): boolean {
  return s === "" || s === "~" || s === "null" || s === "Null" || s === "NULL";
}

export function asBoolLiteral(s: string): [boolean, boolean] {
  switch (s) {
    case "true":
    case "True":
    case "TRUE":
      return [true, true];
    case "false":
    case "False":
    case "FALSE":
      return [false, true];
    default:
      return [false, false];
  }
}

function allDecDigits(s: string, start = 0, end = s.length): boolean {
  if (start >= end) {
    return false;
  }
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x30 || c > 0x39) {
      return false;
    }
  }
  return true;
}

function allOctalDigits(s: string, start = 0, end = s.length): boolean {
  if (start >= end) {
    return false;
  }
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x30 || c > 0x37) {
      return false;
    }
  }
  return true;
}

function allHexDigits(s: string, start = 0, end = s.length): boolean {
  if (start >= end) {
    return false;
  }
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46))) {
      return false;
    }
  }
  return true;
}

export const enum IntParseKind {
  NotMatch = 0,
  Value = 1,
  Overflow = 2,
}

export interface IntParseResult {
  kind: IntParseKind;
  val: bigint;
}

// Linear-time 128-bit integer parsing: strips leading zeros before calling BigInt
// so arbitrarily long digit runs reject in O(N) without quadratic BigInt conversion.
function parseRadix128(neg: boolean, s: string, start: number, radix: 8 | 10 | 16): IntParseResult {
  let i = start;
  while (i < s.length && s.charCodeAt(i) === 0x30) {
    i++;
  }
  if (i === s.length) {
    return { kind: IntParseKind.Value, val: 0n };
  }
  const rem = s.length - i;
  const maxDigits = radix === 16 ? 32 : radix === 10 ? 39 : 43;
  if (rem > maxDigits) {
    return { kind: IntParseKind.Overflow, val: 0n };
  }
  const slice = s.slice(i);
  let mag: bigint;
  if (radix === 16) {
    mag = BigInt("0x" + slice);
  } else if (radix === 8) {
    mag = BigInt("0o" + slice);
  } else {
    mag = BigInt(slice);
  }
  const val = neg ? -mag : mag;
  if (val < I128_MIN || val > U128_MAX) {
    return { kind: IntParseKind.Overflow, val: 0n };
  }
  return { kind: IntParseKind.Value, val };
}

export function parseIntLiteral(t: string): IntParseResult {
  if (t.startsWith("0o")) {
    if (!allOctalDigits(t, 2)) {
      return { kind: IntParseKind.NotMatch, val: 0n };
    }
    return parseRadix128(false, t, 2, 8);
  }
  if (t.startsWith("0x")) {
    if (!allHexDigits(t, 2)) {
      return { kind: IntParseKind.NotMatch, val: 0n };
    }
    return parseRadix128(false, t, 2, 16);
  }
  let neg = false;
  let start = 0;
  if (t.startsWith("-")) {
    neg = true;
    start = 1;
  } else if (t.startsWith("+")) {
    start = 1;
  }
  if (!allDecDigits(t, start)) {
    return { kind: IntParseKind.NotMatch, val: 0n };
  }
  return parseRadix128(neg, t, start, 10);
}

export const enum FloatParseKind {
  NotMatch = 0,
  Value = 1,
  Overflow = 2,
}

export interface FloatParseResult {
  kind: FloatParseKind;
  val: number;
}

export function parseFloatLiteral(t: string): FloatParseResult {
  const neg = t.startsWith("-");
  const unsignedStart = neg || t.startsWith("+") ? 1 : 0;
  const unsigned = unsignedStart > 0 ? t.slice(1) : t;
  if (unsigned === ".inf" || unsigned === ".Inf" || unsigned === ".INF") {
    return { kind: FloatParseKind.Value, val: neg ? -Infinity : Infinity };
  }
  if (t === ".nan" || t === ".NaN" || t === ".NAN") {
    return { kind: FloatParseKind.Value, val: Number.NaN };
  }

  let eIdx = -1;
  for (let i = 0; i < unsigned.length; i++) {
    const c = unsigned.charCodeAt(i);
    if (c === 0x65 || c === 0x45) {
      eIdx = i;
      break;
    }
  }
  const mantEnd = eIdx >= 0 ? eIdx : unsigned.length;
  let dotIdx = -1;
  for (let i = 0; i < mantEnd; i++) {
    if (unsigned.charCodeAt(i) === 0x2e) {
      dotIdx = i;
      break;
    }
  }
  let mantOK = false;
  if (dotIdx >= 0) {
    if (dotIdx === 0) {
      mantOK = allDecDigits(unsigned, 1, mantEnd);
    } else {
      mantOK = allDecDigits(unsigned, 0, dotIdx) && (dotIdx + 1 === mantEnd || allDecDigits(unsigned, dotIdx + 1, mantEnd));
    }
  } else {
    mantOK = allDecDigits(unsigned, 0, mantEnd);
  }
  let expOK = true;
  if (eIdx >= 0) {
    let eStart = eIdx + 1;
    if (eStart < unsigned.length && (unsigned.charCodeAt(eStart) === 0x2d || unsigned.charCodeAt(eStart) === 0x2b)) {
      eStart++;
    }
    expOK = allDecDigits(unsigned, eStart, unsigned.length);
  }
  if (!mantOK || !expOK) {
    return { kind: FloatParseKind.NotMatch, val: 0 };
  }
  const v = Number(t);
  if (!Number.isFinite(v)) {
    if (Number.isNaN(v)) {
      return { kind: FloatParseKind.NotMatch, val: 0 };
    }
    return { kind: FloatParseKind.Overflow, val: 0 };
  }
  return { kind: FloatParseKind.Value, val: v };
}

export function isIntLiteral(t: string): boolean {
  if (t.startsWith("0o")) {
    return allOctalDigits(t, 2);
  }
  if (t.startsWith("0x")) {
    return allHexDigits(t, 2);
  }
  const start = t.startsWith("-") || t.startsWith("+") ? 1 : 0;
  return allDecDigits(t, start);
}

export function intLiteralToF64Exact(t: string): [number, boolean] {
  if (t.startsWith("0o") || t.startsWith("0x")) {
    const bitsPer = t.startsWith("0o") ? 3 : 4;
    const digits = t.slice(2);
    let bitChars = "";
    for (let i = 0; i < digits.length; i++) {
      const c = digits.charCodeAt(i);
      let v: number;
      if (c >= 0x30 && c <= 0x39) {
        v = c - 0x30;
      } else if (c >= 0x61 && c <= 0x66) {
        v = c - 0x61 + 10;
      } else if (c >= 0x41 && c <= 0x46) {
        v = c - 0x41 + 10;
      } else {
        return [0, false];
      }
      if (v >= 1 << bitsPer) {
        return [0, false];
      }
      // Skip leading zero digits before accumulating bits to keep memory bounded.
      if (bitChars.length === 0 && v === 0) {
        continue;
      }
      if (bitChars.length > 1028) {
        return [0, false];
      }
      for (let bit = bitsPer - 1; bit >= 0; bit--) {
        bitChars += ((v >> bit) & 1) === 1 ? "1" : "0";
      }
    }
    let firstOne = 0;
    while (firstOne < bitChars.length && bitChars.charCodeAt(firstOne) === 0x30) {
      firstOne++;
    }
    const bitStr = bitChars.slice(firstOne);
    if (bitStr.length === 0) {
      return [0.0, true];
    }
    let lastOne = bitStr.length;
    while (lastOne > 0 && bitStr.charCodeAt(lastOne - 1) === 0x30) {
      lastOne--;
    }
    const span = lastOne;
    if (span > 53 || bitStr.length > 1024) {
      return [0, false];
    }
    const mant = Number(BigInt("0b" + bitStr.slice(0, span)));
    return [mant * 2 ** (bitStr.length - span), true];
  }

  const neg = t.startsWith("-");
  let start = neg || t.startsWith("+") ? 1 : 0;
  while (start < t.length && t.charCodeAt(start) === 0x30) {
    start++;
  }
  const d = start === t.length ? "0" : t.slice(start);
  if (d.length > 309) {
    return [0, false];
  }
  const f = Number(d);
  if (!Number.isFinite(f)) {
    return [0, false];
  }
  if (BigInt(f).toString() !== d) {
    return [0, false];
  }
  if (neg && f !== 0.0) {
    return [-f, true];
  }
  return [f, true];
}

export type ResolvedScalarValue =
  | { kind: "null" }
  | { kind: "bool"; value: boolean }
  | { kind: "int"; value: bigint }
  | { kind: "float"; value: number }
  | { kind: "string"; value: string };

export interface ResolvedScalar {
  isTagged: boolean;
  tag: Tag | null;
  value: ResolvedScalarValue;
}

export function corePlain(t: string): [ResolvedScalarValue | null, ErrorKind | null] {
  if (isNullLiteral(t)) {
    return [{ kind: "null" }, null];
  }
  const [b, isBool] = asBoolLiteral(t);
  if (isBool) {
    return [{ kind: "bool", value: b }, null];
  }
  const intRes = parseIntLiteral(t);
  if (intRes.kind === IntParseKind.Value) {
    return [{ kind: "int", value: intRes.val }, null];
  }
  if (intRes.kind === IntParseKind.Overflow) {
    return [null, "integer_out_of_range"];
  }
  const floatRes = parseFloatLiteral(t);
  if (floatRes.kind === FloatParseKind.Value) {
    return [{ kind: "float", value: floatRes.val }, null];
  }
  if (floatRes.kind === FloatParseKind.Overflow) {
    return [null, "float_out_of_range"];
  }
  return [{ kind: "string", value: t }, null];
}

export function resolveScalarValue(
  text: string,
  style: ScalarStyle,
  tagClass: TagClass,
): [ResolvedScalar | null, ErrorKind | null] {
  const plain = style === ScalarStyle.ScalarStylePlain;
  switch (tagClass.kind) {
    case TagClassKind.None:
      if (plain) {
        const [v, ek] = corePlain(text);
        if (ek !== null || v === null) {
          return [null, ek ?? "internal"];
        }
        return [{ isTagged: false, tag: null, value: v }, null];
      }
      return [{ isTagged: false, tag: null, value: { kind: "string", value: text } }, null];

    case TagClassKind.NonSpecific:
      return [{ isTagged: false, tag: null, value: { kind: "string", value: text } }, null];

    case TagClassKind.Core:
      switch (tagClass.coreName) {
        case "str":
          return [{ isTagged: false, tag: null, value: { kind: "string", value: text } }, null];
        case "null":
          if (isNullLiteral(text)) {
            return [{ isTagged: false, tag: null, value: { kind: "null" } }, null];
          }
          return [null, "tag_value_mismatch"];
        case "bool": {
          const [b, ok] = asBoolLiteral(text);
          if (ok) {
            return [{ isTagged: false, tag: null, value: { kind: "bool", value: b } }, null];
          }
          return [null, "tag_value_mismatch"];
        }
        case "int": {
          const res = parseIntLiteral(text);
          if (res.kind === IntParseKind.Value) {
            return [{ isTagged: false, tag: null, value: { kind: "int", value: res.val } }, null];
          }
          if (res.kind === IntParseKind.Overflow) {
            return [null, "integer_out_of_range"];
          }
          return [null, "tag_value_mismatch"];
        }
        case "float": {
          if (isIntLiteral(text)) {
            const [f, ok] = intLiteralToF64Exact(text);
            if (ok) {
              return [{ isTagged: false, tag: null, value: { kind: "float", value: f } }, null];
            }
            return [null, "tag_value_mismatch"];
          }
          const res = parseFloatLiteral(text);
          if (res.kind === FloatParseKind.Value) {
            return [{ isTagged: false, tag: null, value: { kind: "float", value: res.val } }, null];
          }
          if (res.kind === FloatParseKind.Overflow) {
            return [null, "float_out_of_range"];
          }
          return [null, "tag_value_mismatch"];
        }
        default:
          return [null, "tag_kind_mismatch"];
      }

    case TagClassKind.Merge:
      return [
        {
          isTagged: true,
          tag: { uri: YAML_NAMESPACE_PREFIX + "merge", handle: "!!", suffix: "merge" },
          value: { kind: "string", value: text },
        },
        null,
      ];

    case TagClassKind.Other:
      return [
        {
          isTagged: true,
          tag: tagClass.other,
          value: { kind: "string", value: text },
        },
        null,
      ];
  }
}
