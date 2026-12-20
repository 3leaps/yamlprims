// Port of yaml/internal/engine/token.go. See NOTICE for attribution.

import { type BStr, fmtC } from "./char_traits.js";
import { Marker, newMarker, rawSpan } from "./marker.js";
import { maxDirectiveBytes, maxReservedDirectiveParams } from "./scanner.js";

// ScalarStyle identifies the source notation used for a scalar.
export enum ScalarStyle {
  ScalarStylePlain = 0,
  ScalarStyleSingleQuoted = 1,
  ScalarStyleDoubleQuoted = 2,
  ScalarStyleLiteral = 3,
  ScalarStyleFolded = 4,
}

// PORT: Go methods on integer enum types -> free functions `<Type>_<Method>`.
export function ScalarStyle_IsPlain(s: ScalarStyle): boolean {
  return s === ScalarStyle.ScalarStylePlain;
}

export function ScalarStyle_IsLiteral(s: ScalarStyle): boolean {
  return s === ScalarStyle.ScalarStyleLiteral;
}

export function ScalarStyle_IsFolded(s: ScalarStyle): boolean {
  return s === ScalarStyle.ScalarStyleFolded;
}

// StructureStyle identifies the notation style of a sequence or mapping.
export enum StructureStyle {
  StructureStyleBlock = 0,
  StructureStyleFlow = 1,
}

// Version is the YAML version declared by a %YAML directive.
export class Version {
  Major = 0;
  Minor = 0;

  constructor(init?: { Major?: number; Minor?: number }) {
    if (init !== undefined) {
      if (init.Major !== undefined) this.Major = init.Major;
      if (init.Minor !== undefined) this.Minor = init.Minor;
    }
  }

  clone(): Version {
    return new Version({ Major: this.Major, Minor: this.Minor });
  }
}

// Tag represents a YAML node tag after directive resolution.
export class Tag {
  Handle: BStr = "";
  Suffix: BStr = "";
  OriginalHandle: BStr = "";

  constructor(init?: { Handle?: BStr; Suffix?: BStr; OriginalHandle?: BStr }) {
    if (init !== undefined) {
      if (init.Handle !== undefined) this.Handle = init.Handle;
      if (init.Suffix !== undefined) this.Suffix = init.Suffix;
      if (init.OriginalHandle !== undefined) this.OriginalHandle = init.OriginalHandle;
    }
  }

  clone(): Tag {
    return new Tag({ Handle: this.Handle, Suffix: this.Suffix, OriginalHandle: this.OriginalHandle });
  }

  // CoreSuffix returns the resolved YAML 1.2.2 Core Schema suffix ("bool",
  // "float", "int", "map", "null", "seq", or "str") if t resolves to a Core
  // Schema tag URI, regardless of how the handle and suffix were split.
  // PORT: Go's `if t == nil { return "", false }` nil-receiver guard cannot
  // run on a JS method; callers holding a possibly-null Tag must check first
  // (ClassifyTag does).
  CoreSuffix(): [BStr, boolean] {
    const t = this;
    if (yamlCoreSchemaPrefix.startsWith(t.Handle)) {
      const remPrefix = yamlCoreSchemaPrefix.slice(t.Handle.length);
      if (!t.Suffix.startsWith(remPrefix)) {
        return ["", false];
      }
      const tail = t.Suffix.slice(remPrefix.length);
      for (const cand of yamlCoreSchemaSuffixes) {
        if (cand === tail) {
          return [cand, true];
        }
      }
      return ["", false];
    }
    if (t.Handle.startsWith(yamlCoreSchemaPrefix)) {
      const handleTail = t.Handle.slice(yamlCoreSchemaPrefix.length);
      for (const cand of yamlCoreSchemaSuffixes) {
        if (cand.startsWith(handleTail) && cand.slice(handleTail.length) === t.Suffix) {
          return [cand, true];
        }
      }
    }
    return ["", false];
  }

  String(): BStr {
    if (this.Handle === "!") {
      return "!" + this.Suffix;
    }
    return this.Handle + this.Suffix;
  }
}

export const yamlCoreSchemaPrefix: BStr = "tag:yaml.org,2002:";

export const yamlCoreSchemaSuffixes: readonly BStr[] = ["bool", "float", "int", "map", "null", "seq", "str"];

