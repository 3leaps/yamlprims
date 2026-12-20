// Port of yaml/internal/engine/char_traits.go. See NOTICE for attribution.

import { skipTabs, whitespaceResult } from "./token.js";

// ---------------------------------------------------------------------------
// Byte-string and Go standard-library helpers (unicode/utf8, strings,
// strconv, fmt). These have no Go counterpart in char_traits.go; they
// reproduce the Go standard-library behavior the engine relies on, over
// byte strings (one JS char per byte, char codes 0..255).
// ---------------------------------------------------------------------------

/** Byte string: one JS char per UTF-8 byte, char codes 0..255. */
export type BStr = string;

/** utf8.RuneError */
export const RuneError = 0xfffd;
/** utf8.RuneSelf */
export const RuneSelf = 0x80;
/** utf8.MaxRune */
export const MaxRune = 0x10ffff;
/** utf8.UTFMax */
export const UTFMax = 4;

const surrogateMin = 0xd800;
const surrogateMax = 0xdfff;

const lowerhex = "0123456789abcdef";

const fromCharCodeChunk = 0x2000;

/** Go string(b) for a []byte held as a Uint8Array. */
export function bytesToBStr(b: Uint8Array): BStr {
  let out = "";
  for (let i = 0; i < b.length; i += fromCharCodeChunk) {
    out += String.fromCharCode.apply(
      null,
      b.subarray(i, Math.min(i + fromCharCodeChunk, b.length)) as unknown as number[],
    );
  }
  return out;
}

/** Go []byte(s) for a byte string. */
export function bstrToBytes(s: BStr): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    out[i] = s.charCodeAt(i) & 0xff;
  }
  return out;
}

/** Go string(buf[start:end]) for a []byte held as number[]. */
export function byteArrToBStr(buf: readonly number[], start?: number, end?: number): BStr {
  const lo = start ?? 0;
  const hi = end ?? buf.length;
  let out = "";
  for (let i = lo; i < hi; i += fromCharCodeChunk) {
    out += String.fromCharCode.apply(null, buf.slice(i, Math.min(i + fromCharCodeChunk, hi)) as number[]);
  }
  return out;
}

/**
 * Go utf8.DecodeRuneInString(s[i:]). Empty input -> [RuneError, 0];
 * invalid, overlong, surrogate or truncated encodings -> [RuneError, 1].
 */
export function decodeRuneInString(s: BStr, i?: number): [rune: number, width: number] {
  const at = i ?? 0;
  const n = s.length - at;
  if (n < 1) {
    return [RuneError, 0];
  }
  const s0 = s.charCodeAt(at);
  if (s0 < 0x80) {
    return [s0, 1];
  }
  let sz: number;
  let lo = 0x80;
  let hi = 0xbf;
  if (s0 < 0xc2) {
    return [RuneError, 1];
  } else if (s0 < 0xe0) {
    sz = 2;
  } else if (s0 < 0xf0) {
    sz = 3;
    if (s0 === 0xe0) {
      lo = 0xa0;
    } else if (s0 === 0xed) {
      hi = 0x9f;
    }
  } else if (s0 < 0xf5) {
    sz = 4;
    if (s0 === 0xf0) {
      lo = 0x90;
    } else if (s0 === 0xf4) {
      hi = 0x8f;
    }
  } else {
    return [RuneError, 1];
  }
  if (n < sz) {
    return [RuneError, 1];
  }
  const s1 = s.charCodeAt(at + 1);
  if (s1 < lo || hi < s1) {
    return [RuneError, 1];
  }
  if (sz <= 2) {
    return [((s0 & 0x1f) << 6) | (s1 & 0x3f), 2];
  }
  const s2 = s.charCodeAt(at + 2);
  if (s2 < 0x80 || 0xbf < s2) {
    return [RuneError, 1];
  }
  if (sz <= 3) {
    return [((s0 & 0x0f) << 12) | ((s1 & 0x3f) << 6) | (s2 & 0x3f), 3];
  }
  const s3 = s.charCodeAt(at + 3);
  if (s3 < 0x80 || 0xbf < s3) {
    return [RuneError, 1];
  }
  return [((s0 & 0x07) << 18) | ((s1 & 0x3f) << 12) | ((s2 & 0x3f) << 6) | (s3 & 0x3f), 4];
}

