// Port of yaml/internal/engine/scanner.go. See NOTICE for attribution.

import {
  type BStr,
  type strInput,
  StringBuilder,
  appendRune,
  asHex,
  byteArrToBStr,
  decodeRune,
  findNonPrintable,
  isAnchorChar,
  isBOM,
  isBlankOrBreakz,
  isBreak,
  isBreakz,
  isDigit,
  isFlow,
  isHex,
  isPrintable,
  isTagChar,
  isURIChar,
  isYamlNonSpace,
  isZ,
  newStrInput,
  runeLen,
  trimSpace,
  valid,
  validRune,
} from "./char_traits.js";
import { Marker, type rawSpan, emptyRawSpan, newMarker, newRawSpan } from "./marker.js";
import { validNamedHandleSpelling } from "./parser.js";
import {
  ScalarStyle,
  chomping,
  implicitMappingState,
  indentEntry,
  newScanError,
  newSimpleKey,
  queuedToken,
  scanErrKind,
  type scanError,
  scanToNextTokenStatus,
  simpleKey,
  skipTabs,
  tokenKind,
  type whitespaceResult,
} from "./token.js";

export const simpleKeyMaxLookahead = 1024;
export const maxDirectiveBytes = 1024;
export const maxReservedDirectiveParams = 16;

// PORT: Go `*int` / `*bool` parameters (budget, indent, leadingBlanks) have
// no TS equivalent for local variables; they are passed as a mutable box.
export class Ref<T> {
  value: T;
  constructor(value: T) {
    this.value = value;
  }
}

// PORT: Go `append(buf, s...)` with a byte string s / byte slice src.
function appendBStr(dst: number[], s: BStr): void {
  for (let i = 0; i < s.length; i++) {
    dst.push(s.charCodeAt(i));
  }
}

function appendBytes(dst: number[], src: readonly number[]): void {
  for (let i = 0; i < src.length; i++) {
    dst.push(src[i]!);
  }
}

export class flowMarker {
  mark: Marker;
  bracket: number;

  constructor(init?: { mark?: Marker; bracket?: number }) {
    this.mark = init?.mark ?? newMarker(0, false, 0, 0, 0);
    this.bracket = init?.bracket ?? 0;
  }

  clone(): flowMarker {
    return new flowMarker({ mark: this.mark.clone(), bracket: this.bracket });
  }
}

export class flowScalarBuf {
  owned: boolean;
  buf: number[];
  start: number;
  end: number;
  hasPendingWS: boolean;
  pendingWSStart: number;
  pendingWSEnd: number;

  constructor(init?: {
    owned?: boolean;
    buf?: number[];
    start?: number;
    end?: number;
    hasPendingWS?: boolean;
    pendingWSStart?: number;
    pendingWSEnd?: number;
  }) {
    this.owned = init?.owned ?? false;
    // PORT: Go nil []byte -> empty array.
    this.buf = init?.buf ?? [];
    this.start = init?.start ?? 0;
    this.end = init?.end ?? 0;
    this.hasPendingWS = init?.hasPendingWS ?? false;
    this.pendingWSStart = init?.pendingWSStart ?? 0;
    this.pendingWSEnd = init?.pendingWSEnd ?? 0;
  }

  clone(): flowScalarBuf {
    return new flowScalarBuf({
      owned: this.owned,
      buf: this.buf.slice(),
      start: this.start,
      end: this.end,
      hasPendingWS: this.hasPendingWS,
      pendingWSStart: this.pendingWSStart,
      pendingWSEnd: this.pendingWSEnd,
    });
  }

  notePendingWS(wsStart: number, wsEnd: number): void {
    if (!this.owned) {
      if (!this.hasPendingWS) {
        this.hasPendingWS = true;
        this.pendingWSStart = wsStart;
      }
      this.pendingWSEnd = wsEnd;
    }
  }

  commitPendingWS(): void {
    if (!this.owned && this.hasPendingWS) {
      this.end = this.pendingWSEnd;
      this.hasPendingWS = false;
    }
  }

  discardPendingWS(): void {
    if (!this.owned) {
      this.hasPendingWS = false;
      this.pendingWSStart = this.end;
      this.pendingWSEnd = this.end;
    }
  }
}

export function newBorrowedFlowScalarBuf(offset: number): flowScalarBuf {
  return new flowScalarBuf({
    owned: false,
    start: offset,
    end: offset,
  });
}

export class scanner {
  input: strInput = newStrInput("");
  flowNestingLimit = 0;
  blockNestingLimit = 0;
  strictIndentation = false;
  mark: Marker = newMarker(0, false, 0, 0, 0);
  tokens: queuedToken[] = [];
  err: scanError | null = null;
  streamStartProduced = false;
  streamEndProduced = false;
  documentPrefixAllowed = false;
  adjacentValueAllowedAt = 0;
  simpleKeyAllowed = false;
  simpleKeys: simpleKey[] = [];
  firstSimpleKey = 0; // -1 means None
  indent = 0;
  blockLevel = 0;
  indents: indentEntry[] = [];
  flowLevel = 0;
  tokensParsed = 0;
  tokenAvailable = false;
  leadingWhitespace = false;
  flowMappingStarted: boolean[] = [];
  implicitFlowMappingStates: implicitMappingState[] = [];
  flowMarkers: flowMarker[] = [];
  interruptedPlainByComment: Marker | null = null;
  explicitKeyTabCheckPending = false;
  bufWhitespaces: number[] = [];
  bufLeadingBreak: number[] = [];
  bufTrailingBreaks: number[] = [];

  scanErrorHere(kind: scanErrKind): scanError {
    return newScanError(this.mark.clone(), kind);
  }

  ensureCurrentCharIsPrintable(): scanError | null {
    const ch = this.input.peek();
    if (this.input.nextIsZ() || isPrintable(ch)) {
      return null;
    }
    const err = this.scanErrorHere(scanErrKind.scanErrUnexpectedCharacter);
    err.ch = ch;
    return err;
  }

  tryBorrowSlice(start: number, end: number): [BStr, boolean] {
    return this.input.sliceBytes(start, end);
  }

  promoteFlowScalarBufToOwned(startMark: Marker, buf: flowScalarBuf): scanError | null {
    if (buf.owned) {
      return null;
    }
    const [prefix, ok] = this.tryBorrowSlice(buf.start, buf.end);
    if (!ok) {
      return newScanError(startMark.clone(), scanErrKind.scanErrInputOffsetsWithoutSlice);
    }
    const [ch, bad] = findNonPrintable(prefix);
    if (bad) {
      const err = newScanError(startMark.clone(), scanErrKind.scanErrUnexpectedCharacter);
      err.ch = ch;
      return err;
    }
    const owned: number[] = [];
    appendBStr(owned, prefix);
    // PORT: Go `*buf = flowScalarBuf{owned: true, buf: owned}` resets every
    // field of the caller's struct in place.
    buf.owned = true;
    buf.buf = owned;
    buf.start = 0;
    buf.end = 0;
    buf.hasPendingWS = false;
    buf.pendingWSStart = 0;
    buf.pendingWSEnd = 0;
    return null;
  }

  nextQueuedToken(): [queuedToken | null, boolean, scanError | null] {
    if (this.err !== null) {
      return [null, false, null];
    }
    if (this.streamEndProduced) {
      return [null, false, null];
    }
    if (!this.tokenAvailable) {
      const err = this.fetchMoreTokens();
      if (err !== null) {
        this.err = err;
        return [null, false, err];
      }
    }
    if (this.tokens.length === 0) {
      return [null, false, null];
    }
    // PORT: Go copies s.tokens[0] and reslices; shift() removes the element
    // from the queue, so the returned object is no longer shared.
    const tok = this.tokens.shift()!;
    this.tokenAvailable = false;
    this.tokensParsed++;
    if (tok.kind === tokenKind.tokenStreamEnd) {
      this.streamEndProduced = true;
    }
    return [tok, true, null];
  }

  fetchMoreTokens(): scanError | null {
    for (;;) {
      let needMore = false;
      if (this.tokens.length === 0) {
        needMore = true;
      } else {
        const err = this.staleSimpleKeys();
        if (err !== null) {
          return err;
        }
        if (
          this.firstSimpleKey >= 0 &&
          this.simpleKeys[this.firstSimpleKey]!.tokenNumber === this.tokensParsed
        ) {
          needMore = true;
        }
      }
      if (this.tokens.length > 0) {
        const lastKind = this.tokens[this.tokens.length - 1]!.kind;
        if (lastKind === tokenKind.tokenDocumentEnd || lastKind === tokenKind.tokenDocumentStart) {
          break;
        }
      }
      if (!needMore) {
        break;
      }
      const err = this.fetchNextToken();
      if (err !== null) {
        return err;
      }
    }
    this.tokenAvailable = true;
    return null;
  }

  fetchNextToken(): scanError | null {
    return this.fetchNextTokenImpl();
  }

  fetchNextTokenImpl(): scanError | null {
    this.input.lookahead(1);

    if (!this.streamStartProduced) {
      this.fetchStreamStart();
      return null;
    }
    for (;;) {
      const [outcome, err] = this.skipToNextToken();
      if (err !== null) {
        return err;
      }
      if (outcome.sawComment && this.tokens.length > 0) {
        return null;
      }
      if (!outcome.sawComment) {
        break;
      }
    }

    {
      const err = this.staleSimpleKeys();
      if (err !== null) {
        return err;
      }
    }

    const mark = this.mark.clone();
    this.unrollIndent(mark.col);

    this.input.lookahead(4);
    if (this.input.nextIsZ()) {
      return this.fetchStreamEnd();
    }

    {
      const err = this.ensureCurrentCharIsPrintable();
      if (err !== null) {
        return err;
      }
    }

    if (this.mark.col === 0) {
      if (this.input.nextCharIs(0x25 /* % */)) {
        return this.fetchDirective();
      } else if (this.input.nextIsDocumentStart()) {
        return this.fetchDocumentIndicator(tokenKind.tokenDocumentStart);
      } else if (this.input.nextIsDocumentEnd()) {
        const err = this.fetchDocumentIndicator(tokenKind.tokenDocumentEnd);
        if (err !== null) {
          return err;
        }
        const [, err2] = this.skipWsToEol(skipTabs.skipTabsYes);
        if (err2 !== null) {
          return err2;
        }
        if (!this.input.nextIsBreakz()) {
          return this.scanErrorHere(scanErrKind.scanErrInvalidDocumentEnd);
        }
        return null;
      }
    }

    if (this.documentPrefixAllowed) {
      this.documentPrefixAllowed = false;
    }

    if (this.strictIndentation && this.flowLevel > 0 && this.mark.col <= this.flowBlockIndent()) {
      return this.scanErrorHere(scanErrKind.scanErrInvalidIndentation);
    }

    const c = this.input.peek();
    const nc = this.input.peekNth(1);
    // PORT: Go expression-less switch -> if/else chain in the same order.
    if (c === 0x5b /* [ */) {
      return this.fetchFlowCollectionStart(tokenKind.tokenFlowSequenceStart);
    } else if (c === 0x7b /* { */) {
      return this.fetchFlowCollectionStart(tokenKind.tokenFlowMappingStart);
    } else if (c === 0x5d /* ] */) {
      return this.fetchFlowCollectionEnd(tokenKind.tokenFlowSequenceEnd, 0x5b /* [ */, 0x5d /* ] */);
    } else if (c === 0x7d /* } */) {
      return this.fetchFlowCollectionEnd(tokenKind.tokenFlowMappingEnd, 0x7b /* { */, 0x7d /* } */);
    } else if (c === 0x2c /* , */) {
      return this.fetchFlowEntry();
    } else if (c === 0x2d /* - */ && isBlankOrBreakz(nc)) {
      return this.fetchBlockEntry();
    } else if (c === 0x3f /* ? */ && isBlankOrBreakz(nc)) {
      return this.fetchKey();
    } else if (c === 0x3a /* : */ && isBlankOrBreakz(nc)) {
      return this.fetchValue();
    } else if (
      c === 0x3a /* : */ &&
      this.flowLevel > 0 &&
      (isFlow(nc) || this.mark.charIndex === this.adjacentValueAllowedAt)
    ) {
      return this.fetchFlowValue();
    } else if (c === 0x2a /* * */) {
      return this.fetchAnchor(true);
    } else if (c === 0x26 /* & */) {
      return this.fetchAnchor(false);
    } else if (c === 0x21 /* ! */) {
      return this.fetchTag();
    } else if (c === 0x7c /* | */ && this.flowLevel === 0) {
      return this.fetchBlockScalar(true);
    } else if (c === 0x3e /* > */ && this.flowLevel === 0) {
      return this.fetchBlockScalar(false);
    } else if (c === 0x27 /* ' */) {
      return this.fetchFlowScalar(true);
    } else if (c === 0x22 /* " */) {
      return this.fetchFlowScalar(false);
    } else if (c === 0x2d /* - */ && !isBlankOrBreakz(nc)) {
      return this.fetchPlainScalar();
    } else if ((c === 0x3a /* : */ || c === 0x3f /* ? */) && !isBlankOrBreakz(nc) && this.flowLevel === 0) {
      return this.fetchPlainScalar();
    } else if (isBOM(c)) {
      return this.scanErrorHere(scanErrKind.scanErrBomInsideDocument);
    } else if (
      c === 0x7c /* | */ ||
      c === 0x3e /* > */ ||
      c === 0x25 /* % */ ||
      c === 0x40 /* @ */ ||
      c === 0x60 /* ` */
    ) {
      const err = this.scanErrorHere(scanErrKind.scanErrUnexpectedCharacter);
      err.ch = c;
      return err;
    } else {
      return this.fetchPlainScalar();
    }
  }