// TagClassKind categorizes a node's tag for Core Schema resolution.
export enum TagClassKind {
  TagClassNone = 0,
  TagClassNonSpecific = 1,
  TagClassCore = 2,
  TagClassMerge = 3,
  TagClassOther = 4,
}

// TagClass holds the classified tag of an event node.
export class TagClass {
  Kind: TagClassKind = TagClassKind.TagClassNone;
  CoreSuffix: BStr = "";
  Handle: BStr = "";
  Suffix: BStr = "";

  constructor(init?: { Kind?: TagClassKind; CoreSuffix?: BStr; Handle?: BStr; Suffix?: BStr }) {
    if (init !== undefined) {
      if (init.Kind !== undefined) this.Kind = init.Kind;
      if (init.CoreSuffix !== undefined) this.CoreSuffix = init.CoreSuffix;
      if (init.Handle !== undefined) this.Handle = init.Handle;
      if (init.Suffix !== undefined) this.Suffix = init.Suffix;
    }
  }

  clone(): TagClass {
    return new TagClass({ Kind: this.Kind, CoreSuffix: this.CoreSuffix, Handle: this.Handle, Suffix: this.Suffix });
  }
}

// ClassifyTag classifies an optional Tag into None, NonSpecific ("!"),
// Core (one of the 7 YAML 1.2.2 Core Schema tags), Merge
// ("tag:yaml.org,2002:merge"), or Other(handle, suffix).
export function ClassifyTag(t: Tag | null): TagClass {
  if (t === null) {
    return new TagClass({ Kind: TagClassKind.TagClassNone });
  }
  if (t.Handle === "" && t.Suffix === "!") {
    return new TagClass({ Kind: TagClassKind.TagClassNonSpecific });
  }
  const [c, ok] = t.CoreSuffix();
  if (ok) {
    return new TagClass({ Kind: TagClassKind.TagClassCore, CoreSuffix: c });
  }
  if (t.Handle + t.Suffix === "tag:yaml.org,2002:merge") {
    return new TagClass({ Kind: TagClassKind.TagClassMerge });
  }
  return new TagClass({
    Kind: TagClassKind.TagClassOther,
    Handle: t.Handle,
    Suffix: t.Suffix,
  });
}

export enum tokenKind {
  tokenNoToken = 0,
  tokenStreamStart = 1,
  tokenStreamEnd = 2,
  tokenVersionDirective = 3,
  tokenTagDirective = 4,
  tokenReservedDirective = 5,
  tokenDocumentStart = 6,
  tokenDocumentEnd = 7,
  tokenBlockSequenceStart = 8,
  tokenBlockMappingStart = 9,
  tokenBlockEnd = 10,
  tokenFlowSequenceStart = 11,
  tokenFlowSequenceEnd = 12,
  tokenFlowMappingStart = 13,
  tokenFlowMappingEnd = 14,
  tokenBlockEntry = 15,
  tokenFlowEntry = 16,
  tokenKey = 17,
  tokenValue = 18,
  tokenAlias = 19,
  tokenAnchor = 20,
  tokenTag = 21,
  tokenScalar = 22,
}

export class queuedToken {
  span: rawSpan = new rawSpan();
  kind: tokenKind = tokenKind.tokenNoToken;
  major = 0;
  minor = 0;
  text1: BStr = "";
  text2: BStr = "";
  // PORT: Go nil slice -> null.
  params: BStr[] | null = null;
  style: ScalarStyle = ScalarStyle.ScalarStylePlain;
  // Revision 1.7 %TAG facts, checked when the parser processes the
  // directive (spec §7.1): a named handle outside [0-9A-Za-z-]+, and the
  // first prefix character when no space or tab separates it from the handle.
  badNamedHandle = false;
  prefixGap: Marker | null = null;

  constructor(init?: {
    span?: rawSpan;
    kind?: tokenKind;
    major?: number;
    minor?: number;
    text1?: BStr;
    text2?: BStr;
    params?: BStr[] | null;
    style?: ScalarStyle;
    badNamedHandle?: boolean;
    prefixGap?: Marker | null;
  }) {
    if (init !== undefined) {
      if (init.span !== undefined) this.span = init.span.clone();
      if (init.kind !== undefined) this.kind = init.kind;
      if (init.major !== undefined) this.major = init.major;
      if (init.minor !== undefined) this.minor = init.minor;
      if (init.text1 !== undefined) this.text1 = init.text1;
      if (init.text2 !== undefined) this.text2 = init.text2;
      if (init.params !== undefined) this.params = init.params;
      if (init.style !== undefined) this.style = init.style;
      if (init.badNamedHandle !== undefined) this.badNamedHandle = init.badNamedHandle;
      if (init.prefixGap !== undefined) this.prefixGap = init.prefixGap;
    }
  }