/** Go utf8.DecodeRune(buf[i:]); same semantics as decodeRuneInString. Accepts number[] or Uint8Array. */
export function decodeRune(buf: ArrayLike<number>, i?: number): [rune: number, width: number] {
  const at = i ?? 0;
  const n = buf.length - at;
  if (n < 1) {
    return [RuneError, 0];
  }
  const s0 = buf[at] as number;
  if (s0 < 0x80) {
    return [s0, 1];
  }
  let sz: number;
  let lo = 0x80;
  let hi = 0xbf;
  if (s0 < 0xc2) {
    return [RuneError, 1];
  } else if (s0 < 0xe0) {
    sz = 2;
  } else if (s0 < 0xf0) {
    sz = 3;
    if (s0 === 0xe0) {
      lo = 0xa0;
    } else if (s0 === 0xed) {
      hi = 0x9f;
    }
  } else if (s0 < 0xf5) {
    sz = 4;
    if (s0 === 0xf0) {
      lo = 0x90;
    } else if (s0 === 0xf4) {
      hi = 0x8f;
    }
  } else {
    return [RuneError, 1];
  }
  if (n < sz) {
    return [RuneError, 1];
  }
  const s1 = buf[at + 1] as number;
  if (s1 < lo || hi < s1) {
    return [RuneError, 1];
  }
  if (sz <= 2) {
    return [((s0 & 0x1f) << 6) | (s1 & 0x3f), 2];
  }
  const s2 = buf[at + 2] as number;
  if (s2 < 0x80 || 0xbf < s2) {
    return [RuneError, 1];
  }
  if (sz <= 3) {
    return [((s0 & 0x0f) << 12) | ((s1 & 0x3f) << 6) | (s2 & 0x3f), 3];
  }
  const s3 = buf[at + 3] as number;
  if (s3 < 0x80 || 0xbf < s3) {
    return [RuneError, 1];
  }
  return [((s0 & 0x07) << 18) | ((s1 & 0x3f) << 12) | ((s2 & 0x3f) << 6) | (s3 & 0x3f), 4];
}

/** Go utf8.DecodeLastRuneInString(s). */
export function decodeLastRuneInString(s: BStr): [rune: number, width: number] {
  const end = s.length;
  if (end === 0) {
    return [RuneError, 0];
  }
  let start = end - 1;
  const r = s.charCodeAt(start);
  if (r < RuneSelf) {
    return [r, 1];
  }
  let lim = end - UTFMax;
  if (lim < 0) {
    lim = 0;
  }
  for (start--; start >= lim; start--) {
    if (runeStart(s.charCodeAt(start))) {
      break;
    }
  }
  if (start < 0) {
    start = 0;
  }
  const [r2, size] = decodeRuneInString(s.slice(start, end));
  if (start + size !== end) {
    return [RuneError, 1];
  }
  return [r2, size];
}

/** Go utf8.RuneLen (-1 if r is not a valid UTF-8 encodable value). */
export function runeLen(r: number): number {
  if (r < 0) {
    return -1;
  } else if (r <= 0x7f) {
    return 1;
  } else if (r <= 0x7ff) {
    return 2;
  } else if (surrogateMin <= r && r <= surrogateMax) {
    return -1;
  } else if (r <= 0xffff) {
    return 3;
  } else if (r <= MaxRune) {
    return 4;
  }
  return -1;
}

/**
 * Go utf8.AppendRune, mutating buf in place. Out-of-range values and
 * surrogates append the encoding of RuneError.
 */