  simpleKeyExpected(mark: Marker): scanError {
    return newScanError(mark.clone(), scanErrKind.scanErrSimpleKeyExpected);
  }

  staleSimpleKeys(): scanError | null {
    while (this.firstSimpleKey >= 0) {
      const index = this.firstSimpleKey;
      // PORT: Go `sk := &s.simpleKeys[index]` -> shared reference.
      const sk = this.simpleKeys[index]!;
      const isLineStale = this.flowLevel === 0 && sk.mark.line < this.mark.line;
      const isLengthStale = this.mark.charIndex - sk.mark.charIndex > simpleKeyMaxLookahead;
      if (!isLineStale && !isLengthStale) {
        break;
      }
      if (sk.required) {
        return this.simpleKeyExpected(sk.mark);
      }
      sk.possible = false;
      let nextFirst = -1;
      for (let i = index + 1; i < this.simpleKeys.length; i++) {
        if (this.simpleKeys[i]!.possible) {
          nextFirst = i;
          break;
        }
      }
      this.firstSimpleKey = nextFirst;
    }
    return null;
  }

  skipToNextToken(): [scanToNextTokenStatus, scanError | null] {
    const consumeLinebreak = (): void => {
      this.input.lookahead(2);
      this.skipLinebreak();
      if (this.flowLevel === 0) {
        this.allowSimpleKey();
      }
    };

    const outcome = new scanToNextTokenStatus();
    // PORT: Go `goto afterLoop` from the default case -> labeled break.
    afterLoop: for (;;) {
      const ch = this.input.lookCh();
      if (this.explicitKeyTabCheckPending) {
        switch (ch) {
          case 0x09 /* \t */: {
            const err = this.skipExplicitKeyTab();
            if (err !== null) {
              return [outcome, err];
            }
            continue afterLoop;
          }
          case 0x20 /*   */:
          case 0x0a /* \n */:
          case 0x0d /* \r */:
          case 0x23 /* # */:
            break;
          case 0x26 /* & */:
          case 0x21 /* ! */:
            if (!this.strictIndentation) {
              this.explicitKeyTabCheckPending = false;
            }
            break;
          default:
            this.explicitKeyTabCheckPending = false;
        }
      }

      if (ch === 0x09 /* \t */) {
        let indent = this.indent;
        if (this.strictIndentation && this.flowLevel > 0) {
          indent = this.flowBlockIndent() + 1;
        }
        if (this.isWithinBlock() && this.leadingWhitespace && this.mark.col < indent) {
          const [charsConsumed] = this.input.skipWsToEolBlanks(skipTabs.skipTabsYes);
          this.mark.col += charsConsumed;
          this.mark.charIndex += charsConsumed;
          [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();

          if (this.input.lookCh() === 0x23 /* # */) {
            continue afterLoop;
          }
          if (!this.input.nextIsBreakz()) {
            return [outcome, this.scanErrorHere(scanErrKind.scanErrTabInBlockIndentation)];
          }
          const look = this.input.lookCh();
          if (look === 0x0a /* \n */ || look === 0x0d /* \r */) {
            consumeLinebreak();
          }
        } else {
          this.skipBlank();
        }
      } else if (ch === 0x20 /*   */) {
        this.skipBlank();
      } else if (ch === 0x0a /* \n */ || ch === 0x0d /* \r */) {
        consumeLinebreak();
      } else if (isBOM(ch) && this.documentPrefixAllowed && this.flowLevel === 0 && this.mark.col === 0) {
        this.skipBom();
      } else if (ch === 0x23 /* # */) {
        outcome.sawComment = true;
        const err = this.skipComment();
        if (err !== null) {
          return [outcome, err];
        }
        const look = this.input.lookCh();
        if (look === 0x0a /* \n */ || look === 0x0d /* \r */) {
          consumeLinebreak();
        }
        return [outcome, null];
      } else {
        break afterLoop;
      }
    }
    // afterLoop:
    if (this.interruptedPlainByComment !== null) {
      const errMark = this.interruptedPlainByComment.clone();
      this.interruptedPlainByComment = null;
      const isImmediateNextLine = this.mark.line === errMark.line + 1;
      if (this.flowLevel === 0 && isImmediateNextLine && this.mark.col > this.indent) {
        this.input.lookahead(4);
        if (
          !this.input.nextIsZ() &&
          !this.input.nextIsDocumentIndicator() &&
          this.input.nextCanBePlainScalar(false)
        ) {
          return [outcome, newScanError(errMark.clone(), scanErrKind.scanErrCommentInterceptedScalar)];
        }
      }
    }
    return [outcome, null];
  }

  skipExplicitKeyTab(): scanError | null {
    if (this.leadingWhitespace && this.mark.col <= this.indent) {
      const tabMark = this.mark.clone();
      const [charsConsumed] = this.input.skipWsToEolBlanks(skipTabs.skipTabsYes);
      this.mark.col += charsConsumed;
      this.mark.charIndex += charsConsumed;
      [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
      if (this.input.lookCh() !== 0x23 /* # */ && !this.input.nextIsBreakz()) {
        return newScanError(tabMark.clone(), scanErrKind.scanErrTabNotAllowed);
      }
    } else {
      this.skipBlank();
    }
    this.disallowSimpleKey();
    return null;
  }

  skipComment(): scanError | null {
    this.skipCommentChar();
    const n = this.input.skipWhileNonBreakz();
    this.mark.charIndex += n;
    this.mark.col += n;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
    return this.ensureCurrentCharIsPrintable();
  }

  skipWsToEol(skipTabsMode: skipTabs): [whitespaceResult, scanError | null] {
    const [charsConsumed, ws] = this.input.skipWsToEolBlanks(skipTabsMode);
    this.mark.col += charsConsumed;
    this.mark.charIndex += charsConsumed;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();

    if (this.input.lookCh() !== 0x23 /* # */) {
      return [ws, null];
    }
    if (!ws.foundTabs() && !ws.hasValidYamlWs()) {
      return [ws, this.scanErrorHere(scanErrKind.scanErrCommentNotSeparated)];
    }
    const err = this.skipComment();
    if (err !== null) {
      return [ws, err];
    }
    return [ws, null];
  }

  skipYamlWhitespace(): [boolean, scanError | null] {
    let needWhitespace = true;
    // PORT: Go `goto done` from the default case -> labeled break.
    done: for (;;) {
      switch (this.input.lookCh()) {
        case 0x20 /*   */:
          this.skipBlank();
          needWhitespace = false;
          break;
        case 0x09 /* \t */: {
          const err = this.skipExplicitKeyTab();
          if (err !== null) {
            return [false, err];
          }
          needWhitespace = false;
          break;
        }
        case 0x0a /* \n */:
        case 0x0d /* \r */:
          this.input.lookahead(2);
          this.skipLinebreak();
          if (this.flowLevel === 0) {
            this.allowSimpleKey();
          }
          needWhitespace = false;
          break;
        case 0x23 /* # */:
          if (needWhitespace) {
            const err = this.skipComment();
            if (err !== null) {
              return [false, err];
            }
          } else {
            const err = this.skipComment();
            if (err !== null) {
              return [false, err];
            }
            return [true, null];
          }
          break;
        default:
          break done;
      }
    }
    // done:
    if (needWhitespace && !this.input.nextIsZ()) {
      return [false, this.scanErrorHere(scanErrKind.scanErrExpectedWhitespace)];
    }
    return [false, null];
  }

  readBreak(dst: number[]): void {
    this.skipBreak();
    dst.push(0x0a /* \n */);
  }

  insertToken(pos: number, tok: queuedToken): void {
    const oldLen = this.tokens.length;
    if (pos > oldLen) {
      throw new Error("unreachable: insertToken position out of bounds");
    }
    // PORT: Go panics (slice bounds) on a negative pos; Array.splice would
    // silently count from the end instead.
    if (pos < 0) {
      throw new Error("unreachable: insertToken negative position");
    }
    this.tokens.splice(pos, 0, tok);
  }

  simpleKeyTokenIndex(key: simpleKey, errorMark: Marker): [number, scanError | null] {
    if (key.tokenNumber < this.tokensParsed) {
      return [0, newScanError(errorMark.clone(), scanErrKind.scanErrInvalidSimpleKey)];
    }
    const tokenIndex = key.tokenNumber - this.tokensParsed;
    if (tokenIndex > this.tokens.length) {
      return [0, newScanError(errorMark.clone(), scanErrKind.scanErrInvalidSimpleKey)];
    }
    return [tokenIndex, null];
  }

  allowSimpleKey(): void {
    this.simpleKeyAllowed = true;
  }

  disallowSimpleKey(): void {
    this.simpleKeyAllowed = false;
  }

  skipBlank(): void {
    this.input.skip();
    this.mark.charIndex++;
    this.mark.col++;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
  }

  skipNonBlank(): void {
    this.input.skip();
    this.mark.charIndex++;
    this.mark.col++;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
    this.leadingWhitespace = false;
  }

  skipBom(): void {
    this.input.skip();
    this.mark.charIndex++;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
  }

  skipCommentChar(): void {
    this.input.skip();
    this.mark.charIndex++;
    this.mark.col++;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
  }

  skipNNonBlank(count: number): void {
    for (let i = 0; i < count; i++) {
      this.input.skip();
      this.mark.charIndex++;
      this.mark.col++;
    }
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
    this.leadingWhitespace = false;
  }

  skipNl(): void {
    this.input.skip();
    this.mark.charIndex++;
    this.mark.col = 0;
    this.mark.line++;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
    this.leadingWhitespace = true;
  }

  skipBreak(): void {
    const c = this.input.peek();
    const nc = this.input.peekNth(1);
    if (c === 0x0d /* \r */ && nc === 0x0a /* \n */) {
      this.skipBlank();
    }
    this.skipNl();
  }

  skipLinebreak(): void {
    if (this.input.next2Are(0x0d /* \r */, 0x0a /* \n */)) {
      this.skipBlank();
      this.skipNl();
    } else if (this.input.nextIsBreak()) {
      this.skipNl();
    }
  }

  fetchStreamStart(): void {
    const mark = this.mark.clone();
    this.indent = -1;
    this.streamStartProduced = true;
    this.allowSimpleKey();
    this.tokens.push(
      new queuedToken({
        span: emptyRawSpan(mark.clone()),
        kind: tokenKind.tokenStreamStart,
      }),
    );
    this.simpleKeys.push(newSimpleKey());
  }

  fetchStreamEnd(): scanError | null {
    if (this.flowMarkers.length > 0) {
      const open = this.flowMarkers.pop()!;
      const err = newScanError(open.mark.clone(), scanErrKind.scanErrUnclosedFlowCollection);
      err.closing = open.bracket;
      return err;
    }
    for (let i = 0; i < this.simpleKeys.length; i++) {
      const sk = this.simpleKeys[i]!;
      if (sk.required && sk.possible) {
        return this.simpleKeyExpected(sk.mark);
      }
      sk.possible = false;
    }
    this.firstSimpleKey = -1;

    this.unrollIndent(-1);
    {
      const err = this.removeSimpleKey();
      if (err !== null) {
        return err;
      }
    }
    this.disallowSimpleKey();

    this.tokens.push(
      new queuedToken({
        span: emptyRawSpan(this.mark.clone()),
        kind: tokenKind.tokenStreamEnd,
      }),
    );
    return null;
  }

  fetchDirective(): scanError | null {
    this.unrollIndent(-1);
    {
      const err = this.removeSimpleKey();
      if (err !== null) {
        return err;
      }
    }
    this.disallowSimpleKey();

    const tokenIndex = this.tokens.length;
    const [tok, err] = this.scanDirective();
    if (err !== null) {
      return err;
    }
    this.insertToken(tokenIndex, tok);
    return null;
  }

  spendDirectiveBytes(budget: Ref<number>, bytes: number, startMark: Marker): scanError | null {
    if (budget.value < bytes) {
      return newScanError(startMark.clone(), scanErrKind.scanErrDirectiveByteLimitExceeded);
    }
    budget.value -= bytes;
    return null;
  }

  fetchDirectiveWord(out: StringBuilder, budget: Ref<number>): [number, boolean] {
    let nChars = 0;
    for (;;) {
      const c = this.input.lookCh();
      if (!isYamlNonSpace(c) || isZ(c)) {
        break;
      }
      const cLen = runeLen(c);
      if (cLen > budget.value) {
        return [0, false];
      }
      budget.value -= cLen;
      out.writeRune(c);
      this.input.skip();
      nChars++;
    }
    return [nChars, true];
  }

  scanDirective(): [queuedToken, scanError | null] {
    const startMark = this.mark.clone();
    this.skipNonBlank(); // eat '%'

    const budget = new Ref(maxDirectiveBytes);
    const [name, nameErr] = this.scanDirectiveName(budget);
    if (nameErr !== null) {
      return [new queuedToken(), nameErr];
    }
    let err: scanError | null = null;
    let separatedComment = false;
    let tok: queuedToken;
    switch (name) {
      case "YAML":
        [tok, err] = this.scanVersionDirectiveValue(startMark);
        break;
      case "TAG":
        [tok, err] = this.scanTagDirectiveValue(startMark, budget);
        break;
      default: {
        // PORT: Go nil []string -> null (token.ts convention); appended lazily.
        let params: BStr[] | null = null;
        while (this.input.nextIsBlank()) {
          const nBlanks = this.input.skipWhileBlank();
          this.mark.charIndex += nBlanks;
          this.mark.col += nBlanks;
          [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();

          if (this.input.peek() === 0x23 /* # */) {
            separatedComment = true;
            break; // breaks the while loop, as in Go
          }
          if (!isBlankOrBreakz(this.input.peek())) {
            const spendErr = this.spendDirectiveBytes(budget, nBlanks, startMark);
            if (spendErr !== null) {
              return [new queuedToken(), spendErr];
            }
            if ((params === null ? 0 : params.length) >= maxReservedDirectiveParams) {
              return [
                new queuedToken(),
                newScanError(startMark.clone(), scanErrKind.scanErrTooManyReservedDirectiveParams),
              ];
            }
            const param = new StringBuilder();
            const [nChars, ok] = this.fetchDirectiveWord(param, budget);
            if (!ok) {
              return [
                new queuedToken(),
                newScanError(startMark.clone(), scanErrKind.scanErrDirectiveByteLimitExceeded),
              ];
            }
            this.mark.charIndex += nChars;
            this.mark.col += nChars;
            [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
            if (params === null) {
              params = [];
            }
            params.push(param.string());
          }
        }
        tok = new queuedToken({
          span: newRawSpan(startMark.clone(), this.mark.clone()),
          kind: tokenKind.tokenReservedDirective,
          text1: name,
          params: params,
        });
      }
    }
    if (err !== null) {
      return [new queuedToken(), err];
    }

    if (separatedComment) {
      const e = this.skipComment();
      if (e !== null) {
        return [new queuedToken(), e];
      }
    } else {
      const [, e] = this.skipWsToEol(skipTabs.skipTabsYes);
      if (e !== null) {
        return [new queuedToken(), e];
      }
    }

    if (this.input.nextIsBreakz()) {
      this.input.lookahead(2);
      this.skipLinebreak();
      return [tok, null];
    }
    return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInvalidDirectiveTerminator)];
  }

  scanVersionDirectiveValue(startMark: Marker): [queuedToken, scanError | null] {
    const nBlanks = this.input.skipWhileBlank();
    this.mark.charIndex += nBlanks;
    this.mark.col += nBlanks;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();

    const [major, majorErr] = this.scanVersionDirectiveNumber(startMark);
    if (majorErr !== null) {
      return [new queuedToken(), majorErr];
    }
    if (this.input.peek() !== 0x2e /* . */) {
      return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrMissingYamlVersionSeparator)];
    }
    this.skipNonBlank();
    const [minor, minorErr] = this.scanVersionDirectiveNumber(startMark);
    if (minorErr !== null) {
      return [new queuedToken(), minorErr];
    }
    return [
      new queuedToken({
        span: newRawSpan(startMark.clone(), this.mark.clone()),
        kind: tokenKind.tokenVersionDirective,
        major: major,
        minor: minor,
      }),
      null,
    ];
  }