  // The params slice and prefixGap pointer are shared, as in a Go struct copy.
  clone(): queuedToken {
    return new queuedToken({
      span: this.span,
      kind: this.kind,
      major: this.major,
      minor: this.minor,
      text1: this.text1,
      text2: this.text2,
      params: this.params,
      style: this.style,
      badNamedHandle: this.badNamedHandle,
      prefixGap: this.prefixGap,
    });
  }
}

export class simpleKey {
  possible = false;
  required = false;
  tokenNumber = 0;
  mark: Marker = new Marker();

  constructor(init?: { possible?: boolean; required?: boolean; tokenNumber?: number; mark?: Marker }) {
    if (init !== undefined) {
      if (init.possible !== undefined) this.possible = init.possible;
      if (init.required !== undefined) this.required = init.required;
      if (init.tokenNumber !== undefined) this.tokenNumber = init.tokenNumber;
      if (init.mark !== undefined) this.mark = init.mark.clone();
    }
  }

  clone(): simpleKey {
    return new simpleKey({
      possible: this.possible,
      required: this.required,
      tokenNumber: this.tokenNumber,
      mark: this.mark,
    });
  }
}

export function newSimpleKey(): simpleKey {
  return new simpleKey({
    possible: false,
    required: false,
    tokenNumber: 0,
    mark: newMarker(0, false, 0, 0, 0),
  });
}

export class indentEntry {
  indent = 0;
  needsBlockEnd = false;

  constructor(init?: { indent?: number; needsBlockEnd?: boolean }) {
    if (init !== undefined) {
      if (init.indent !== undefined) this.indent = init.indent;
      if (init.needsBlockEnd !== undefined) this.needsBlockEnd = init.needsBlockEnd;
    }
  }

  clone(): indentEntry {
    return new indentEntry({ indent: this.indent, needsBlockEnd: this.needsBlockEnd });
  }
}

export class implicitMappingState {
  inside = false;
  flowLevel = 0;

  constructor(init?: { inside?: boolean; flowLevel?: number }) {
    if (init !== undefined) {
      if (init.inside !== undefined) this.inside = init.inside;
      if (init.flowLevel !== undefined) this.flowLevel = init.flowLevel;
    }
  }

  clone(): implicitMappingState {
    return new implicitMappingState({ inside: this.inside, flowLevel: this.flowLevel });
  }
}

export enum chomping {
  chompingStrip = 0,
  chompingClip = 1,
  chompingKeep = 2,
}

export enum skipTabs {
  skipTabsYes = 0,
  skipTabsNo = 1,
}

export class whitespaceResult {
  encounteredTab = false;
  hasYamlWs = false;

  constructor(init?: { encounteredTab?: boolean; hasYamlWs?: boolean }) {
    if (init !== undefined) {
      if (init.encounteredTab !== undefined) this.encounteredTab = init.encounteredTab;
      if (init.hasYamlWs !== undefined) this.hasYamlWs = init.hasYamlWs;
    }
  }

  clone(): whitespaceResult {
    return new whitespaceResult({ encounteredTab: this.encounteredTab, hasYamlWs: this.hasYamlWs });
  }

  foundTabs(): boolean {
    return this.encounteredTab;
  }

  hasValidYamlWs(): boolean {
    return this.hasYamlWs;
  }
}

export class scanToNextTokenStatus {
  sawComment = false;

  constructor(init?: { sawComment?: boolean }) {
    if (init !== undefined) {
      if (init.sawComment !== undefined) this.sawComment = init.sawComment;
    }
  }

  clone(): scanToNextTokenStatus {
    return new scanToNextTokenStatus({ sawComment: this.sawComment });
  }
}