export function appendRune(buf: number[], r: number): void {
  // PORT: Go converts the int32 rune to uint32 before range checks, so
  // negative runes fall into the "> MaxRune" branch; `>>> 0` reproduces that.
  let i = r >>> 0;
  if (i <= 0x7f) {
    buf.push(i);
    return;
  }
  if (i <= 0x7ff) {
    buf.push(0xc0 | (i >> 6), 0x80 | (i & 0x3f));
    return;
  }
  if (i > MaxRune || (surrogateMin <= i && i <= surrogateMax)) {
    i = RuneError;
  }
  if (i <= 0xffff) {
    buf.push(0xe0 | (i >> 12), 0x80 | ((i >> 6) & 0x3f), 0x80 | (i & 0x3f));
    return;
  }
  buf.push(0xf0 | (i >> 18), 0x80 | ((i >> 12) & 0x3f), 0x80 | ((i >> 6) & 0x3f), 0x80 | (i & 0x3f));
}

/** Go string(r) / utf8.EncodeRune: the UTF-8 encoding of r as a byte string. */
export function encodeRuneToBStr(r: number): BStr {
  const i = r >>> 0;
  if (i <= 0x7f) {
    return String.fromCharCode(i);
  }
  const buf: number[] = [];
  appendRune(buf, r);
  return byteArrToBStr(buf);
}

/** Go utf8.RuneCountInString: invalid bytes count as one rune each. */
export function runeCountInString(s: BStr): number {
  let n = 0;
  for (let i = 0; i < s.length; ) {
    const c = s.charCodeAt(i);
    if (c < RuneSelf) {
      i++;
    } else {
      const [, width] = decodeRuneInString(s, i);
      i += width;
    }
    n++;
  }
  return n;
}

/** Go utf8.ValidString. */
export function validString(s: BStr): boolean {
  for (let i = 0; i < s.length; ) {
    const c = s.charCodeAt(i);
    if (c < RuneSelf) {
      i++;
      continue;
    }
    const [r, width] = decodeRuneInString(s, i);
    if (r === RuneError && width === 1) {
      return false;
    }
    i += width;
  }
  return true;
}

/** Go utf8.Valid. */
export function valid(buf: ArrayLike<number>): boolean {
  for (let i = 0; i < buf.length; ) {
    const c = buf[i] as number;
    if (c < RuneSelf) {
      i++;
      continue;
    }
    const [r, width] = decodeRune(buf, i);
    if (r === RuneError && width === 1) {
      return false;
    }
    i += width;
  }
  return true;
}

/** Go utf8.ValidRune. */
export function validRune(r: number): boolean {
  if (0 <= r && r < surrogateMin) {
    return true;
  } else if (surrogateMax < r && r <= MaxRune) {
    return true;
  }
  return false;
}

/** Go utf8.RuneStart. */
export function runeStart(b: number): boolean {
  return (b & 0xc0) !== 0x80;
}

/** Go strings.IndexByte. */
export function indexByte(s: BStr, c: number): number {
  return s.indexOf(String.fromCharCode(c));
}

/** Go unicode.IsSpace. */
export function isSpace(r: number): boolean {
  if (r >>> 0 <= 0xff) {
    switch (r) {
      case 0x09:
      case 0x0a:
      case 0x0b:
      case 0x0c:
      case 0x0d:
      case 0x20:
      case 0x85:
      case 0xa0:
        return true;
    }
    return false;
  }
  // unicode.White_Space outside Latin-1 (stable across Unicode versions).
  return (
    r === 0x1680 ||
    (r >= 0x2000 && r <= 0x200a) ||
    r === 0x2028 ||
    r === 0x2029 ||
    r === 0x202f ||
    r === 0x205f ||
    r === 0x3000
  );
}

function isASCIISpace(c: number): boolean {
  return c === 0x09 || c === 0x0a || c === 0x0b || c === 0x0c || c === 0x0d || c === 0x20;
}

function trimLeftFuncSpace(s: BStr): BStr {
  // strings.indexFunc(s, unicode.IsSpace, false) via `for i, r := range s`.
  for (let i = 0; i < s.length; ) {
    const [r, width] = decodeRuneInString(s, i);
    if (!isSpace(r)) {
      return s.slice(i);
    }
    i += width;
  }
  return "";
}