  scanDirectiveName(budget: Ref<number>): [BStr, scanError | null] {
    const startMark = this.mark.clone();
    const out = new StringBuilder();
    const [nChars, ok] = this.fetchDirectiveWord(out, budget);
    if (!ok) {
      return ["", newScanError(startMark.clone(), scanErrKind.scanErrDirectiveByteLimitExceeded)];
    }
    this.mark.charIndex += nChars;
    this.mark.col += nChars;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();

    if (out.len() === 0) {
      return ["", newScanError(startMark.clone(), scanErrKind.scanErrMissingDirectiveName)];
    }
    if (!isBlankOrBreakz(this.input.peek())) {
      return ["", newScanError(startMark.clone(), scanErrKind.scanErrInvalidDirectiveName)];
    }
    return [out.string(), null];
  }

  scanVersionDirectiveNumber(startMark: Marker): [number, scanError | null] {
    // PORT: Go uint32; at most 9 decimal digits (< 2^32), so no wraparound.
    let val = 0;
    let length = 0;
    for (;;) {
      const ch = this.input.lookCh();
      if (!isDigit(ch)) {
        break;
      }
      if (length + 1 > 9) {
        return [0, newScanError(startMark.clone(), scanErrKind.scanErrYamlVersionTooLong)];
      }
      length++;
      val = val * 10 + (ch - 0x30 /* '0' */);
      this.skipNonBlank();
    }
    if (length === 0) {
      return [0, newScanError(startMark.clone(), scanErrKind.scanErrMissingYamlVersion)];
    }
    return [val, null];
  }