export enum scanErrKind {
  scanErrUnexpectedEofFlowSequence = 1,
  scanErrUnexpectedEofFlowMapping = 2,
  scanErrUnexpectedEofImplicitFlowMapping = 3,
  scanErrUnexpectedEofBlockSequence = 4,
  scanErrUnexpectedEofBlockMapping = 5,
  scanErrUnexpectedEof = 6,
  scanErrExpectedStreamStart = 7,
  scanErrDuplicateVersionDirective = 8,
  scanErrUnsupportedYamlMajorVersion = 9,
  scanErrDuplicateTagDirective = 10,
  scanErrExpectedDocumentStart = 11,
  scanErrMissingDocumentEndBeforeDirective = 12,
  scanErrAnchorCountOverflow = 13,
  scanErrUnknownAnchor = 14,
  scanErrExpectedNodeContent = 15,
  scanErrExpectedBlockMappingKey = 16,
  scanErrExpectedFlowMappingSeparator = 17,
  scanErrExpectedFlowSequenceSeparator = 18,
  scanErrExpectedBlockSequenceEntry = 19,
  scanErrUndeclaredTagHandle = 20,
  scanErrExpectedTagBang = 21,
  scanErrExpectedTagDirectiveBang = 22,
  scanErrInvalidGlobalTagCharacter = 23,
  scanErrSimpleKeyExpected = 24,
  scanErrInvalidSimpleKey = 25,
  scanErrInvalidDocumentEnd = 26,
  scanErrInvalidIndentation = 27,
  scanErrBomInsideDocument = 28,
  scanErrUnexpectedCharacter = 29,
  scanErrTabNotAllowed = 30,
  scanErrTabInBlockIndentation = 31,
  scanErrCommentInterceptedScalar = 32,
  scanErrExpectedWhitespace = 33,
  scanErrCommentNotSeparated = 34,
  scanErrInvalidDirectiveTerminator = 35,
  scanErrMissingYamlVersionSeparator = 36,
  scanErrMissingDirectiveName = 37,
  scanErrInvalidDirectiveName = 38,
  scanErrDirectiveByteLimitExceeded = 39,
  scanErrTooManyReservedDirectiveParams = 40,
  scanErrYamlVersionTooLong = 41,
  scanErrMissingYamlVersion = 42,
  scanErrInvalidTagDirectiveTerminator = 43,
  scanErrInvalidTagTerminator = 44,
  scanErrMissingTagUri = 45,
  scanErrUnclosedVerbatimTag = 46,
  scanErrInvalidTagEscape = 47,
  scanErrInvalidTagUtf8LeadingByte = 48,
  scanErrInvalidTagUtf8TrailingByte = 49,
  scanErrInvalidTagUtf8 = 50,
  scanErrMissingAnchorOrAliasName = 51,
  scanErrRecursionLimitExceeded = 52,
  scanErrMisplacedFlowCollectionEnd = 53,
  scanErrMismatchedFlowCollectionEnd = 54,
  scanErrUnclosedFlowCollection = 55,
  scanErrBlockEntryInFlowCollection = 56,
  scanErrBlockSequenceEntryNotAllowed = 57,
  scanErrInvalidBlockEntryWhitespace = 58,
  scanErrZeroBlockScalarIndent = 59,
  scanErrInvalidBlockScalarHeader = 60,
  scanErrTabAtBlockScalarStart = 61,
  scanErrInvalidBlockScalarIndent = 62,
  scanErrDocumentIndicatorInQuotedScalar = 63,
  scanErrUnclosedQuotedScalar = 64,
  scanErrTabInIndentation = 65,
  scanErrInvalidQuotedScalarIndent = 66,
  scanErrInvalidTrailingSingleQuotedScalar = 67,
  scanErrInvalidTrailingDoubleQuotedScalar = 68,
  scanErrUnknownQuotedScalarEscape = 69,
  scanErrInvalidQuotedScalarHexEscape = 70,
  scanErrInvalidLowSurrogateHexEscape = 71,
  scanErrInvalidLowSurrogate = 72,
  scanErrMissingLowSurrogate = 73,
  scanErrUnpairedLowSurrogate = 74,
  scanErrInvalidUnicodeEscape = 75,
  scanErrInvalidFlowScalarIndent = 76,
  scanErrPlainScalarStartsWithDashFlowIndicator = 77,
  scanErrTabInPlainScalar = 78,
  scanErrUnexpectedEndOfPlainScalar = 79,
  scanErrMappingKeyNotAllowed = 80,
  scanErrFlowMappingValueAdjacentCollection = 81,
  scanErrInvalidMappingValueWhitespace = 82,
  scanErrInvalidColonPlacement = 83,
  scanErrMappingValueNotAllowed = 84,
  scanErrInputOffsetsWithoutSlice = 85,
}