function trimRightFuncSpace(s: BStr): BStr {
  // strings.lastIndexFunc(s, unicode.IsSpace, false).
  let i = s.length;
  let found = -1;
  while (i > 0) {
    const [r, size] = decodeLastRuneInString(s.slice(0, i));
    i -= size;
    if (!isSpace(r)) {
      found = i;
      break;
    }
  }
  if (found >= 0) {
    const [, wid] = decodeRuneInString(s, found);
    found += wid;
  } else {
    found++;
  }
  return s.slice(0, found);
}

/** Go strings.TrimSpace over a byte string. */
export function trimSpace(s: BStr): BStr {
  for (let lo = 0; lo < s.length; lo++) {
    const c = s.charCodeAt(lo);
    if (c >= RuneSelf) {
      return trimRightFuncSpace(trimLeftFuncSpace(s.slice(lo)));
    }
    if (isASCIISpace(c)) {
      continue;
    }
    const t = s.slice(lo);
    for (let hi = t.length - 1; hi >= 0; hi--) {
      const c2 = t.charCodeAt(hi);
      if (c2 >= RuneSelf) {
        return trimRightFuncSpace(t.slice(0, hi + 1));
      }
      if (!isASCIISpace(c2)) {
        return t.slice(0, hi + 1);
      }
    }
  }
  return "";
}

const printableNonLatin1 = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;

/**
 * Go strconv.IsPrint / unicode.IsPrint: letters, marks, numbers,
 * punctuation, symbols and the ASCII space.
 */
export function isPrint(r: number): boolean {
  if (r <= 0xff) {
    if (0x20 <= r && r <= 0x7e) {
      return true;
    }
    if (0xa1 <= r && r <= 0xff) {
      return r !== 0xad;
    }
    return false;
  }
  if (!validRune(r)) {
    return false;
  }
  // PORT: Go resolves non-Latin-1 code points against the Unicode tables
  // compiled into its strconv package; this uses the JS engine's Unicode
  // General_Category data instead. Results are identical for Latin-1 and for
  // every code point whose category is the same in both Unicode versions
  // (checked identical over U+0000..U+10FFFF for Go 1.27 vs Node 22 /
  // Unicode 17). The engine never formats with %q, so this only affects
  // goQuote diagnostics.
  return printableNonLatin1.test(String.fromCodePoint(r));
}

function appendEscapedRune(buf: number[], r: number, quote: number): void {
  if (r === quote || r === 0x5c) {
    buf.push(0x5c, r);
    return;
  }
  if (isPrint(r)) {
    appendRune(buf, r);
    return;
  }
  switch (r) {
    case 0x07:
      buf.push(0x5c, 0x61); // \a
      return;
    case 0x08:
      buf.push(0x5c, 0x62); // \b
      return;
    case 0x0c:
      buf.push(0x5c, 0x66); // \f
      return;
    case 0x0a:
      buf.push(0x5c, 0x6e); // \n
      return;
    case 0x0d:
      buf.push(0x5c, 0x72); // \r
      return;
    case 0x09:
      buf.push(0x5c, 0x74); // \t
      return;
    case 0x0b:
      buf.push(0x5c, 0x76); // \v
      return;
  }
  if (r < 0x20 || r === 0x7f) {
    buf.push(0x5c, 0x78, lowerhex.charCodeAt((r & 0xff) >> 4), lowerhex.charCodeAt(r & 0xf));
    return;
  }
  let v = r;
  if (!validRune(v)) {
    v = 0xfffd;
  }
  if (v < 0x10000) {
    buf.push(0x5c, 0x75);
    for (let s = 12; s >= 0; s -= 4) {
      buf.push(lowerhex.charCodeAt((v >> s) & 0xf));
    }
    return;
  }
  buf.push(0x5c, 0x55);
  for (let s = 28; s >= 0; s -= 4) {
    buf.push(lowerhex.charCodeAt((v >> s) & 0xf));
  }
}

/** Go strconv.Quote / fmt %q on a byte string, byte for byte. */
export function goQuote(s: BStr): BStr {
  const buf: number[] = [0x22];
  for (let i = 0; i < s.length; ) {
    const [r, width] = decodeRuneInString(s, i);
    if (width === 1 && r === RuneError) {
      const b = s.charCodeAt(i);
      buf.push(0x5c, 0x78, lowerhex.charCodeAt(b >> 4), lowerhex.charCodeAt(b & 0xf));
      i += width;
      continue;
    }
    appendEscapedRune(buf, r, 0x22);
    i += width;
  }
  buf.push(0x22);
  return byteArrToBStr(buf);
}