  scanTagDirectiveValue(startMark: Marker, budget: Ref<number>): [queuedToken, scanError | null] {
    let nBlanks = this.input.skipWhileBlank();
    this.mark.charIndex += nBlanks;
    this.mark.col += nBlanks;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
    {
      const err = this.spendDirectiveBytes(budget, nBlanks, startMark);
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }

    const [handle, handleErr] = this.scanTagHandleDirective(startMark, budget);
    if (handleErr !== null) {
      return [new queuedToken(), handleErr];
    }

    nBlanks = this.input.skipWhileBlank();
    this.mark.charIndex += nBlanks;
    this.mark.col += nBlanks;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
    {
      const err = this.spendDirectiveBytes(budget, nBlanks, startMark);
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }
    // YAML 1.2.2 production [88] requires s-separate-in-line between the
    // handle and the prefix. Record where a prefix starts without it; the
    // parser reports it when it processes the directive (spec §7.1). A break
    // or end of input here keeps the existing prefix diagnostics.
    this.input.lookahead(1);
    let prefixGap: Marker | null = null;
    if (nBlanks === 0 && !this.input.nextIsBlankOrBreakz()) {
      const gapAt = this.mark.clone();
      prefixGap = gapAt;
    }

    const [prefix, prefixErr] = this.scanTagPrefixDirective(startMark, budget);
    if (prefixErr !== null) {
      return [new queuedToken(), prefixErr];
    }

    this.input.lookahead(1);
    if (this.input.nextIsBlankOrBreakz()) {
      return [
        new queuedToken({
          span: newRawSpan(startMark.clone(), this.mark.clone()),
          kind: tokenKind.tokenTagDirective,
          text1: handle,
          text2: prefix,
          badNamedHandle: !validNamedHandleSpelling(handle),
          prefixGap: prefixGap,
        }),
        null,
      ];
    }
    return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInvalidTagDirectiveTerminator)];
  }

  scanTagHandleDirective(mark: Marker, budget: Ref<number>): [BStr, scanError | null] {
    const out = new StringBuilder();
    if (this.input.lookCh() !== 0x21 /* ! */) {
      return ["", newScanError(mark.clone(), scanErrKind.scanErrExpectedTagBang)];
    }
    {
      const err = this.spendDirectiveBytes(budget, 1, mark);
      if (err !== null) {
        return ["", err];
      }
    }
    out.writeByte(0x21 /* ! */);
    this.skipNonBlank();

    this.input.lookahead(1);
    while (this.input.nextIsAlpha()) {
      const err = this.spendDirectiveBytes(budget, 1, mark);
      if (err !== null) {
        return ["", err];
      }
      out.writeRune(this.input.peek());
      this.skipNonBlank();
      this.input.lookahead(1);
    }

    if (this.input.peek() === 0x21 /* ! */) {
      const err = this.spendDirectiveBytes(budget, 1, mark);
      if (err !== null) {
        return ["", err];
      }
      out.writeByte(0x21 /* ! */);
      this.skipNonBlank();
    } else if (out.string() !== "!") {
      return ["", newScanError(mark.clone(), scanErrKind.scanErrExpectedTagDirectiveBang)];
    }
    return [out.string(), null];
  }

  scanTagPrefixDirective(startMark: Marker, budget: Ref<number>): [BStr, scanError | null] {
    const out = new StringBuilder();
    if (this.input.lookCh() === 0x21 /* ! */) {
      const err = this.spendDirectiveBytes(budget, 1, startMark);
      if (err !== null) {
        return ["", err];
      }
      out.writeByte(0x21 /* ! */);
      this.skipNonBlank();
    } else if (!isTagChar(this.input.peek())) {
      const err = newScanError(startMark.clone(), scanErrKind.scanErrInvalidGlobalTagCharacter);
      err.ch = this.input.peek();
      return ["", err];
    } else if (this.input.peek() === 0x25 /* % */) {
      const [ch, err] = this.scanURIEscapesWithBudget(startMark, budget);
      if (err !== null) {
        return ["", err];
      }
      out.writeRune(ch);
    } else {
      const c = this.input.peek();
      const err = this.spendDirectiveBytes(budget, runeLen(c), startMark);
      if (err !== null) {
        return ["", err];
      }
      out.writeRune(c);
      this.skipNonBlank();
    }

    while (isURIChar(this.input.lookCh())) {
      if (this.input.peek() === 0x25 /* % */) {
        const [ch, err] = this.scanURIEscapesWithBudget(startMark, budget);
        if (err !== null) {
          return ["", err];
        }
        out.writeRune(ch);
      } else {
        const c = this.input.peek();
        const err = this.spendDirectiveBytes(budget, runeLen(c), startMark);
        if (err !== null) {
          return ["", err];
        }
        out.writeRune(c);
        this.skipNonBlank();
      }
    }
    return [out.string(), null];
  }

  fetchTag(): scanError | null {
    this.saveSimpleKey();
    this.disallowSimpleKey();
    const [tok, err] = this.scanTag();
    if (err !== null) {
      return err;
    }
    this.tokens.push(tok);
    return null;
  }

  scanTag(): [queuedToken, scanError | null] {
    const startMark = this.mark.clone();
    this.input.lookahead(2);

    let handle: BStr = "";
    let suffix: BStr = "";
    let err: scanError | null;
    if (this.input.nthCharIs(1, 0x3c /* < */)) {
      [suffix, err] = this.scanVerbatimTag(startMark);
      if (err !== null) {
        return [new queuedToken(), err];
      }
    } else {
      [handle, err] = this.scanTagHandle(false, startMark);
      if (err !== null) {
        return [new queuedToken(), err];
      }
      if (handle.length >= 2 && handle.startsWith("!") && handle.endsWith("!")) {
        [suffix, err] = this.scanTagShorthandSuffix(startMark, "");
        if (err !== null) {
          return [new queuedToken(), err];
        }
      } else {
        [suffix, err] = this.scanTagShorthandSuffix(startMark, handle);
        if (err !== null) {
          return [new queuedToken(), err];
        }
        handle = "!";
        if (suffix === "") {
          handle = "";
          suffix = "!";
        }
      }
    }

    if (
      isBlankOrBreakz(this.input.lookCh()) ||
      (this.flowLevel > 0 &&
        isFlow(this.input.peek()) &&
        this.input.peek() !== 0x5b /* [ */ &&
        this.input.peek() !== 0x7b /* { */)
    ) {
      return [
        new queuedToken({
          span: newRawSpan(startMark.clone(), this.mark.clone()),
          kind: tokenKind.tokenTag,
          text1: handle,
          text2: suffix,
        }),
        null,
      ];
    }
    return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInvalidTagTerminator)];
  }

  scanTagHandle(directive: boolean, mark: Marker): [BStr, scanError | null] {
    const out = new StringBuilder();
    if (this.input.lookCh() !== 0x21 /* ! */) {
      return ["", newScanError(mark.clone(), scanErrKind.scanErrExpectedTagBang)];
    }
    out.writeRune(this.input.peek());
    this.skipNonBlank();

    while (this.input.nextIsAlpha()) {
      out.writeRune(this.input.peek());
      this.skipNonBlank();
      this.input.lookahead(1);
    }

    if (this.input.peek() === 0x21 /* ! */) {
      out.writeRune(this.input.peek());
      this.skipNonBlank();
    } else if (directive && out.string() !== "!") {
      return ["", newScanError(mark.clone(), scanErrKind.scanErrExpectedTagDirectiveBang)];
    }
    return [out.string(), null];
  }

  scanVerbatimTag(startMark: Marker): [BStr, scanError | null] {
    this.skipNonBlank();
    this.skipNonBlank();

    const out = new StringBuilder();
    while (isURIChar(this.input.lookCh())) {
      if (this.input.peek() === 0x25 /* % */) {
        const [ch, err] = this.scanURIEscapesWithBudget(startMark, null);
        if (err !== null) {
          return ["", err];
        }
        out.writeRune(ch);
      } else {
        out.writeRune(this.input.peek());
        this.skipNonBlank();
      }
    }
    if (out.len() === 0) {
      return ["", newScanError(startMark.clone(), scanErrKind.scanErrMissingTagUri)];
    }
    if (this.input.peek() !== 0x3e /* > */) {
      return ["", newScanError(startMark.clone(), scanErrKind.scanErrUnclosedVerbatimTag)];
    }
    this.skipNonBlank();
    return [out.string(), null];
  }

  scanTagShorthandSuffix(mark: Marker, head: BStr): [BStr, scanError | null] {
    let length = head.length;
    const out = new StringBuilder();
    if (length > 1) {
      out.writeString(head.slice(1));
    }
    while (isTagChar(this.input.lookCh())) {
      if (this.input.peek() === 0x25 /* % */) {
        const [ch, err] = this.scanURIEscapesWithBudget(mark, null);
        if (err !== null) {
          return ["", err];
        }
        out.writeRune(ch);
      } else {
        out.writeRune(this.input.peek());
        this.skipNonBlank();
      }
      length++;
    }
    if (length === 0) {
      return ["", newScanError(mark.clone(), scanErrKind.scanErrMissingTagUri)];
    }
    return [out.string(), null];
  }

  scanURIEscapesWithBudget(startMark: Marker, budget: Ref<number> | null): [number, scanError | null] {
    let width = 0;
    // PORT: Go `var bytes [4]byte` -> fixed 4-slot array; bytesLen <= 4.
    const bytes: number[] = [0, 0, 0, 0];
    let bytesLen = 0;
    for (;;) {
      this.input.lookahead(3);
      const c = this.input.peekNth(1);
      const nc = this.input.peekNth(2);
      if (!(this.input.peek() === 0x25 /* % */ && isHex(c) && isHex(nc))) {
        return [0, newScanError(startMark.clone(), scanErrKind.scanErrInvalidTagEscape)];
      }
      if (budget !== null) {
        const err = this.spendDirectiveBytes(budget, 3, startMark);
        if (err !== null) {
          return [0, err];
        }
      }
      // PORT: Go byte() truncation; the value is already <= 0xFF.
      const b = ((asHex(c) << 4) + asHex(nc)) & 0xff;
      if (width === 0) {
        if ((b & 0x80) === 0x00) {
          width = 1;
        } else if ((b & 0xe0) === 0xc0) {
          width = 2;
        } else if ((b & 0xf0) === 0xe0) {
          width = 3;
        } else if ((b & 0xf8) === 0xf0) {
          width = 4;
        } else {
          return [0, newScanError(startMark.clone(), scanErrKind.scanErrInvalidTagUtf8LeadingByte)];
        }
      } else if ((b & 0xc0) !== 0x80) {
        return [0, newScanError(startMark.clone(), scanErrKind.scanErrInvalidTagUtf8TrailingByte)];
      }
      bytes[bytesLen] = b;
      bytesLen++;
      this.skipNNonBlank(3);
      width--;
      if (width === 0) {
        break;
      }
    }
    const seq = bytes.slice(0, bytesLen);
    if (!valid(seq)) {
      return [0, newScanError(startMark.clone(), scanErrKind.scanErrInvalidTagUtf8)];
    }
    const [ch] = decodeRune(seq);
    return [ch, null];
  }

  fetchAnchor(alias: boolean): scanError | null {
    this.saveSimpleKey();
    this.disallowSimpleKey();
    const [tok, err] = this.scanAnchor(alias);
    if (err !== null) {
      return err;
    }
    this.tokens.push(tok);
    return null;
  }

  scanAnchor(alias: boolean): [queuedToken, scanError | null] {
    const startMark = this.mark.clone();
    this.skipNonBlank();

    const [start, hasStart] = this.input.byteOffset();
    if (hasStart) {
      while (isAnchorChar(this.input.lookCh())) {
        this.skipNonBlank();
      }
      const [end] = this.input.byteOffset();
      if (start === end) {
        return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrMissingAnchorOrAliasName)];
      }
      const [slice, ok] = this.tryBorrowSlice(start, end);
      if (!ok) {
        return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInputOffsetsWithoutSlice)];
      }
      let kind = tokenKind.tokenAnchor;
      if (alias) {
        kind = tokenKind.tokenAlias;
      }
      return [
        new queuedToken({
          span: newRawSpan(startMark.clone(), this.mark.clone()),
          kind: kind,
          text1: slice,
        }),
        null,
      ];
    }

    const name = new StringBuilder();
    while (isAnchorChar(this.input.lookCh())) {
      name.writeRune(this.input.peek());
      this.skipNonBlank();
    }
    if (name.len() === 0) {
      return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrMissingAnchorOrAliasName)];
    }
    let kind = tokenKind.tokenAnchor;
    if (alias) {
      kind = tokenKind.tokenAlias;
    }
    return [
      new queuedToken({
        span: newRawSpan(startMark.clone(), this.mark.clone()),
        kind: kind,
        text1: name.string(),
      }),
      null,
    ];
  }

  fetchFlowCollectionStart(tok: tokenKind): scanError | null {
    this.saveSimpleKey();

    const startMark = this.mark.clone();
    const indicator = this.input.peek();
    this.flowMarkers.push(new flowMarker({ mark: startMark.clone(), bracket: indicator }));

    this.rollOneColIndent();
    {
      const err = this.increaseFlowLevel();
      if (err !== null) {
        return err;
      }
    }
    this.allowSimpleKey();

    this.skipNonBlank();
    const endMark = this.mark.clone();

    if (tok === tokenKind.tokenFlowMappingStart) {
      this.flowMappingStarted.push(true);
    } else {
      this.flowMappingStarted.push(false);
      this.implicitFlowMappingStates.push(new implicitMappingState());
    }

    const tokenIndex = this.tokens.length;
    {
      const [, err] = this.skipWsToEol(skipTabs.skipTabsYes);
      if (err !== null) {
        return err;
      }
    }

    this.insertToken(
      tokenIndex,
      new queuedToken({
        span: newRawSpan(startMark.clone(), endMark.clone()),
        kind: tok,
      }),
    );
    return null;
  }

  fetchFlowCollectionEnd(tok: tokenKind, expectedOpen: number, actualClose: number): scanError | null {
    if (this.flowLevel === 0 || this.flowMarkers.length === 0) {
      const err = this.scanErrorHere(scanErrKind.scanErrMisplacedFlowCollectionEnd);
      err.closing = actualClose;
      return err;
    }
    const open = this.flowMarkers.pop()!;
    if (open.bracket !== expectedOpen) {
      const err = newScanError(open.mark.clone(), scanErrKind.scanErrMismatchedFlowCollectionEnd);
      err.closing = actualClose;
      err.expected = open.bracket;
      err.openingLine = open.mark.line;
      err.openingCol = open.mark.col + 1;
      return err;
    }

    const flowLevel = this.flowLevel;
    {
      const err = this.removeSimpleKey();
      if (err !== null) {
        return err;
      }
    }
    if (tok === tokenKind.tokenFlowSequenceEnd) {
      this.endImplicitMapping(this.mark.clone(), flowLevel);
      if (this.implicitFlowMappingStates.length > 0) {
        this.implicitFlowMappingStates.pop();
      }
    }
    if (this.flowMappingStarted.length > 0) {
      this.flowMappingStarted.pop();
    }

    this.decreaseFlowLevel();
    this.disallowSimpleKey();

    const startMark = this.mark.clone();
    this.skipNonBlank();
    const endMark = this.mark.clone();
    const tokenIndex = this.tokens.length;
    {
      const [, err] = this.skipWsToEol(skipTabs.skipTabsYes);
      if (err !== null) {
        return err;
      }
    }
    if (this.flowLevel > 0) {
      this.adjacentValueAllowedAt = this.mark.charIndex;
    }

    this.insertToken(
      tokenIndex,
      new queuedToken({
        span: newRawSpan(startMark.clone(), endMark.clone()),
        kind: tok,
      }),
    );
    return null;
  }

  fetchFlowEntry(): scanError | null {
    {
      const err = this.removeSimpleKey();
      if (err !== null) {
        return err;
      }
    }
    this.allowSimpleKey();

    this.endImplicitMapping(this.mark.clone(), this.flowLevel);
    if (this.currentFlowCollectionIsSequence()) {
      this.setCurrentFlowMappingStarted(false);
    }

    const startMark = this.mark.clone();
    this.skipNonBlank();
    const endMark = this.mark.clone();
    const tokenIndex = this.tokens.length;
    {
      const [, err] = this.skipWsToEol(skipTabs.skipTabsYes);
      if (err !== null) {
        return err;
      }
    }

    this.insertToken(
      tokenIndex,
      new queuedToken({
        span: newRawSpan(startMark.clone(), endMark.clone()),
        kind: tokenKind.tokenFlowEntry,
      }),
    );
    return null;
  }

  increaseFlowLevel(): scanError | null {
    if (this.flowLevel >= this.flowNestingLimit) {
      return this.scanErrorHere(scanErrKind.scanErrRecursionLimitExceeded);
    }
    this.simpleKeys.push(newSimpleKey());
    this.flowLevel++;
    return null;
  }

  decreaseFlowLevel(): void {
    if (this.flowLevel > 0) {
      this.flowLevel--;
      this.simpleKeys.pop();
    }
  }

  fetchBlockEntry(): scanError | null {
    if (this.flowLevel > 0) {
      return this.scanErrorHere(scanErrKind.scanErrBlockEntryInFlowCollection);
    }
    if (!this.simpleKeyAllowed) {
      return this.scanErrorHere(scanErrKind.scanErrBlockSequenceEntryNotAllowed);
    }

    const mark = this.mark.clone();
    this.skipNonBlank();

    {
      const err = this.rollIndent(mark.col, null, tokenKind.tokenBlockSequenceStart, mark);
      if (err !== null) {
        return err;
      }
    }
    const tokenIndex = this.tokens.length;
    const [ws, err] = this.skipWsToEol(skipTabs.skipTabsYes);
    if (err !== null) {
      return err;
    }
    const foundTabs = ws.foundTabs();
    this.input.lookahead(2);
    if (foundTabs && this.input.nextCharIs(0x2d /* - */) && isBlankOrBreakz(this.input.peekNth(1))) {
      return this.scanErrorHere(scanErrKind.scanErrInvalidBlockEntryWhitespace);
    }

    {
      const [, err2] = this.skipWsToEol(skipTabs.skipTabsNo);
      if (err2 !== null) {
        return err2;
      }
    }
    this.input.lookahead(1);
    if (this.input.nextIsBreak() || this.input.nextIsFlow()) {
      this.rollOneColIndent();
    }

    {
      const err3 = this.removeSimpleKey();
      if (err3 !== null) {
        return err3;
      }
    }
    this.allowSimpleKey();

    this.insertToken(
      tokenIndex,
      new queuedToken({
        span: emptyRawSpan(this.mark.clone()),
        kind: tokenKind.tokenBlockEntry,
      }),
    );
    return null;
  }

  fetchDocumentIndicator(t: tokenKind): scanError | null {
    if (this.flowMarkers.length > 0) {
      const open = this.flowMarkers.pop()!;
      const err = newScanError(open.mark.clone(), scanErrKind.scanErrUnclosedFlowCollection);
      err.closing = open.bracket;
      return err;
    }

    this.unrollIndent(-1);
    {
      const err = this.removeSimpleKey();
      if (err !== null) {
        return err;
      }
    }
    this.disallowSimpleKey();

    const mark = this.mark.clone();
    this.skipNNonBlank(3);

    this.documentPrefixAllowed = t === tokenKind.tokenDocumentEnd;
    this.tokens.push(
      new queuedToken({
        span: newRawSpan(mark.clone(), this.mark.clone()),
        kind: t,
      }),
    );
    return null;
  }

  fetchBlockScalar(literal: boolean): scanError | null {
    this.saveSimpleKey();
    this.allowSimpleKey();
    const tokenIndex = this.tokens.length;
    const [tok, err] = this.scanBlockScalar(literal);
    if (err !== null) {
      return err;
    }
    this.insertToken(tokenIndex, tok);
    return null;
  }

  scanBlockScalar(literal: boolean): [queuedToken, scanError | null] {
    let startMark = this.mark.clone();
    let chomp = chomping.chompingClip;
    let increment = 0;
    let indent = 0;
    let leadingBlank = false;
    let trailingBlank = false;
    let style = ScalarStyle.ScalarStyleFolded;
    if (literal) {
      style = ScalarStyle.ScalarStyleLiteral;
    }

    const out: number[] = [];
    const leadingBreak: number[] = [];
    const trailingBreaks: number[] = [];
    const chompingBreak: number[] = [];

    // skip '|' or '>'
    this.skipNonBlank();
    this.unrollNonBlockIndents();

    this.input.lookahead(1);
    if (this.input.lookCh() === 0x2b /* + */ || this.input.peek() === 0x2d /* - */) {
      if (this.input.peek() === 0x2b /* + */) {
        chomp = chomping.chompingKeep;
      } else {
        chomp = chomping.chompingStrip;
      }
      this.skipNonBlank();
      this.input.lookahead(1);
      if (this.input.nextIsDigit()) {
        if (this.input.peek() === 0x30 /* 0 */) {
          return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrZeroBlockScalarIndent)];
        }
        increment = this.input.peek() - 0x30 /* '0' */;
        this.skipNonBlank();
      }
    } else if (this.input.nextIsDigit()) {
      if (this.input.peek() === 0x30 /* 0 */) {
        return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrZeroBlockScalarIndent)];
      }
      increment = this.input.peek() - 0x30 /* '0' */;
      this.skipNonBlank();
      this.input.lookahead(1);
      if (this.input.peek() === 0x2b /* + */ || this.input.peek() === 0x2d /* - */) {
        if (this.input.peek() === 0x2b /* + */) {
          chomp = chomping.chompingKeep;
        } else {
          chomp = chomping.chompingStrip;
        }
        this.skipNonBlank();
      }
    }

    {
      const [, err] = this.skipWsToEol(skipTabs.skipTabsYes);
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }
    this.input.lookahead(1);
    {
      const err = this.ensureCurrentCharIsPrintable();
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }
    if (!this.input.nextIsBreakz()) {
      return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInvalidBlockScalarHeader)];
    }
    if (this.input.nextIsBreak()) {
      this.input.lookahead(2);
      this.readBreak(chompingBreak);
    }
    {
      const err = this.ensureCurrentCharIsPrintable();
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }
    if (this.input.lookCh() === 0x09 /* \t */) {
      return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrTabAtBlockScalarStart)];
    }

    if (increment > 0) {
      if (this.indent >= 0) {
        indent = this.indent + increment;
      } else {
        indent = increment;
      }
    }

    if (indent === 0) {
      // PORT: Go passes &indent; boxed and read back.
      const indentRef = new Ref(indent);
      this.skipBlockScalarFirstLineIndent(indentRef, trailingBreaks);
      indent = indentRef.value;
    } else {
      this.skipBlockScalarIndent(indent, trailingBreaks);
    }
    {
      const err = this.ensureCurrentCharIsPrintable();
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }

    if (this.input.nextIsZ()) {
      let contents: BStr = "";
      // PORT: Go expression-less switch -> if/else chain in the same order.
      if (chomp === chomping.chompingStrip) {
        contents = "";
      } else if (this.mark.line === startMark.line) {
        contents = "";
      } else if (chomp === chomping.chompingClip) {
        contents = "";
      } else if (chomp === chomping.chompingKeep && trailingBreaks.length === 0 && this.mark.col > 0) {
        contents = byteArrToBStr(chompingBreak);
      } else if (chomp === chomping.chompingKeep) {
        contents = byteArrToBStr(trailingBreaks);
      }
      return [
        new queuedToken({
          span: newRawSpan(startMark.clone(), this.mark.clone()),
          kind: tokenKind.tokenScalar,
          style: style,
          text1: contents,
        }),
        null,
      ];
    }

    if (this.mark.col < indent && this.mark.col > this.indent) {
      if (this.indent < 0 && this.mark.col === 0) {
        this.input.lookahead(4);
        if (
          this.input.nextIsDocumentStart() ||
          this.input.nextIsDocumentEnd() ||
          this.input.peek() === 0x23 /* # */
        ) {
          // Terminated rather than under-indented at root level.
        } else {
          return [new queuedToken(), this.scanErrorHere(scanErrKind.scanErrInvalidBlockScalarIndent)];
        }
      } else {
        return [new queuedToken(), this.scanErrorHere(scanErrKind.scanErrInvalidBlockScalarIndent)];
      }
    }

    startMark = this.mark.clone();
    while (this.mark.col === indent && !this.input.nextIsZ()) {
      {
        const err = this.ensureCurrentCharIsPrintable();
        if (err !== null) {
          return [new queuedToken(), err];
        }
      }
      if (indent === 0) {
        this.input.lookahead(4);
        if (this.input.nextIsDocumentIndicator()) {
          break;
        }
      }
      trailingBlank = this.input.nextIsBlank();
      if (!literal && leadingBreak.length > 0 && !leadingBlank && !trailingBlank) {
        appendBytes(out, trailingBreaks);
        if (trailingBreaks.length === 0) {
          out.push(0x20 /*   */);
        }
      } else {
        appendBytes(out, leadingBreak);
        appendBytes(out, trailingBreaks);
      }
      // PORT: Go `x = x[:0]` -> truncate in place (keeps array identity).
      leadingBreak.length = 0;
      trailingBreaks.length = 0;

      leadingBlank = this.input.nextIsBlank();
      this.scanBlockScalarContentLine(out);

      this.input.lookahead(2);
      if (this.input.nextIsZ()) {
        break;
      }
      {
        const err = this.ensureCurrentCharIsPrintable();
        if (err !== null) {
          return [new queuedToken(), err];
        }
      }
      this.readBreak(leadingBreak);
      this.skipBlockScalarIndent(indent, trailingBreaks);
    }

    {
      const err = this.ensureCurrentCharIsPrintable();
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }

    if (chomp !== chomping.chompingStrip) {
      let minIndent = indent;
      if (minIndent < 1) {
        minIndent = 1;
      }
      if (leadingBreak.length === 0 && this.input.nextIsZ() && this.mark.col >= minIndent) {
        out.push(0x0a /* \n */);
      }
      appendBytes(out, leadingBreak);
    }
    if (chomp === chomping.chompingKeep) {
      appendBytes(out, trailingBreaks);
    }

    const str = byteArrToBStr(out);
    const [ch, bad] = findNonPrintable(str);
    if (bad) {
      const err = newScanError(startMark.clone(), scanErrKind.scanErrUnexpectedCharacter);
      err.ch = ch;
      return [new queuedToken(), err];
    }

    let span: rawSpan = newRawSpan(startMark.clone(), this.mark.clone());
    if (trimSpace(str) !== "") {
      span = span.withIndent(indent, true);
    }
    return [
      new queuedToken({
        span: span,
        kind: tokenKind.tokenScalar,
        style: style,
        text1: str,
      }),
      null,
    ];
  }

  scanBlockScalarContentLine(out: number[]): void {
    const charsConsumed = this.input.fetchBlockScalarLine(out);
    this.mark.col += charsConsumed;
    this.mark.charIndex += charsConsumed;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
  }

  skipBlockScalarIndent(indent: number, breaks: number[]): void {
    for (;;) {
      // The whole input is in memory, so every indentation width takes the same
      // path. peek returns 0 at end of input, which ends the run of spaces.
      while (this.mark.col < indent && this.input.peek() === 0x20 /*   */) {
        this.skipBlank();
      }
      if (this.input.nextIsBreak()) {
        this.readBreak(breaks);
      } else {
        break;
      }
    }
  }

  skipBlockScalarFirstLineIndent(indent: Ref<number>, breaks: number[]): void {
    let maxIndent = 0;
    for (;;) {
      while (this.input.lookCh() === 0x20 /*   */) {
        this.skipBlank();
      }
      if (this.mark.col > maxIndent) {
        maxIndent = this.mark.col;
      }
      if (this.input.nextIsBreak()) {
        this.input.lookahead(2);
        this.readBreak(breaks);
      } else {
        break;
      }
    }
    const minIndent = this.indent + 1;
    if (maxIndent < minIndent) {
      maxIndent = minIndent;
    }
    indent.value = maxIndent;
  }

  fetchFlowScalar(single: boolean): scanError | null {
    this.saveSimpleKey();
    this.disallowSimpleKey();

    const tokenIndex = this.tokens.length;
    const [tok, err] = this.scanFlowScalar(single);
    if (err !== null) {
      return err;
    }
    const [status, err2] = this.skipToNextToken();
    if (err2 !== null) {
      return err2;
    }
    if (status.sawComment) {
      // PORT: Go math.MaxInt -> Number.MAX_SAFE_INTEGER. It is a sentinel
      // compared against charIndex, which never reaches either value.
      this.adjacentValueAllowedAt = Number.MAX_SAFE_INTEGER;
    } else {
      this.adjacentValueAllowedAt = this.mark.charIndex;
    }
    this.insertToken(tokenIndex, tok);
    return null;
  }

  scanFlowScalar(single: boolean): [queuedToken, scanError | null] {
    const startMark = this.mark.clone();
    const [off] = this.input.byteOffset();
    const buf = newBorrowedFlowScalarBuf(off + runeLen(this.input.peek()));
    const breakScratch: number[] = [];

    // eat left quote
    this.skipNonBlank();

    for (;;) {
      this.input.lookahead(4);
      if (this.mark.col === 0 && this.input.nextIsDocumentIndicator()) {
        return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrDocumentIndicatorInQuotedScalar)];
      }
      if (this.input.nextIsZ()) {
        return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrUnclosedQuotedScalar)];
      }
      {
        const err = this.ensureCurrentCharIsPrintable();
        if (err !== null) {
          return [new queuedToken(), err];
        }
      }

      // PORT: Go passes &leadingBlanks; boxed and read back.
      const leadingBlanksRef = new Ref(false);
      {
        const err = this.consumeFlowScalarNonWhitespaceChars(single, buf, leadingBlanksRef, startMark);
        if (err !== null) {
          return [new queuedToken(), err];
        }
      }
      let leadingBlanks = leadingBlanksRef.value;

      const look = this.input.lookCh();
      if ((look === 0x27 /* ' */ && single && !leadingBlanks) || (look === 0x22 /* " */ && !single && !leadingBlanks)) {
        break;
      }

      let trailingWSStart = -1;
      let hasLeadingBreak = false;
      let hasTrailingBreaks = false;
      let pendingWSStart = -1;

      while (this.input.nextIsBlank() || this.input.nextIsBreak()) {
        if (this.input.nextIsBlank()) {
          if (leadingBlanks) {
            let indent = this.indent;
            if (this.strictIndentation && this.flowLevel > 0) {
              indent = this.flowBlockIndent() + 1;
            }
            if (this.input.peek() === 0x09 /* \t */ && this.mark.col < indent) {
              return [new queuedToken(), this.scanErrorHere(scanErrKind.scanErrTabInIndentation)];
            }
            this.skipBlank();
          } else {
            if (buf.owned) {
              if (trailingWSStart < 0) {
                trailingWSStart = buf.buf.length;
              }
              appendRune(buf.buf, this.input.peek());
            } else if (pendingWSStart < 0) {
              const [bo, ok] = this.input.byteOffset();
              if (ok) {
                pendingWSStart = bo;
              }
            }
            this.skipBlank();
            if (!buf.owned && pendingWSStart >= 0) {
              const [wsEnd, ok] = this.input.byteOffset();
              if (ok) {
                buf.notePendingWS(pendingWSStart, wsEnd);
              }
            }
          }
        } else {
          this.input.lookahead(2);
          if (leadingBlanks) {
            if (!buf.owned) {
              const err = this.promoteFlowScalarBufToOwned(startMark, buf);
              if (err !== null) {
                return [new queuedToken(), err];
              }
            }
            this.readBreak(buf.buf);
            hasTrailingBreaks = true;
          } else {
            if (trailingWSStart >= 0 && buf.owned) {
              // PORT: Go `buf.buf = buf.buf[:trailingWSStart]` -> truncate.
              buf.buf.length = trailingWSStart;
            }
            trailingWSStart = -1;
            if (pendingWSStart >= 0) {
              pendingWSStart = -1;
              if (!buf.owned) {
                const err = this.promoteFlowScalarBufToOwned(startMark, buf);
                if (err !== null) {
                  return [new queuedToken(), err];
                }
              }
              buf.discardPendingWS();
            } else {
              buf.commitPendingWS();
            }
            breakScratch.length = 0;
            this.readBreak(breakScratch);
            hasLeadingBreak = true;
            leadingBlanks = true;
          }
        }
        this.input.lookahead(1);
      }

      if (leadingBlanks && this.strictIndentation && this.flowLevel > 0 && this.mark.col <= this.flowBlockIndent()) {
        return [new queuedToken(), this.scanErrorHere(scanErrKind.scanErrInvalidIndentation)];
      }
      if (leadingBlanks && hasLeadingBreak && this.flowLevel === 0) {
        const nextCh = this.input.peek();
        const isClosingQuote = (single && nextCh === 0x27 /* ' */) || (!single && nextCh === 0x22 /* " */);
        if ((!isClosingQuote || this.strictIndentation) && this.mark.col <= this.flowBlockIndent()) {
          return [new queuedToken(), this.scanErrorHere(scanErrKind.scanErrInvalidQuotedScalarIndent)];
        }
      }
      if (
        leadingBlanks &&
        !hasLeadingBreak &&
        this.strictIndentation &&
        this.flowLevel === 0 &&
        this.mark.col <= this.flowBlockIndent()
      ) {
        return [new queuedToken(), this.scanErrorHere(scanErrKind.scanErrInvalidIndentation)];
      }
      if (leadingBlanks && hasLeadingBreak && !hasTrailingBreaks) {
        if (!buf.owned) {
          const err = this.promoteFlowScalarBufToOwned(startMark, buf);
          if (err !== null) {
            return [new queuedToken(), err];
          }
        }
        buf.buf.push(0x20 /*   */);
      }
    }

    // eat right quote
    this.skipNonBlank();
    const endMark = this.mark.clone();

    {
      const [, err] = this.skipWsToEol(skipTabs.skipTabsYes);
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }
    {
      const err = this.ensureCurrentCharIsPrintable();
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }
    const c = this.input.peek();
    // PORT: Go expression-less switch with empty accepting cases -> if/else.
    if ((c === 0x2c /* , */ || c === 0x7d /* } */ || c === 0x5d /* ] */) && this.flowLevel > 0) {
      // ok
    } else if (isBreakz(c)) {
      // ok
    } else if (c === 0x3a /* : */ && this.flowLevel === 0 && startMark.line === this.mark.line) {
      // ok
    } else if (c === 0x3a /* : */ && this.flowLevel > 0) {
      // ok
    } else {
      let kind = scanErrKind.scanErrInvalidTrailingDoubleQuotedScalar;
      if (single) {
        kind = scanErrKind.scanErrInvalidTrailingSingleQuotedScalar;
      }
      return [new queuedToken(), this.scanErrorHere(kind)];
    }

    let style = ScalarStyle.ScalarStyleDoubleQuoted;
    if (single) {
      style = ScalarStyle.ScalarStyleSingleQuoted;
    }
    let contents: BStr;
    if (buf.owned) {
      contents = byteArrToBStr(buf.buf);
    } else {
      let end = buf.end;
      if (buf.hasPendingWS) {
        end = buf.pendingWSEnd;
      }
      const [slice, ok] = this.tryBorrowSlice(buf.start, end);
      if (!ok) {
        return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInputOffsetsWithoutSlice)];
      }
      contents = slice;
    }

    return [
      new queuedToken({
        span: newRawSpan(startMark.clone(), endMark.clone()),
        kind: tokenKind.tokenScalar,
        style: style,
        text1: contents,
      }),
      null,
    ];
  }

  consumeFlowScalarAsciiChunk(single: boolean, buf: flowScalarBuf): boolean {
    const chunk = this.input.takeQuotedScalarAsciiChunk(single);
    const consumed = chunk.length;
    if (consumed === 0) {
      return false;
    }
    if (buf.owned) {
      appendBStr(buf.buf, chunk);
    } else {
      buf.commitPendingWS();
    }
    this.mark.charIndex += consumed;
    this.mark.col += consumed;
    [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
    this.leadingWhitespace = false;
    if (!buf.owned && this.mark.hasByteOffset) {
      buf.end = this.mark.byteOffset;
    }
    return true;
  }

  consumeFlowScalarNonWhitespaceChars(
    single: boolean,
    buf: flowScalarBuf,
    leadingBlanks: Ref<boolean>,
    startMark: Marker,
  ): scanError | null {
    this.input.lookahead(2);
    for (;;) {
      const ch = this.input.peek();
      if (isBlankOrBreakz(ch) || !isPrintable(ch)) {
        break;
      }
      // PORT: Go expression-less switch -> if/else chain in the same order;
      // `continue` in the default case continues the for loop, as in Go.
      if (ch === 0x27 /* ' */ && this.input.peekNth(1) === 0x27 /* ' */ && single) {
        if (!buf.owned) {
          buf.commitPendingWS();
          const err = this.promoteFlowScalarBufToOwned(startMark, buf);
          if (err !== null) {
            return err;
          }
        }
        buf.buf.push(0x27 /* ' */);
        this.skipNNonBlank(2);
      } else if (ch === 0x27 /* ' */ && single) {
        return null;
      } else if (ch === 0x22 /* " */ && !single) {
        return null;
      } else if (ch === 0x5c /* \ */ && !single && isBreak(this.input.peekNth(1))) {
        this.input.lookahead(3);
        if (!buf.owned) {
          buf.commitPendingWS();
          const err = this.promoteFlowScalarBufToOwned(startMark, buf);
          if (err !== null) {
            return err;
          }
        }
        this.skipNonBlank();
        this.skipLinebreak();
        leadingBlanks.value = true;
        return null;
      } else if (ch === 0x5c /* \ */ && !single) {
        if (!buf.owned) {
          buf.commitPendingWS();
          const err = this.promoteFlowScalarBufToOwned(startMark, buf);
          if (err !== null) {
            return err;
          }
        }
        const [esc, err] = this.resolveFlowScalarEscapeSequence(startMark);
        if (err !== null) {
          return err;
        }
        appendRune(buf.buf, esc);
      } else {
        if (ch < 0x80 && this.consumeFlowScalarAsciiChunk(single, buf)) {
          this.input.lookahead(2);
          continue;
        }
        if (buf.owned) {
          appendRune(buf.buf, ch);
        } else {
          buf.commitPendingWS();
        }
        this.skipNonBlank();
        if (!buf.owned) {
          const [newEnd, ok] = this.input.byteOffset();
          if (ok) {
            buf.end = newEnd;
          }
        }
      }
      this.input.lookahead(2);
    }
    return null;
  }

  resolveFlowScalarEscapeSequence(startMark: Marker): [number, scanError | null] {
    let codeLen = 0;
    let ret = 0;
    switch (this.input.peekNth(1)) {
      case 0x30 /* 0 */:
        ret = 0x00;
        break;
      case 0x61 /* a */:
        ret = 0x07;
        break;
      case 0x62 /* b */:
        ret = 0x08;
        break;
      case 0x74 /* t */:
      case 0x09 /* \t */:
        ret = 0x09;
        break;
      case 0x6e /* n */:
        ret = 0x0a;
        break;
      case 0x76 /* v */:
        ret = 0x0b;
        break;
      case 0x66 /* f */:
        ret = 0x0c;
        break;
      case 0x72 /* r */:
        ret = 0x0d;
        break;
      case 0x65 /* e */:
        ret = 0x1b;
        break;
      case 0x20 /*   */:
        ret = 0x20;
        break;
      case 0x22 /* " */:
        ret = 0x22;
        break;
      case 0x2f /* / */:
        ret = 0x2f;
        break;
      case 0x5c /* \ */:
        ret = 0x5c;
        break;
      case 0x4e /* N */:
        ret = 0x85;
        break;
      case 0x5f /* _ */:
        ret = 0xa0;
        break;
      case 0x4c /* L */:
        ret = 0x2028;
        break;
      case 0x50 /* P */:
        ret = 0x2029;
        break;
      case 0x78 /* x */:
        codeLen = 2;
        break;
      case 0x75 /* u */:
        codeLen = 4;
        break;
      case 0x55 /* U */:
        codeLen = 8;
        break;
      default:
        return [0, newScanError(startMark.clone(), scanErrKind.scanErrUnknownQuotedScalarEscape)];
    }
    this.skipNNonBlank(2);

    if (codeLen > 0) {
      this.input.lookahead(codeLen);
      // PORT: Go uint32 `(val << 4) + asHex(c)`. JS `<<` is signed 32-bit and
      // would go negative for 8 hex digits >= 0x80000000; `val * 16` is exact
      // and never exceeds 0xFFFFFFFF, so it matches Go's uint32 result.
      let val = 0;
      for (let i = 0; i < codeLen; i++) {
        const c = this.input.peekNth(i);
        if (!isHex(c)) {
          return [0, newScanError(startMark.clone(), scanErrKind.scanErrInvalidQuotedScalarHexEscape)];
        }
        val = val * 16 + asHex(c);
      }
      this.skipNNonBlank(codeLen);

      if (codeLen === 4 && val >= 0xd800 && val <= 0xdbff) {
        this.input.lookahead(2);
        if (this.input.peek() === 0x5c /* \ */ && this.input.peekNth(1) === 0x75 /* u */) {
          this.skipNNonBlank(2);
          this.input.lookahead(4);
          let lowVal = 0;
          for (let i = 0; i < 4; i++) {
            const c = this.input.peekNth(i);
            if (!isHex(c)) {
              return [0, newScanError(startMark.clone(), scanErrKind.scanErrInvalidLowSurrogateHexEscape)];
            }
            lowVal = lowVal * 16 + asHex(c);
          }
          if (lowVal >= 0xdc00 && lowVal <= 0xdfff) {
            val = 0x10000 + (((val - 0xd800) << 10) | (lowVal - 0xdc00));
            this.skipNNonBlank(4);
          } else {
            return [0, newScanError(startMark.clone(), scanErrKind.scanErrInvalidLowSurrogate)];
          }
        } else {
          return [0, newScanError(startMark.clone(), scanErrKind.scanErrMissingLowSurrogate)];
        }
      } else if (codeLen === 4 && val >= 0xdc00 && val <= 0xdfff) {
        return [0, newScanError(startMark.clone(), scanErrKind.scanErrUnpairedLowSurrogate)];
      }

      if (val > 0x10ffff || !validRune(val)) {
        return [0, newScanError(startMark.clone(), scanErrKind.scanErrInvalidUnicodeEscape)];
      }
      ret = val;
    }
    return [ret, null];
  }

  fetchPlainScalar(): scanError | null {
    this.saveSimpleKey();
    this.disallowSimpleKey();
    const tokenIndex = this.tokens.length;
    const [tok, err] = this.scanPlainScalar();
    if (err !== null) {
      return err;
    }
    this.insertToken(tokenIndex, tok);
    return null;
  }

  scanPlainScalar(): [queuedToken, scanError | null] {
    this.unrollNonBlockIndents();
    const indent = this.indent + 1;
    const startMark = this.mark.clone();

    const borrowStart = startMark.byteOffset;
    let canBorrow = startMark.hasByteOffset;
    if (canBorrow) {
      [, canBorrow] = this.tryBorrowSlice(borrowStart, borrowStart);
    }
    const out: number[] = [];
    let isOwned = !canBorrow;
    let hasContent = false;
    this.bufWhitespaces.length = 0;
    this.bufLeadingBreak.length = 0;
    this.bufTrailingBreaks.length = 0;
    let endMark = this.mark.clone();

    for (;;) {
      this.input.lookahead(4);
      if ((this.mark.col === 0 && this.input.nextIsDocumentIndicator()) || this.input.peek() === 0x23 /* # */) {
        if (
          this.input.peek() === 0x23 /* # */ &&
          hasContent &&
          this.bufWhitespaces.length > 0 &&
          this.flowLevel === 0
        ) {
          const cp = this.mark.clone();
          this.interruptedPlainByComment = cp;
        }
        break;
      }
      if (!hasContent && this.flowLevel > 0 && this.input.peek() === 0x2d /* - */ && isFlow(this.input.peekNth(1))) {
        return [new queuedToken(), this.scanErrorHere(scanErrKind.scanErrPlainScalarStartsWithDashFlowIndicator)];
      }
      if (!this.input.nextIsBlankOrBreakz() && this.input.nextCanBePlainScalar(this.flowLevel > 0)) {
        if (this.leadingWhitespace) {
          if (hasContent && !isOwned) {
            if (!endMark.hasByteOffset) {
              return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInputOffsetsWithoutSlice)];
            }
            const [prefix, ok] = this.tryBorrowSlice(borrowStart, endMark.byteOffset);
            if (!ok) {
              return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInputOffsetsWithoutSlice)];
            }
            // PORT: Go `out = append(out[:0], prefix...)`.
            out.length = 0;
            appendBStr(out, prefix);
            isOwned = true;
          }
          if (this.bufLeadingBreak.length === 0) {
            if (isOwned) {
              appendBytes(out, this.bufLeadingBreak);
              appendBytes(out, this.bufTrailingBreaks);
            }
            this.bufTrailingBreaks.length = 0;
            this.bufLeadingBreak.length = 0;
          } else {
            if (this.bufTrailingBreaks.length === 0) {
              if (isOwned) {
                out.push(0x20 /*   */);
              }
            } else {
              if (isOwned) {
                appendBytes(out, this.bufTrailingBreaks);
              }
              this.bufTrailingBreaks.length = 0;
            }
            this.bufLeadingBreak.length = 0;
          }
          this.leadingWhitespace = false;
        } else if (this.bufWhitespaces.length > 0) {
          if (isOwned) {
            appendBytes(out, this.bufWhitespaces);
          }
          this.bufWhitespaces.length = 0;
        }

        hasContent = true;
        if (isOwned) {
          appendRune(out, this.input.peek());
        }
        this.skipNonBlank();

        let end = false;
        while (!end) {
          const maxLen = this.input.bufmaxlen();
          this.input.lookahead(maxLen);
          let chunkLen = maxLen - 1;
          if (chunkLen < 1) {
            chunkLen = 1;
          }
          let charsConsumed: number;
          if (isOwned) {
            [end, charsConsumed] = this.input.fetchPlainScalarChunk(out, chunkLen, this.flowLevel > 0);
          } else {
            [end, charsConsumed] = this.input.skipPlainScalarChunk(chunkLen, this.flowLevel > 0);
          }
          this.mark.charIndex += charsConsumed;
          this.mark.col += charsConsumed;
          [this.mark.byteOffset, this.mark.hasByteOffset] = this.input.byteOffset();
        }
        endMark = this.mark.clone();
      }

      if (!(this.input.nextIsBlank() || this.input.nextIsBreak())) {
        break;
      }

      this.input.lookahead(2);
      while (this.input.nextIsBlankOrBreak()) {
        if (this.input.nextIsBlank()) {
          if (!this.leadingWhitespace) {
            appendRune(this.bufWhitespaces, this.input.peek());
            this.skipBlank();
          } else if (this.mark.col < indent && this.input.peek() === 0x09 /* \t */) {
            const [, err] = this.skipWsToEol(skipTabs.skipTabsYes);
            if (err !== null) {
              return [new queuedToken(), err];
            }
            if (!this.input.nextIsBreakz()) {
              return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrTabInPlainScalar)];
            }
          } else {
            this.skipBlank();
          }
        } else {
          if (this.leadingWhitespace) {
            this.skipBreak();
            this.bufTrailingBreaks.push(0x0a /* \n */);
          } else {
            this.bufWhitespaces.length = 0;
            this.skipBreak();
            this.bufLeadingBreak.push(0x0a /* \n */);
            this.leadingWhitespace = true;
          }
        }
        this.input.lookahead(2);
      }

      if ((this.flowLevel === 0 || this.strictIndentation) && this.mark.col < indent) {
        break;
      }
    }

    if (this.leadingWhitespace) {
      this.allowSimpleKey();
    }

    let scalarText: BStr;
    if (!isOwned) {
      if (!endMark.hasByteOffset) {
        return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInputOffsetsWithoutSlice)];
      }
      const [slice, ok] = this.tryBorrowSlice(borrowStart, endMark.byteOffset);
      if (!ok) {
        return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrInputOffsetsWithoutSlice)];
      }
      scalarText = slice;
    } else {
      scalarText = byteArrToBStr(out);
    }
    const [ch, bad] = findNonPrintable(scalarText);
    if (bad) {
      const err = newScanError(startMark.clone(), scanErrKind.scanErrUnexpectedCharacter);
      err.ch = ch;
      return [new queuedToken(), err];
    }
    {
      const err = this.ensureCurrentCharIsPrintable();
      if (err !== null) {
        return [new queuedToken(), err];
      }
    }
    if (hasContent) {
      return [
        new queuedToken({
          span: newRawSpan(startMark.clone(), endMark.clone()),
          kind: tokenKind.tokenScalar,
          style: ScalarStyle.ScalarStylePlain,
          text1: scalarText,
        }),
        null,
      ];
    }
    return [new queuedToken(), newScanError(startMark.clone(), scanErrKind.scanErrUnexpectedEndOfPlainScalar)];
  }

  fetchKey(): scanError | null {
    const startMark = this.mark.clone();
    if (this.flowLevel === 0) {
      if (!this.simpleKeyAllowed) {
        return this.scanErrorHere(scanErrKind.scanErrMappingKeyNotAllowed);
      }
      const err = this.rollIndent(startMark.col, null, tokenKind.tokenBlockMappingStart, startMark);
      if (err !== null) {
        return err;
      }
    } else {
      this.setCurrentFlowMappingStarted(true);
    }
    {
      const err = this.removeSimpleKey();
      if (err !== null) {
        return err;
      }
    }
    if (this.flowLevel === 0) {
      this.allowSimpleKey();
    } else {
      this.disallowSimpleKey();
    }
    this.skipNonBlank();
    const endMark = this.mark.clone();
    const tokenIndex = this.tokens.length;
    this.explicitKeyTabCheckPending = false;
    if (this.flowLevel === 0) {
      const [stoppedAfterComment, err] = this.skipYamlWhitespace();
      if (err !== null) {
        return err;
      }
      this.explicitKeyTabCheckPending =
        stoppedAfterComment ||
        (this.strictIndentation && (this.input.peek() === 0x26 /* & */ || this.input.peek() === 0x21 /* ! */));
    }
    this.insertToken(
      tokenIndex,
      new queuedToken({
        span: newRawSpan(startMark.clone(), endMark.clone()),
        kind: tokenKind.tokenKey,
      }),
    );
    return null;
  }

  fetchFlowValue(): scanError | null {
    const nc = this.input.peekNth(1);
    if (this.mark.charIndex !== this.adjacentValueAllowedAt && (nc === 0x5b /* [ */ || nc === 0x7b /* { */)) {
      return this.scanErrorHere(scanErrKind.scanErrFlowMappingValueAdjacentCollection);
    }
    return this.fetchValue();
  }

  fetchValue(): scanError | null {
    // PORT: Go `sk := s.simpleKeys[len-1]` is a value copy.
    const sk = this.simpleKeys[this.simpleKeys.length - 1]!.clone();
    const startMark = this.mark.clone();
    const isImplicitFlowMapping =
      this.currentFlowCollectionIsSequence() &&
      !this.currentFlowMappingStarted() &&
      this.implicitFlowMappingStates.length > 0;
    if (isImplicitFlowMapping) {
      this.implicitFlowMappingStates[this.implicitFlowMappingStates.length - 1] = new implicitMappingState({
        inside: true,
        flowLevel: this.flowLevel,
      });
    }

    // Skip over ':'
    this.skipNonBlank();
    const trailingTokens: queuedToken[] = [];
    let foundTabs = false;
    const look = this.input.lookCh();
    if (look === 0x20 /*   */ || look === 0x09 /* \t */) {
      const trailingTokenIndex = this.tokens.length;
      const [status, err] = this.skipWsToEol(skipTabs.skipTabsYes);
      if (err !== null) {
        return err;
      }
      foundTabs = status.foundTabs();
      if (trailingTokenIndex < this.tokens.length) {
        // PORT: Go copies s.tokens[i:] into trailingTokens and truncates
        // s.tokens; splice does both.
        const moved = this.tokens.splice(trailingTokenIndex);
        for (const t of moved) {
          trailingTokens.push(t);
        }
      }
    }

    if (sk.possible) {
      const blockIndent = this.flowBlockIndent();
      if (this.flowLevel > 0 && sk.mark.line < startMark.line && sk.mark.col <= blockIndent) {
        return newScanError(startMark.clone(), scanErrKind.scanErrInvalidColonPlacement);
      }
      const [tokenIndex, err] = this.simpleKeyTokenIndex(sk, startMark);
      if (err !== null) {
        return err;
      }
      {
        const err2 = this.validateFlowKeyIndentation(sk, tokenIndex, startMark);
        if (err2 !== null) {
          return err2;
        }
      }
      this.insertToken(
        tokenIndex,
        new queuedToken({
          span: emptyRawSpan(sk.mark.clone()),
          kind: tokenKind.tokenKey,
        }),
      );
      if (isImplicitFlowMapping) {
        if (sk.mark.line < startMark.line) {
          return newScanError(startMark.clone(), scanErrKind.scanErrInvalidColonPlacement);
        }
        this.insertToken(
          tokenIndex,
          new queuedToken({
            span: emptyRawSpan(sk.mark.clone()),
            kind: tokenKind.tokenFlowMappingStart,
          }),
        );
      }
      const tokNum = sk.tokenNumber;
      {
        const err3 = this.rollIndent(sk.mark.col, tokNum, tokenKind.tokenBlockMappingStart, sk.mark);
        if (err3 !== null) {
          return err3;
        }
      }
      this.rollOneColIndent();
      this.clearSimpleKey();
      this.disallowSimpleKey();
    } else {
      if (isImplicitFlowMapping) {
        this.tokens.push(
          new queuedToken({
            span: emptyRawSpan(startMark.clone()),
            kind: tokenKind.tokenFlowMappingStart,
          }),
        );
      }
      if (this.flowLevel === 0) {
        if (!this.simpleKeyAllowed) {
          return newScanError(startMark.clone(), scanErrKind.scanErrMappingValueNotAllowed);
        }
        const err = this.rollIndent(startMark.col, null, tokenKind.tokenBlockMappingStart, startMark);
        if (err !== null) {
          return err;
        }
      }
      this.rollOneColIndent();
      if (this.flowLevel === 0 && !foundTabs) {
        this.allowSimpleKey();
      } else {
        this.disallowSimpleKey();
      }
    }

    this.tokens.push(
      new queuedToken({
        span: emptyRawSpan(startMark.clone()),
        kind: tokenKind.tokenValue,
      }),
    );
    if (trailingTokens.length > 0) {
      for (const t of trailingTokens) {
        this.tokens.push(t);
      }
    }
    return null;
  }

  validateFlowKeyIndentation(key: simpleKey, tokenIndex: number, colon: Marker): scanError | null {
    if (this.flowLevel === 0 || key.mark.line === colon.line) {
      return null;
    }
    const blockIndent = this.flowBlockIndent();
    let underIndented = key.mark.col <= blockIndent || colon.col <= blockIndent;
    for (let i = tokenIndex; i < this.tokens.length; i++) {
      const tok = this.tokens[i]!;
      if (tok.span.start.col <= blockIndent) {
        underIndented = true;
      }
      if (tok.kind !== tokenKind.tokenAnchor && tok.kind !== tokenKind.tokenTag) {
        break;
      }
    }
    if (underIndented) {
      return newScanError(colon.clone(), scanErrKind.scanErrInvalidColonPlacement);
    }
    return null;
  }

  flowBlockIndent(): number {
    if (this.indents.length > 0) {
      const last = this.indents[this.indents.length - 1]!;
      if (!last.needsBlockEnd) {
        return last.indent;
      }
    }
    return this.indent;
  }

  // PORT: Go `number *int` (nil or pointer to a local) -> number | null; the
  // pointee is only read.
  rollIndent(col: number, number: number | null, tok: tokenKind, mark: Marker): scanError | null {
    if (this.flowLevel > 0) {
      return null;
    }
    if (this.indent <= col && this.indents.length > 0) {
      const last = this.indents[this.indents.length - 1]!;
      if (!last.needsBlockEnd) {
        this.indent = last.indent;
        this.indents.pop();
      }
    }
    if (this.indent < col) {
      if (this.blockLevel >= this.blockNestingLimit) {
        return newScanError(mark.clone(), scanErrKind.scanErrRecursionLimitExceeded);
      }
      this.indents.push(
        new indentEntry({
          indent: this.indent,
          needsBlockEnd: true,
        }),
      );
      this.blockLevel++;
      this.indent = col;
      const qt = new queuedToken({
        span: emptyRawSpan(mark.clone()),
        kind: tok,
      });
      if (number !== null) {
        this.insertToken(number - this.tokensParsed, qt);
      } else {
        this.tokens.push(qt);
      }
    }
    return null;
  }

  unrollIndent(col: number): void {
    if (this.flowLevel > 0) {
      return;
    }
    while (this.indent > col) {
      // PORT: Go indexes s.indents[len-1] (panics if empty); pop()! would
      // yield undefined and throw on the field access below instead.
      const last = this.indents.pop()!;
      this.indent = last.indent;
      if (last.needsBlockEnd) {
        this.blockLevel--;
        this.tokens.push(
          new queuedToken({
            span: emptyRawSpan(this.mark.clone()),
            kind: tokenKind.tokenBlockEnd,
          }),
        );
      }
    }
  }

  rollOneColIndent(): void {
    if (this.flowLevel === 0 && this.indents.length > 0 && this.indents[this.indents.length - 1]!.needsBlockEnd) {
      this.indents.push(
        new indentEntry({
          indent: this.indent,
          needsBlockEnd: false,
        }),
      );
      this.indent++;
    }
  }

  unrollNonBlockIndents(): void {
    while (this.indents.length > 0) {
      const last = this.indents[this.indents.length - 1]!;
      if (last.needsBlockEnd) {
        break;
      }
      this.indent = last.indent;
      this.indents.pop();
    }
  }

  saveSimpleKey(): void {
    if (this.simpleKeyAllowed) {
      const required =
        this.flowLevel === 0 &&
        this.indent === this.mark.col &&
        this.indents.length > 0 &&
        this.indents[this.indents.length - 1]!.needsBlockEnd;
      if (this.simpleKeys.length > 0) {
        this.simpleKeys[this.simpleKeys.length - 1] = new simpleKey({
          mark: this.mark.clone(),
          possible: true,
          required: required,
          tokenNumber: this.tokensParsed + this.tokens.length,
        });
        if (this.firstSimpleKey < 0) {
          this.firstSimpleKey = this.flowLevel;
        }
      }
    }
  }

  removeSimpleKey(): scanError | null {
    const last = this.simpleKeys[this.simpleKeys.length - 1]!;
    if (last.possible && last.required) {
      return this.simpleKeyExpected(last.mark);
    }
    this.clearSimpleKey();
    return null;
  }

  clearSimpleKey(): void {
    this.simpleKeys[this.simpleKeys.length - 1]!.possible = false;
    if (this.firstSimpleKey === this.flowLevel) {
      this.firstSimpleKey = -1;
    }
  }

  isWithinBlock(): boolean {
    return this.indents.length > 0;
  }

  endImplicitMapping(mark: Marker, flowLevel: number): void {
    if (this.implicitFlowMappingStates.length > 0) {
      const idx = this.implicitFlowMappingStates.length - 1;
      const last = this.implicitFlowMappingStates[idx]!;
      if (last.inside && last.flowLevel === flowLevel) {
        // PORT: Go `*last = implicitMappingState{}` -> store a zero value.
        this.implicitFlowMappingStates[idx] = new implicitMappingState();
        this.setCurrentFlowMappingStarted(false);
        this.tokens.push(
          new queuedToken({
            span: emptyRawSpan(mark.clone()),
            kind: tokenKind.tokenFlowMappingEnd,
          }),
        );
      }
    }
  }

  currentFlowCollectionIsSequence(): boolean {
    return this.flowMarkers.length > 0 && this.flowMarkers[this.flowMarkers.length - 1]!.bracket === 0x5b /* [ */;
  }

  currentFlowMappingStarted(): boolean {
    return this.flowMappingStarted.length > 0 && this.flowMappingStarted[this.flowMappingStarted.length - 1]!;
  }

  setCurrentFlowMappingStarted(started: boolean): void {
    if (this.flowMappingStarted.length > 0) {
      this.flowMappingStarted[this.flowMappingStarted.length - 1] = started;
    }
  }
}

export function newScanner(src: BStr, nativeDepth: number): scanner {
  const s = new scanner();
  s.input = newStrInput(src);
  s.flowNestingLimit = nativeDepth;
  s.blockNestingLimit = nativeDepth;
  s.strictIndentation = true;
  s.mark = newMarker(0, true, 0, 1, 0);
  s.tokens = [];
  s.documentPrefixAllowed = true;
  s.adjacentValueAllowedAt = 0;
  s.simpleKeyAllowed = true;
  s.simpleKeys = [];
  s.firstSimpleKey = -1;
  s.indent = -1;
  s.indents = [];
  s.leadingWhitespace = true;
  s.flowMappingStarted = [];
  s.implicitFlowMappingStates = [];
  s.flowMarkers = [];
  return s;
}

// PORT: Go `var _ = strconv.Itoa` (unused-import guard) has no TS equivalent.