export class scanError {
  mark: Marker = new Marker();
  kind: scanErrKind = 0 as scanErrKind;
  ch = 0;
  closing = 0;
  expected = 0;
  openingLine = 0;
  openingCol = 0;

  constructor(init?: {
    mark?: Marker;
    kind?: scanErrKind;
    ch?: number;
    closing?: number;
    expected?: number;
    openingLine?: number;
    openingCol?: number;
  }) {
    if (init !== undefined) {
      if (init.mark !== undefined) this.mark = init.mark.clone();
      if (init.kind !== undefined) this.kind = init.kind;
      if (init.ch !== undefined) this.ch = init.ch;
      if (init.closing !== undefined) this.closing = init.closing;
      if (init.expected !== undefined) this.expected = init.expected;
      if (init.openingLine !== undefined) this.openingLine = init.openingLine;
      if (init.openingCol !== undefined) this.openingCol = init.openingCol;
    }
  }

  clone(): scanError {
    return new scanError({
      mark: this.mark,
      kind: this.kind,
      ch: this.ch,
      closing: this.closing,
      expected: this.expected,
      openingLine: this.openingLine,
      openingCol: this.openingCol,
    });
  }

  info(): BStr {
    const e = this;
    switch (e.kind) {
      case scanErrKind.scanErrUnexpectedEofFlowSequence:
        return "unexpected EOF while parsing a flow sequence";
      case scanErrKind.scanErrUnexpectedEofFlowMapping:
        return "unexpected EOF while parsing a flow mapping";
      case scanErrKind.scanErrUnexpectedEofImplicitFlowMapping:
        return "unexpected EOF while parsing an implicit flow mapping";
      case scanErrKind.scanErrUnexpectedEofBlockSequence:
        return "unexpected EOF while parsing a block sequence";
      case scanErrKind.scanErrUnexpectedEofBlockMapping:
        return "unexpected EOF while parsing a block mapping";
      case scanErrKind.scanErrUnexpectedEof:
        return "unexpected eof";
      case scanErrKind.scanErrExpectedStreamStart:
        return "did not find expected <stream-start>";
      case scanErrKind.scanErrDuplicateVersionDirective:
        return "duplicate version directive";
      case scanErrKind.scanErrUnsupportedYamlMajorVersion:
        return "unsupported YAML major version";
      case scanErrKind.scanErrDuplicateTagDirective:
        return "the TAG directive must only be given at most once per handle in the same document";
      case scanErrKind.scanErrExpectedDocumentStart:
        return "did not find expected <document start>";
      case scanErrKind.scanErrMissingDocumentEndBeforeDirective:
        return "missing explicit document end marker before directive";
      case scanErrKind.scanErrAnchorCountOverflow:
        return "while parsing anchor, anchor count exceeded supported limit";
      case scanErrKind.scanErrUnknownAnchor:
        return "while parsing node, found unknown anchor";
      case scanErrKind.scanErrExpectedNodeContent:
        return "while parsing a node, did not find expected node content";
      case scanErrKind.scanErrExpectedBlockMappingKey:
        return "while parsing a block mapping, did not find expected key";
      case scanErrKind.scanErrExpectedFlowMappingSeparator:
        return "while parsing a flow mapping, did not find expected ',' or '}'";
      case scanErrKind.scanErrExpectedFlowSequenceSeparator:
        return "while parsing a flow sequence, expected ',' or ']'";
      case scanErrKind.scanErrExpectedBlockSequenceEntry:
        return "while parsing a block collection, did not find expected '-' indicator";
      case scanErrKind.scanErrUndeclaredTagHandle:
        return "the handle wasn't declared";
      case scanErrKind.scanErrExpectedTagBang:
        return "while scanning a tag, did not find expected '!'";
      case scanErrKind.scanErrExpectedTagDirectiveBang:
        return "while parsing a tag directive, did not find expected '!'";
      case scanErrKind.scanErrInvalidGlobalTagCharacter:
        return "invalid global tag character";
      case scanErrKind.scanErrSimpleKeyExpected:
        return "simple key expected ':'";
      case scanErrKind.scanErrInvalidSimpleKey:
        return "simple key is no longer valid";
      case scanErrKind.scanErrInvalidDocumentEnd:
        return "invalid content after document end marker";
      case scanErrKind.scanErrInvalidIndentation:
        return "invalid indentation";
      case scanErrKind.scanErrBomInsideDocument:
        return "a BOM must not appear inside a document";
      case scanErrKind.scanErrUnexpectedCharacter:
        return `unexpected character: \`${escapeDefault(e.ch)}'`;
      case scanErrKind.scanErrTabNotAllowed:
        return "tabs disallowed in this context";
      case scanErrKind.scanErrTabInBlockIndentation:
        return "tabs disallowed within this context (block indentation)";
      case scanErrKind.scanErrCommentInterceptedScalar:
        return "comment intercepting the multiline text";
      case scanErrKind.scanErrExpectedWhitespace:
        return "expected whitespace";
      case scanErrKind.scanErrCommentNotSeparated:
        return "comments must be separated from other tokens by whitespace";
      case scanErrKind.scanErrInvalidDirectiveTerminator:
        return "while scanning a directive, did not find expected comment or line break";
      case scanErrKind.scanErrMissingYamlVersionSeparator:
        return "while scanning a YAML directive, did not find expected digit or '.' character";
      case scanErrKind.scanErrMissingDirectiveName:
        return "while scanning a directive, could not find expected directive name";
      case scanErrKind.scanErrInvalidDirectiveName:
        return "while scanning a directive, found unexpected non-alphabetical character";
      case scanErrKind.scanErrDirectiveByteLimitExceeded:
        return `directive exceeds the configured limit of ${maxDirectiveBytes} bytes`;
      case scanErrKind.scanErrTooManyReservedDirectiveParams:
        return `reserved directive exceeds the configured limit of ${maxReservedDirectiveParams} parameters`;
      case scanErrKind.scanErrYamlVersionTooLong:
        return "while scanning a YAML directive, found extremely long version number";
      case scanErrKind.scanErrMissingYamlVersion:
        return "while scanning a YAML directive, did not find expected version number";
      case scanErrKind.scanErrInvalidTagDirectiveTerminator:
        return "while scanning TAG, did not find expected whitespace or line break";
      case scanErrKind.scanErrInvalidTagTerminator:
        return "while scanning a tag, did not find expected whitespace or line break";
      case scanErrKind.scanErrMissingTagUri:
        return "while parsing a tag, did not find expected tag URI";
      case scanErrKind.scanErrUnclosedVerbatimTag:
        return "while scanning a verbatim tag, did not find the expected '>'";
      case scanErrKind.scanErrInvalidTagEscape:
        return "while parsing a tag, found an invalid escape sequence";
      case scanErrKind.scanErrInvalidTagUtf8LeadingByte:
        return "while parsing a tag, found an incorrect leading UTF-8 byte";
      case scanErrKind.scanErrInvalidTagUtf8TrailingByte:
        return "while parsing a tag, found an incorrect trailing UTF-8 byte";
      case scanErrKind.scanErrInvalidTagUtf8:
        return "while parsing a tag, found an invalid UTF-8 codepoint";
      case scanErrKind.scanErrMissingAnchorOrAliasName:
        return "while scanning an anchor or alias, did not find expected alphabetic or numeric character";
      case scanErrKind.scanErrRecursionLimitExceeded:
        return "recursion limit exceeded";
      case scanErrKind.scanErrMisplacedFlowCollectionEnd:
        return "misplaced bracket";
      case scanErrKind.scanErrMismatchedFlowCollectionEnd:
        return `mismatched bracket '${fmtC(e.expected)}' closed by '${fmtC(e.closing)}'`;
      case scanErrKind.scanErrUnclosedFlowCollection:
        return `unclosed bracket '${fmtC(e.closing)}'`;
      case scanErrKind.scanErrBlockEntryInFlowCollection:
        return `"-" is only valid inside a block`;
      case scanErrKind.scanErrBlockSequenceEntryNotAllowed:
        return "block sequence entries are not allowed in this context";
      case scanErrKind.scanErrInvalidBlockEntryWhitespace:
        return "'-' must be followed by a valid YAML whitespace";
      case scanErrKind.scanErrZeroBlockScalarIndent:
        return "while scanning a block scalar, found an indentation indicator equal to 0";
      case scanErrKind.scanErrInvalidBlockScalarHeader:
        return "while scanning a block scalar, did not find expected comment or line break";
      case scanErrKind.scanErrTabAtBlockScalarStart:
        return "a block scalar content cannot start with a tab";
      case scanErrKind.scanErrInvalidBlockScalarIndent:
        return "wrongly indented line in block scalar";
      case scanErrKind.scanErrDocumentIndicatorInQuotedScalar:
        return "while scanning a quoted scalar, found unexpected document indicator";
      case scanErrKind.scanErrUnclosedQuotedScalar:
        return "unclosed quote";
      case scanErrKind.scanErrTabInIndentation:
        return "tab cannot be used as indentation";
      case scanErrKind.scanErrInvalidQuotedScalarIndent:
        return "invalid indentation in multiline quoted scalar";
      case scanErrKind.scanErrInvalidTrailingSingleQuotedScalar:
        return "invalid trailing content after single-quoted scalar";
      case scanErrKind.scanErrInvalidTrailingDoubleQuotedScalar:
        return "invalid trailing content after double-quoted scalar";
      case scanErrKind.scanErrUnknownQuotedScalarEscape:
        return "while parsing a quoted scalar, found unknown escape character";
      case scanErrKind.scanErrInvalidQuotedScalarHexEscape:
        return "while parsing a quoted scalar, did not find expected hexadecimal number";
      case scanErrKind.scanErrInvalidLowSurrogateHexEscape:
        return "while parsing a quoted scalar, did not find expected hexadecimal number for low surrogate";
      case scanErrKind.scanErrInvalidLowSurrogate:
        return "while parsing a quoted scalar, found invalid low surrogate";
      case scanErrKind.scanErrMissingLowSurrogate:
        return "while parsing a quoted scalar, found high surrogate without following low surrogate";
      case scanErrKind.scanErrUnpairedLowSurrogate:
        return "while parsing a quoted scalar, found unpaired low surrogate";
      case scanErrKind.scanErrInvalidUnicodeEscape:
        return "while parsing a quoted scalar, found invalid Unicode character escape code";
      case scanErrKind.scanErrInvalidFlowScalarIndent:
        return "invalid indentation in flow construct";
      case scanErrKind.scanErrPlainScalarStartsWithDashFlowIndicator:
        return "plain scalar cannot start with '-' followed by ,[]{}";
      case scanErrKind.scanErrTabInPlainScalar:
        return "while scanning a plain scalar, found a tab";
      case scanErrKind.scanErrUnexpectedEndOfPlainScalar:
        return "unexpected end of plain scalar";
      case scanErrKind.scanErrMappingKeyNotAllowed:
        return "mapping keys are not allowed in this context";
      case scanErrKind.scanErrFlowMappingValueAdjacentCollection:
        return "':' may not precede any of `[{` in flow mapping";
      case scanErrKind.scanErrInvalidMappingValueWhitespace:
        return "':' must be followed by a valid YAML whitespace";
      case scanErrKind.scanErrInvalidColonPlacement:
        return "illegal placement of ':' indicator";
      case scanErrKind.scanErrMappingValueNotAllowed:
        return "mapping values are not allowed in this context";
      case scanErrKind.scanErrInputOffsetsWithoutSlice:
        return "internal error: input advertised offsets but did not provide a slice";
      default:
        return "";
    }
  }
}

export function newScanError(mark: Marker, kind: scanErrKind): scanError {
  return new scanError({ mark: mark, kind: kind });
}

export function escapeDefault(c: number): BStr {
  switch (c) {
    case 0x09:
      return "\\t";
    case 0x0d:
      return "\\r";
    case 0x0a:
      return "\\n";
    case 0x5c:
      return "\\\\";
    case 0x27:
      return "\\'";
    case 0x22:
      return '\\"';
    default:
      if (c >= 0x20 && c <= 0x7e) {
        return String.fromCharCode(c);
      }
      // fmt `%x` of a rune: lowercase hex, '-' prefix if negative.
      return `\\u{${c.toString(16)}}`;
  }
}