/**
 * fmt %c for a rune argument: the UTF-8 encoding of r, with values above
 * MaxRune (including negative int32 runes) and surrogates as RuneError.
 */
export function fmtC(r: number): BStr {
  return encodeRuneToBStr(r);
}

/** Go strings.Builder over a byte string. */
export class StringBuilder {
  private buf: BStr = "";

  writeByte(b: number): void {
    this.buf += String.fromCharCode(b & 0xff);
  }

  writeString(s: BStr): void {
    this.buf += s;
  }

  writeRune(r: number): void {
    this.buf += encodeRuneToBStr(r);
  }

  string(): BStr {
    return this.buf;
  }

  len(): number {
    return this.buf.length;
  }

  reset(): void {
    this.buf = "";
  }

  grow(n: number): void {
    // PORT: JS strings need no preallocation; only Go's negative-count panic
    // is reproduced.
    if (n < 0) {
      throw new Error("strings.Builder.Grow: negative count");
    }
  }
}

// ---------------------------------------------------------------------------
// char_traits.go
// ---------------------------------------------------------------------------

export function isZ(c: number): boolean {
  return c === 0;
}

export function isBreak(c: number): boolean {
  return c === 0x0a || c === 0x0d;
}

export function isBreakz(c: number): boolean {
  return isBreak(c) || isZ(c);
}

export function isBlank(c: number): boolean {
  return c === 0x20 || c === 0x09;
}

export function isBlankOrBreak(c: number): boolean {
  return isBlank(c) || isBreak(c);
}

export function isBlankOrBreakz(c: number): boolean {
  return isBlank(c) || isBreakz(c);
}

export function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

export function isAlpha(c: number): boolean {
  return (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x41 && c <= 0x5a) ||
    c === 0x5f || // '_'
    c === 0x2d // '-'
  );
}

export function isHex(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46);
}

export function asHex(c: number): number {
  if (c >= 0x30 && c <= 0x39) {
    return c - 0x30;
  } else if (c >= 0x61 && c <= 0x66) {
    return c - 0x61 + 10;
  } else if (c >= 0x41 && c <= 0x46) {
    return c - 0x41 + 10;
  }
  throw new Error("unreachable: unreachable non-hex digit");
}

export function isFlow(c: number): boolean {
  // ',' '[' ']' '{' '}'
  return c === 0x2c || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d;
}

export function isBOM(c: number): boolean {
  return c === 0xfeff;
}

// isPrintable implements YAML 1.2.2 rule [1] c-printable.
export function isPrintable(c: number): boolean {
  return (
    c === 0x09 ||
    c === 0x0a ||
    c === 0x0d ||
    (c >= 0x20 && c <= 0x7e) ||
    c === 0x85 ||
    (c >= 0xa0 && c <= 0xd7ff) ||
    (c >= 0xe000 && c <= 0xfffd) ||
    (c >= 0x10000 && c <= 0x10ffff)
  );
}

export function findNonPrintable(s: BStr): [number, boolean] {
  for (let i = 0; i < s.length; ) {
    const b = s.charCodeAt(i);
    if (b < 0x80) {
      if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) {
        i++;
        continue;
      }
      return [b, true];
    }
    const [r, width] = decodeRuneInString(s, i);
    if (!isPrintable(r)) {
      return [r, true];
    }
    i += width;
  }
  return [0, false];
}

export function isYamlNonBreak(c: number): boolean {
  return isPrintable(c) && !isBreakz(c) && !isBOM(c);
}

export function isYamlNonSpace(c: number): boolean {
  return isYamlNonBreak(c) && !isBlank(c);
}

export function isAnchorChar(c: number): boolean {
  return isYamlNonSpace(c) && !isFlow(c);
}

export function isWordChar(c: number): boolean {
  return isAlpha(c) && c !== 0x5f;
}

export function isURIChar(c: number): boolean {
  if (isWordChar(c)) {
    return true;
  }
  switch (c) {
    case 0x23: // '#'
    case 0x3b: // ';'
    case 0x2f: // '/'
    case 0x3f: // '?'
    case 0x3a: // ':'
    case 0x40: // '@'
    case 0x26: // '&'
    case 0x3d: // '='
    case 0x2b: // '+'
    case 0x24: // '$'
    case 0x2c: // ','
    case 0x5f: // '_'
    case 0x2e: // '.'
    case 0x21: // '!'
    case 0x7e: // '~'
    case 0x2a: // '*'
    case 0x27: // '\''
    case 0x28: // '('
    case 0x29: // ')'
    case 0x5b: // '['
    case 0x5d: // ']'
    case 0x25: // '%'
      return true;
    default:
      return false;
  }
}

export function isTagChar(c: number): boolean {
  return isURIChar(c) && !isFlow(c) && c !== 0x21;
}

export const inputBufCap = 16;

export class strInput {
  full: BStr = "";
  src: BStr = "";
  bytePos = 0;

  constructor(init?: { full?: BStr; src?: BStr; bytePos?: number }) {
    if (init !== undefined) {
      if (init.full !== undefined) this.full = init.full;
      if (init.src !== undefined) this.src = init.src;
      if (init.bytePos !== undefined) this.bytePos = init.bytePos;
    }
  }

  clone(): strInput {
    return new strInput({ full: this.full, src: this.src, bytePos: this.bytePos });
  }

  bufmaxlen(): number {
    return inputBufCap;
  }

  rawReadCh(): number {
    if (this.src.length === 0) {
      return 0;
    }
    const [r, width] = decodeRuneInString(this.src);
    this.src = this.src.slice(width);
    this.bytePos += width;
    return r;
  }

  skip(): void {
    if (this.src.length === 0) {
      return;
    }
    const [, width] = decodeRuneInString(this.src);
    this.src = this.src.slice(width);
    this.bytePos += width;
  }

  skipN(count: number): void {
    if (count === 0) {
      return;
    }
    const bytes = this.src;
    if (count <= bytes.length) {
      let asciiPrefix = true;
      for (let i = 0; i < count; i++) {
        if (bytes.charCodeAt(i) >= 0x80) {
          asciiPrefix = false;
          break;
        }
      }
      if (asciiPrefix) {
        this.src = this.src.slice(count);
        this.bytePos += count;
        return;
      }
    }
    let consumed = 0;
    let s = this.src;
    for (let i = 0; i < count && s.length > 0; i++) {
      const [, width] = decodeRuneInString(s);
      s = s.slice(width);
      consumed += width;
    }
    this.src = this.src.slice(consumed);
    this.bytePos += consumed;
  }

  lookahead(_: number): void {
    // Direct string slice needs no lookahead buffering.
  }

  peek(): number {
    if (this.src.length === 0) {
      return 0;
    }
    const b = this.src.charCodeAt(0);
    if (b < 0x80) {
      return b;
    }
    const [r] = decodeRuneInString(this.src);
    return r;
  }

  lookCh(): number {
    return this.peek();
  }

  peekNth(n: number): number {
    if (n === 0) {
      return this.peek();
    }
    if (this.src.length > n) {
      let asciiPrefix = true;
      for (let i = 0; i <= n; i++) {
        if (this.src.charCodeAt(i) >= 0x80) {
          asciiPrefix = false;
          break;
        }
      }
      if (asciiPrefix) {
        return this.src.charCodeAt(n);
      }
    }
    let s = this.src;
    for (let i = 0; i < n; i++) {
      if (s.length === 0) {
        return 0;
      }
      const [, width] = decodeRuneInString(s);
      s = s.slice(width);
    }
    if (s.length === 0) {
      return 0;
    }
    const [r] = decodeRuneInString(s);
    return r;
  }

  byteOffset(): [number, boolean] {
    return [this.bytePos, true];
  }

  sliceBytes(start: number, end: number): [BStr, boolean] {
    if (start < 0 || end < start || end > this.full.length) {
      return ["", false];
    }
    return [this.full.slice(start, end), true];
  }

  fetchBlockScalarLine(out: number[]): number {
    const bytes = this.src;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes.charCodeAt(i);
      if (b === 0x0a || b === 0x0d || b === 0) {
        if (i > 0) {
          for (let j = 0; j < i; j++) {
            out.push(bytes.charCodeAt(j));
          }
          this.src = this.src.slice(i);
          this.bytePos += i;
        }
        return runeCountInString(bytes.slice(0, i));
      }
    }
    const n = bytes.length;
    if (n === 0) {
      return 0;
    }
    for (let j = 0; j < n; j++) {
      out.push(bytes.charCodeAt(j));
    }
    this.src = "";
    this.bytePos += n;
    return runeCountInString(bytes);
  }

  takeQuotedScalarAsciiChunk(single: boolean): BStr {
    const bytes = this.src;
    let i = 0;
    if (single) {
      while (i < bytes.length) {
        const b = bytes.charCodeAt(i);
        if (b < 0x21 || b > 0x7e || b === 0x27) {
          break;
        }
        i++;
      }
    } else {
      while (i < bytes.length) {
        const b = bytes.charCodeAt(i);
        if (b < 0x21 || b > 0x7e || b === 0x22 || b === 0x5c) {
          break;
        }
        i++;
      }
    }
    const chunk = this.src.slice(0, i);
    this.src = this.src.slice(i);
    this.bytePos += i;
    return chunk;
  }

  fetchPlainScalarChunk(out: number[], maxChars: number, inFlow: boolean): [boolean, number] {
    const [stop, charsConsumed, bytesConsumed] = scanPlainScalarChunk(this.src, maxChars, inFlow);
    if (bytesConsumed > 0) {
      for (let j = 0; j < bytesConsumed; j++) {
        out.push(this.src.charCodeAt(j));
      }
      this.src = this.src.slice(bytesConsumed);
      this.bytePos += bytesConsumed;
    }
    return [stop, charsConsumed];
  }

  skipPlainScalarChunk(maxChars: number, inFlow: boolean): [boolean, number] {
    const [stop, charsConsumed, bytesConsumed] = scanPlainScalarChunk(this.src, maxChars, inFlow);
    if (bytesConsumed > 0) {
      this.src = this.src.slice(bytesConsumed);
      this.bytePos += bytesConsumed;
    }
    return [stop, charsConsumed];
  }

  skipWsToEolBlanks(skipTabsMode: skipTabs): [number, whitespaceResult] {
    const bytes = this.src;
    let i = 0;
    let encounteredTab = false;
    let hasYamlWs = false;
    if (skipTabsMode === skipTabs.skipTabsYes) {
      // PORT: Go's `goto done` from inside the switch is a labeled break here.
      done: while (i < bytes.length) {
        switch (bytes.charCodeAt(i)) {
          case 0x20:
            hasYamlWs = true;
            i++;
            break;
          case 0x09:
            encounteredTab = true;
            i++;
            break;
          default:
            break done;
        }
      }
    } else {
      while (i < bytes.length && bytes.charCodeAt(i) === 0x20) {
        hasYamlWs = true;
        i++;
      }
    }
    this.src = this.src.slice(i);
    this.bytePos += i;
    return [
      i,
      new whitespaceResult({
        encounteredTab: encounteredTab,
        hasYamlWs: hasYamlWs,
      }),
    ];
  }

  skipWhileNonBreakz(): number {
    let bytePos = 0;
    let charsConsumed = 0;
    // PORT: `for i, c := range in.src` decodes like utf8.DecodeRuneInString
    // (invalid byte -> RuneError, width 1). As in Go, bytePos advances by
    // utf8.RuneLen(c), which for a RuneError from an invalid byte is 3, not
    // the decoded width; Go would then panic slicing past the end while JS
    // slice clamps. Input is UTF-8 validated before the engine runs, so this
    // path is unreachable in practice.
    for (let i = 0; i < this.src.length; ) {
      const [c, width] = decodeRuneInString(this.src, i);
      if (isBreakz(c) || !isPrintable(c)) {
        break;
      }
      bytePos = i + runeLen(c);
      charsConsumed++;
      i += width;
    }
    this.src = this.src.slice(bytePos);
    this.bytePos += bytePos;
    return charsConsumed;
  }

  skipWhileBlank(): number {
    const bytes = this.src;
    let i = 0;
    while (i < bytes.length) {
      const b = bytes.charCodeAt(i);
      if (b === 0x20 || b === 0x09) {
        i++;
      } else {
        break;
      }
    }
    this.src = this.src.slice(i);
    this.bytePos += i;
    return i;
  }

  nextCharIs(c: number): boolean {
    return this.peek() === c;
  }

  nthCharIs(n: number, c: number): boolean {
    return this.peekNth(n) === c;
  }

  next2Are(c1: number, c2: number): boolean {
    return this.peek() === c1 && this.peekNth(1) === c2;
  }

  nextIsZ(): boolean {
    return this.src.length === 0;
  }

  nextIsBreak(): boolean {
    return isBreak(this.peek());
  }

  nextIsBreakz(): boolean {
    return isBreakz(this.peek());
  }

  nextIsBlank(): boolean {
    return isBlank(this.peek());
  }

  nextIsBlankOrBreak(): boolean {
    return isBlankOrBreak(this.peek());
  }

  nextIsBlankOrBreakz(): boolean {
    return isBlankOrBreakz(this.peek());
  }

  nextIsFlow(): boolean {
    return isFlow(this.peek());
  }

  nextIsDigit(): boolean {
    return isDigit(this.peek());
  }

  nextIsAlpha(): boolean {
    return isAlpha(this.peek());
  }

  nextIsDocumentStart(): boolean {
    return (
      this.peekNth(0) === 0x2d &&
      this.peekNth(1) === 0x2d &&
      this.peekNth(2) === 0x2d &&
      isBlankOrBreakz(this.peekNth(3))
    );
  }

  nextIsDocumentEnd(): boolean {
    return (
      this.peekNth(0) === 0x2e &&
      this.peekNth(1) === 0x2e &&
      this.peekNth(2) === 0x2e &&
      isBlankOrBreakz(this.peekNth(3))
    );
  }

  nextIsDocumentIndicator(): boolean {
    return this.nextIsDocumentStart() || this.nextIsDocumentEnd();
  }

  nextCanBePlainScalar(inFlow: boolean): boolean {
    const c = this.peek();
    const nc = this.peekNth(1);
    if (c === 0x3a && (isBlankOrBreakz(nc) || (inFlow && isFlow(nc)))) {
      return false;
    }
    if (inFlow && isFlow(c)) {
      return false;
    }
    return true;
  }
}

export function newStrInput(s: BStr): strInput {
  return new strInput({
    full: s,
    src: s,
    bytePos: 0,
  });
}

export function canContinuePlainScalar(ch: number, next: number, inFlow: boolean): boolean {
  if (isBlankOrBreakz(ch)) {
    return false;
  }
  if (ch === 0x3a && (isBlankOrBreakz(next) || (inFlow && isFlow(next)))) {
    return false;
  }
  return !(inFlow && isFlow(ch));
}

export function scanPlainScalarChunk(
  s: BStr,
  maxChars: number,
  inFlow: boolean,
): [stop: boolean, charsConsumed: number, bytesConsumed: number] {
  let charsConsumed = 0;
  let bytesConsumed = 0;
  let rem = s;
  while (charsConsumed < maxChars) {
    if (rem.length === 0) {
      return [true, charsConsumed, bytesConsumed];
    }
    const [ch, width] = decodeRuneInString(rem);
    let next = 0;
    if (rem.length > width) {
      [next] = decodeRuneInString(rem, width);
    }
    if (!canContinuePlainScalar(ch, next, inFlow)) {
      return [true, charsConsumed, bytesConsumed];
    }
    rem = rem.slice(width);
    charsConsumed++;
    bytesConsumed += width;
  }
  return [false, charsConsumed, bytesConsumed];
}
