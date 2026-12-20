// Port of yaml/internal/engine/marker.go. See NOTICE for attribution.

// Package engine implements the internal YAML 1.2.2 lexical scanner, event
// state-machine parser, bounded source-validation pass, and original-byte
// source coordinate translator for github.com/3leaps/yamlprims/yaml.
//
// Attribution and license provenance:
// The YAML 1.2.2 lexical scanner and event state-machine parser in this
// package are ported from granit-parser 2.0.0, which is derived from
// saphyr-parser and yaml-rust:
//   - granit-parser, Copyright (c) 2026 Bourumir Wyngs (MIT OR Apache-2.0)
//   - saphyr-parser, Copyright (c) 2023 Ethiraric (MIT OR Apache-2.0)
//   - yaml-rust, Copyright (c) 2015 Chen Yuheng (MIT OR Apache-2.0)
//
// Licensed under either of Apache License, Version 2.0 (LICENSE-APACHE) or
// MIT License (LICENSE-MIT) at your option.

import { type BStr, bstrToBytes, bytesToBStr, decodeRune, runeStart, validString } from "./char_traits.js";

// Location is a source coordinate in original input bytes (including any
// initial UTF-8 BOM in ByteOffset, 1-based Line, and 1-based Unicode scalar
// Column with any initial BOM on line 1 excluded from the column count).
export class Location {
  ByteOffset = 0;
  Line = 0;
  Column = 0;

  constructor(init?: { ByteOffset?: number; Line?: number; Column?: number }) {
    if (init !== undefined) {
      if (init.ByteOffset !== undefined) this.ByteOffset = init.ByteOffset;
      if (init.Line !== undefined) this.Line = init.Line;
      if (init.Column !== undefined) this.Column = init.Column;
    }
  }

  clone(): Location {
    return new Location({ ByteOffset: this.ByteOffset, Line: this.Line, Column: this.Column });
  }
}

// Span is a half-open source range [Start, End).
export class Span {
  Start: Location = new Location();
  End: Location = new Location();

  constructor(init?: { Start?: Location; End?: Location }) {
    if (init !== undefined) {
      if (init.Start !== undefined) this.Start = init.Start.clone();
      if (init.End !== undefined) this.End = init.End.clone();
    }
  }

  clone(): Span {
    return new Span({ Start: this.Start, End: this.End });
  }
}

// EventSpan pairs an event's source Span with an optional explicit tag start
// Location and optional block indentation hint.
export class EventSpan {
  Span: Span = new Span();
  TagStart: Location | null = null;
  Indent = 0;
  HasIndent = false;

  constructor(init?: { Span?: Span; TagStart?: Location | null; Indent?: number; HasIndent?: boolean }) {
    if (init !== undefined) {
      if (init.Span !== undefined) this.Span = init.Span.clone();
      if (init.TagStart !== undefined) this.TagStart = init.TagStart;
      if (init.Indent !== undefined) this.Indent = init.Indent;
      if (init.HasIndent !== undefined) this.HasIndent = init.HasIndent;
    }
  }

  // Pointer field TagStart is shared, as in a Go struct copy.
  clone(): EventSpan {
    return new EventSpan({
      Span: this.Span,
      TagStart: this.TagStart,
      Indent: this.Indent,
      HasIndent: this.HasIndent,
    });
  }
}

// Marker is the scanner/parser internal coordinate within the BOM-stripped
// input slice. Line is 1-based; col is 0-based.
export class Marker {
  byteOffset = 0;
  hasByteOffset = false;
  charIndex = 0;
  line = 0;
  col = 0;

  constructor(init?: {
    byteOffset?: number;
    hasByteOffset?: boolean;
    charIndex?: number;
    line?: number;
    col?: number;
  }) {
    if (init !== undefined) {
      if (init.byteOffset !== undefined) this.byteOffset = init.byteOffset;
      if (init.hasByteOffset !== undefined) this.hasByteOffset = init.hasByteOffset;
      if (init.charIndex !== undefined) this.charIndex = init.charIndex;
      if (init.line !== undefined) this.line = init.line;
      if (init.col !== undefined) this.col = init.col;
    }
  }

  clone(): Marker {
    return newMarker(this.byteOffset, this.hasByteOffset, this.charIndex, this.line, this.col);
  }
}

export function newMarker(
  byteOffset: number,
  hasByteOffset: boolean,
  charIndex: number,
  line: number,
  col: number,
): Marker {
  return new Marker({
    byteOffset: byteOffset,
    hasByteOffset: hasByteOffset,
    charIndex: charIndex,
    line: line,
    col: col,
  });
}

export class rawSpan {
  start: Marker = new Marker();
  end: Marker = new Marker();
  tagStart: Marker | null = null;
  indent = 0;
  hasIndent = false;

  constructor(init?: {
    start?: Marker;
    end?: Marker;
    tagStart?: Marker | null;
    indent?: number;
    hasIndent?: boolean;
  }) {
    if (init !== undefined) {
      if (init.start !== undefined) this.start = init.start.clone();
      if (init.end !== undefined) this.end = init.end.clone();
      if (init.tagStart !== undefined) this.tagStart = init.tagStart;
      if (init.indent !== undefined) this.indent = init.indent;
      if (init.hasIndent !== undefined) this.hasIndent = init.hasIndent;
    }
  }

  // Pointer field tagStart is shared, as in a Go struct copy.
  clone(): rawSpan {
    return new rawSpan({
      start: this.start,
      end: this.end,
      tagStart: this.tagStart,
      indent: this.indent,
      hasIndent: this.hasIndent,
    });
  }

  // Value receiver: operates on (and returns) a copy.
  withIndent(indent: number, hasIndent: boolean): rawSpan {
    const s = this.clone();
    s.indent = indent;
    s.hasIndent = hasIndent;
    return s;
  }

  // Value receiver: operates on (and returns) a copy.
  withTagStart(start: Marker | null): rawSpan {
    const s = this.clone();
    if (start !== null) {
      const cp = start.clone();
      s.tagStart = cp;
    } else {
      s.tagStart = null;
    }
    return s;
  }
}

export function newRawSpan(start: Marker, end: Marker): rawSpan {
  return new rawSpan({ start: start, end: end });
}

export function emptyRawSpan(mark: Marker): rawSpan {
  return new rawSpan({ start: mark, end: mark });
}

// LimitKind identifies which configured resource limit was exceeded.
export enum LimitKind {
  LimitMaxInputBytes = 1,
  LimitMaxDepth = 2,
  LimitMaxNodes = 3,
  LimitMaxExpandedNodes = 4,
  LimitMaxAliasEvents = 5,
  LimitMaxOwnedBytes = 6,
  LimitMaxScalarBytes = 7,
  LimitMaxKeyBytes = 8,
  LimitMaxMappingEntries = 9,
  LimitMaxDocuments = 10,
}

// FieldName returns the canonical snake_case limit field name.
// PORT: Go method on an integer enum type -> free function `<Type>_<Method>`.
export function LimitKind_FieldName(k: LimitKind): BStr {
  switch (k) {
    case LimitKind.LimitMaxInputBytes:
      return "max_input_bytes";
    case LimitKind.LimitMaxDepth:
      return "max_depth";
    case LimitKind.LimitMaxNodes:
      return "max_nodes";
    case LimitKind.LimitMaxExpandedNodes:
      return "max_expanded_nodes";
    case LimitKind.LimitMaxAliasEvents:
      return "max_alias_events";
    case LimitKind.LimitMaxOwnedBytes:
      return "max_owned_bytes";
    case LimitKind.LimitMaxScalarBytes:
      return "max_scalar_bytes";
    case LimitKind.LimitMaxKeyBytes:
      return "max_key_bytes";
    case LimitKind.LimitMaxMappingEntries:
      return "max_mapping_entries";
    case LimitKind.LimitMaxDocuments:
      return "max_documents";
    default:
      return "unknown_limit";
  }
}

export function LimitKind_String(k: LimitKind): BStr {
  return LimitKind_FieldName(k);
}

// SyntaxKind is the closed vocabulary of 81 YAML syntax error codes produced
// by the parser (spec §7.1, §11.1, ADR-0004).
export enum SyntaxKind {
  SyntaxUnexpectedEofFlowSequence = 1,
  SyntaxUnexpectedEofFlowMapping = 2,
  SyntaxUnexpectedEofImplicitFlowMapping = 3,
  SyntaxUnexpectedEofBlockSequence = 4,
  SyntaxUnexpectedEofBlockMapping = 5,
  SyntaxUnexpectedEof = 6,
  SyntaxExpectedStreamStart = 7,
  SyntaxDuplicateVersionDirective = 8,
  SyntaxDuplicateTagDirective = 9,
  SyntaxExpectedDocumentStart = 10,
  SyntaxMissingDocumentEndBeforeDirective = 11,
  SyntaxAnchorCountOverflow = 12,
  SyntaxExpectedNodeContent = 13,
  SyntaxExpectedBlockMappingKey = 14,
  SyntaxExpectedFlowMappingSeparator = 15,
  SyntaxExpectedFlowSequenceSeparator = 16,
  SyntaxExpectedBlockSequenceEntry = 17,
  SyntaxUndeclaredTagHandle = 18,
  SyntaxExpectedTagBang = 19,
  SyntaxExpectedTagDirectiveBang = 20,
  SyntaxInvalidGlobalTagCharacter = 21,
  SyntaxSimpleKeyExpected = 22,
  SyntaxInvalidSimpleKey = 23,
  SyntaxInvalidDocumentEnd = 24,
  SyntaxInvalidIndentation = 25,
  SyntaxBomInsideDocument = 26,
  SyntaxUnexpectedCharacter = 27,
  SyntaxTabNotAllowed = 28,
  SyntaxTabInBlockIndentation = 29,
  SyntaxCommentInterceptedScalar = 30,
  SyntaxExpectedWhitespace = 31,
  SyntaxCommentNotSeparated = 32,
  SyntaxInvalidDirectiveTerminator = 33,
  SyntaxMissingYamlVersionSeparator = 34,
  SyntaxMissingDirectiveName = 35,
  SyntaxInvalidDirectiveName = 36,
  SyntaxDirectiveByteLimitExceeded = 37,
  SyntaxTooManyReservedDirectiveParams = 38,
  SyntaxYamlVersionTooLong = 39,
  SyntaxMissingYamlVersion = 40,
  SyntaxInvalidTagDirectiveTerminator = 41,
  SyntaxInvalidTagTerminator = 42,
  SyntaxMissingTagUri = 43,
  SyntaxUnclosedVerbatimTag = 44,
  SyntaxInvalidTagEscape = 45,
  SyntaxInvalidTagUtf8LeadingByte = 46,
  SyntaxInvalidTagUtf8TrailingByte = 47,
  SyntaxInvalidTagUtf8 = 48,
  SyntaxMissingAnchorOrAliasName = 49,
  SyntaxMisplacedFlowCollectionEnd = 50,
  SyntaxMismatchedFlowCollectionEnd = 51,
  SyntaxUnclosedFlowCollection = 52,
  SyntaxBlockEntryInFlowCollection = 53,
  SyntaxBlockSequenceEntryNotAllowed = 54,
  SyntaxInvalidBlockEntryWhitespace = 55,
  SyntaxZeroBlockScalarIndent = 56,
  SyntaxInvalidBlockScalarHeader = 57,
  SyntaxTabAtBlockScalarStart = 58,
  SyntaxInvalidBlockScalarIndent = 59,
  SyntaxDocumentIndicatorInQuotedScalar = 60,
  SyntaxUnclosedQuotedScalar = 61,
  SyntaxTabInIndentation = 62,
  SyntaxInvalidQuotedScalarIndent = 63,
  SyntaxInvalidTrailingSingleQuotedScalar = 64,
  SyntaxInvalidTrailingDoubleQuotedScalar = 65,
  SyntaxUnknownQuotedScalarEscape = 66,
  SyntaxInvalidQuotedScalarHexEscape = 67,
  SyntaxInvalidLowSurrogateHexEscape = 68,
  SyntaxInvalidLowSurrogate = 69,
  SyntaxMissingLowSurrogate = 70,
  SyntaxUnpairedLowSurrogate = 71,
  SyntaxInvalidUnicodeEscape = 72,
  SyntaxInvalidFlowScalarIndent = 73,
  SyntaxPlainScalarStartsWithDashFlowIndicator = 74,
  SyntaxTabInPlainScalar = 75,
  SyntaxUnexpectedEndOfPlainScalar = 76,
  SyntaxMappingKeyNotAllowed = 77,
  SyntaxFlowMappingValueAdjacentCollection = 78,
  SyntaxInvalidMappingValueWhitespace = 79,
  SyntaxInvalidColonPlacement = 80,
  SyntaxMappingValueNotAllowed = 81,
}

// AllSyntaxKinds is the complete closed table of all 81 parser-emitted syntax
// error kinds in canonical declaration order.
export const AllSyntaxKinds: readonly SyntaxKind[] = [
  SyntaxKind.SyntaxUnexpectedEofFlowSequence,
  SyntaxKind.SyntaxUnexpectedEofFlowMapping,
  SyntaxKind.SyntaxUnexpectedEofImplicitFlowMapping,
  SyntaxKind.SyntaxUnexpectedEofBlockSequence,
  SyntaxKind.SyntaxUnexpectedEofBlockMapping,
  SyntaxKind.SyntaxUnexpectedEof,
  SyntaxKind.SyntaxExpectedStreamStart,
  SyntaxKind.SyntaxDuplicateVersionDirective,
  SyntaxKind.SyntaxDuplicateTagDirective,
  SyntaxKind.SyntaxExpectedDocumentStart,
  SyntaxKind.SyntaxMissingDocumentEndBeforeDirective,
  SyntaxKind.SyntaxAnchorCountOverflow,
  SyntaxKind.SyntaxExpectedNodeContent,
  SyntaxKind.SyntaxExpectedBlockMappingKey,
  SyntaxKind.SyntaxExpectedFlowMappingSeparator,
  SyntaxKind.SyntaxExpectedFlowSequenceSeparator,
  SyntaxKind.SyntaxExpectedBlockSequenceEntry,
  SyntaxKind.SyntaxUndeclaredTagHandle,
  SyntaxKind.SyntaxExpectedTagBang,
  SyntaxKind.SyntaxExpectedTagDirectiveBang,
  SyntaxKind.SyntaxInvalidGlobalTagCharacter,
  SyntaxKind.SyntaxSimpleKeyExpected,
  SyntaxKind.SyntaxInvalidSimpleKey,
  SyntaxKind.SyntaxInvalidDocumentEnd,
  SyntaxKind.SyntaxInvalidIndentation,
  SyntaxKind.SyntaxBomInsideDocument,
  SyntaxKind.SyntaxUnexpectedCharacter,
  SyntaxKind.SyntaxTabNotAllowed,
  SyntaxKind.SyntaxTabInBlockIndentation,
  SyntaxKind.SyntaxCommentInterceptedScalar,
  SyntaxKind.SyntaxExpectedWhitespace,
  SyntaxKind.SyntaxCommentNotSeparated,
  SyntaxKind.SyntaxInvalidDirectiveTerminator,
  SyntaxKind.SyntaxMissingYamlVersionSeparator,
  SyntaxKind.SyntaxMissingDirectiveName,
  SyntaxKind.SyntaxInvalidDirectiveName,
  SyntaxKind.SyntaxDirectiveByteLimitExceeded,
  SyntaxKind.SyntaxTooManyReservedDirectiveParams,
  SyntaxKind.SyntaxYamlVersionTooLong,
  SyntaxKind.SyntaxMissingYamlVersion,
  SyntaxKind.SyntaxInvalidTagDirectiveTerminator,
  SyntaxKind.SyntaxInvalidTagTerminator,
  SyntaxKind.SyntaxMissingTagUri,
  SyntaxKind.SyntaxUnclosedVerbatimTag,
  SyntaxKind.SyntaxInvalidTagEscape,
  SyntaxKind.SyntaxInvalidTagUtf8LeadingByte,
  SyntaxKind.SyntaxInvalidTagUtf8TrailingByte,
  SyntaxKind.SyntaxInvalidTagUtf8,
  SyntaxKind.SyntaxMissingAnchorOrAliasName,
  SyntaxKind.SyntaxMisplacedFlowCollectionEnd,
  SyntaxKind.SyntaxMismatchedFlowCollectionEnd,
  SyntaxKind.SyntaxUnclosedFlowCollection,
  SyntaxKind.SyntaxBlockEntryInFlowCollection,
  SyntaxKind.SyntaxBlockSequenceEntryNotAllowed,
  SyntaxKind.SyntaxInvalidBlockEntryWhitespace,
  SyntaxKind.SyntaxZeroBlockScalarIndent,
  SyntaxKind.SyntaxInvalidBlockScalarHeader,
  SyntaxKind.SyntaxTabAtBlockScalarStart,
  SyntaxKind.SyntaxInvalidBlockScalarIndent,
  SyntaxKind.SyntaxDocumentIndicatorInQuotedScalar,
  SyntaxKind.SyntaxUnclosedQuotedScalar,
  SyntaxKind.SyntaxTabInIndentation,
  SyntaxKind.SyntaxInvalidQuotedScalarIndent,
  SyntaxKind.SyntaxInvalidTrailingSingleQuotedScalar,
  SyntaxKind.SyntaxInvalidTrailingDoubleQuotedScalar,
  SyntaxKind.SyntaxUnknownQuotedScalarEscape,
  SyntaxKind.SyntaxInvalidQuotedScalarHexEscape,
  SyntaxKind.SyntaxInvalidLowSurrogateHexEscape,
  SyntaxKind.SyntaxInvalidLowSurrogate,
  SyntaxKind.SyntaxMissingLowSurrogate,
  SyntaxKind.SyntaxUnpairedLowSurrogate,
  SyntaxKind.SyntaxInvalidUnicodeEscape,
  SyntaxKind.SyntaxInvalidFlowScalarIndent,
  SyntaxKind.SyntaxPlainScalarStartsWithDashFlowIndicator,
  SyntaxKind.SyntaxTabInPlainScalar,
  SyntaxKind.SyntaxUnexpectedEndOfPlainScalar,
  SyntaxKind.SyntaxMappingKeyNotAllowed,
  SyntaxKind.SyntaxFlowMappingValueAdjacentCollection,
  SyntaxKind.SyntaxInvalidMappingValueWhitespace,
  SyntaxKind.SyntaxInvalidColonPlacement,
  SyntaxKind.SyntaxMappingValueNotAllowed,
];

// AsStr returns the canonical wire and diagnostic syntax_kind code.
export function SyntaxKind_AsStr(k: SyntaxKind): BStr {
  switch (k) {
    case SyntaxKind.SyntaxUnexpectedEofFlowSequence:
      return "unexpected_eof_flow_sequence";
    case SyntaxKind.SyntaxUnexpectedEofFlowMapping:
      return "unexpected_eof_flow_mapping";
    case SyntaxKind.SyntaxUnexpectedEofImplicitFlowMapping:
      return "unexpected_eof_implicit_flow_mapping";
    case SyntaxKind.SyntaxUnexpectedEofBlockSequence:
      return "unexpected_eof_block_sequence";
    case SyntaxKind.SyntaxUnexpectedEofBlockMapping:
      return "unexpected_eof_block_mapping";
    case SyntaxKind.SyntaxUnexpectedEof:
      return "unexpected_eof";
    case SyntaxKind.SyntaxExpectedStreamStart:
      return "expected_stream_start";
    case SyntaxKind.SyntaxDuplicateVersionDirective:
      return "duplicate_version_directive";
    case SyntaxKind.SyntaxDuplicateTagDirective:
      return "duplicate_tag_directive";
    case SyntaxKind.SyntaxExpectedDocumentStart:
      return "expected_document_start";
    case SyntaxKind.SyntaxMissingDocumentEndBeforeDirective:
      return "missing_document_end_before_directive";
    case SyntaxKind.SyntaxAnchorCountOverflow:
      return "anchor_count_overflow";
    case SyntaxKind.SyntaxExpectedNodeContent:
      return "expected_node_content";
    case SyntaxKind.SyntaxExpectedBlockMappingKey:
      return "expected_block_mapping_key";
    case SyntaxKind.SyntaxExpectedFlowMappingSeparator:
      return "expected_flow_mapping_separator";
    case SyntaxKind.SyntaxExpectedFlowSequenceSeparator:
      return "expected_flow_sequence_separator";
    case SyntaxKind.SyntaxExpectedBlockSequenceEntry:
      return "expected_block_sequence_entry";
    case SyntaxKind.SyntaxUndeclaredTagHandle:
      return "undeclared_tag_handle";
    case SyntaxKind.SyntaxExpectedTagBang:
      return "expected_tag_bang";
    case SyntaxKind.SyntaxExpectedTagDirectiveBang:
      return "expected_tag_directive_bang";
    case SyntaxKind.SyntaxInvalidGlobalTagCharacter:
      return "invalid_global_tag_character";
    case SyntaxKind.SyntaxSimpleKeyExpected:
      return "simple_key_expected";
    case SyntaxKind.SyntaxInvalidSimpleKey:
      return "invalid_simple_key";
    case SyntaxKind.SyntaxInvalidDocumentEnd:
      return "invalid_document_end";
    case SyntaxKind.SyntaxInvalidIndentation:
      return "invalid_indentation";
    case SyntaxKind.SyntaxBomInsideDocument:
      return "bom_inside_document";
    case SyntaxKind.SyntaxUnexpectedCharacter:
      return "unexpected_character";
    case SyntaxKind.SyntaxTabNotAllowed:
      return "tab_not_allowed";
    case SyntaxKind.SyntaxTabInBlockIndentation:
      return "tab_in_block_indentation";
    case SyntaxKind.SyntaxCommentInterceptedScalar:
      return "comment_intercepted_scalar";
    case SyntaxKind.SyntaxExpectedWhitespace:
      return "expected_whitespace";
    case SyntaxKind.SyntaxCommentNotSeparated:
      return "comment_not_separated";
    case SyntaxKind.SyntaxInvalidDirectiveTerminator:
      return "invalid_directive_terminator";
    case SyntaxKind.SyntaxMissingYamlVersionSeparator:
      return "missing_yaml_version_separator";
    case SyntaxKind.SyntaxMissingDirectiveName:
      return "missing_directive_name";
    case SyntaxKind.SyntaxInvalidDirectiveName:
      return "invalid_directive_name";
    case SyntaxKind.SyntaxDirectiveByteLimitExceeded:
      return "directive_byte_limit_exceeded";
    case SyntaxKind.SyntaxTooManyReservedDirectiveParams:
      return "too_many_reserved_directive_params";
    case SyntaxKind.SyntaxYamlVersionTooLong:
      return "yaml_version_too_long";
    case SyntaxKind.SyntaxMissingYamlVersion:
      return "missing_yaml_version";
    case SyntaxKind.SyntaxInvalidTagDirectiveTerminator:
      return "invalid_tag_directive_terminator";
    case SyntaxKind.SyntaxInvalidTagTerminator:
      return "invalid_tag_terminator";
    case SyntaxKind.SyntaxMissingTagUri:
      return "missing_tag_uri";
    case SyntaxKind.SyntaxUnclosedVerbatimTag:
      return "unclosed_verbatim_tag";
    case SyntaxKind.SyntaxInvalidTagEscape:
      return "invalid_tag_escape";
    case SyntaxKind.SyntaxInvalidTagUtf8LeadingByte:
      return "invalid_tag_utf8_leading_byte";
    case SyntaxKind.SyntaxInvalidTagUtf8TrailingByte:
      return "invalid_tag_utf8_trailing_byte";
    case SyntaxKind.SyntaxInvalidTagUtf8:
      return "invalid_tag_utf8";
    case SyntaxKind.SyntaxMissingAnchorOrAliasName:
      return "missing_anchor_or_alias_name";
    case SyntaxKind.SyntaxMisplacedFlowCollectionEnd:
      return "misplaced_flow_collection_end";
    case SyntaxKind.SyntaxMismatchedFlowCollectionEnd:
      return "mismatched_flow_collection_end";
    case SyntaxKind.SyntaxUnclosedFlowCollection:
      return "unclosed_flow_collection";
    case SyntaxKind.SyntaxBlockEntryInFlowCollection:
      return "block_entry_in_flow_collection";
    case SyntaxKind.SyntaxBlockSequenceEntryNotAllowed:
      return "block_sequence_entry_not_allowed";
    case SyntaxKind.SyntaxInvalidBlockEntryWhitespace:
      return "invalid_block_entry_whitespace";
    case SyntaxKind.SyntaxZeroBlockScalarIndent:
      return "zero_block_scalar_indent";
    case SyntaxKind.SyntaxInvalidBlockScalarHeader:
      return "invalid_block_scalar_header";
    case SyntaxKind.SyntaxTabAtBlockScalarStart:
      return "tab_at_block_scalar_start";
    case SyntaxKind.SyntaxInvalidBlockScalarIndent:
      return "invalid_block_scalar_indent";
    case SyntaxKind.SyntaxDocumentIndicatorInQuotedScalar:
      return "document_indicator_in_quoted_scalar";
    case SyntaxKind.SyntaxUnclosedQuotedScalar:
      return "unclosed_quoted_scalar";
    case SyntaxKind.SyntaxTabInIndentation:
      return "tab_in_indentation";
    case SyntaxKind.SyntaxInvalidQuotedScalarIndent:
      return "invalid_quoted_scalar_indent";
    case SyntaxKind.SyntaxInvalidTrailingSingleQuotedScalar:
      return "invalid_trailing_single_quoted_scalar";
    case SyntaxKind.SyntaxInvalidTrailingDoubleQuotedScalar:
      return "invalid_trailing_double_quoted_scalar";
    case SyntaxKind.SyntaxUnknownQuotedScalarEscape:
      return "unknown_quoted_scalar_escape";
    case SyntaxKind.SyntaxInvalidQuotedScalarHexEscape:
      return "invalid_quoted_scalar_hex_escape";
    case SyntaxKind.SyntaxInvalidLowSurrogateHexEscape:
      return "invalid_low_surrogate_hex_escape";
    case SyntaxKind.SyntaxInvalidLowSurrogate:
      return "invalid_low_surrogate";
    case SyntaxKind.SyntaxMissingLowSurrogate:
      return "missing_low_surrogate";
    case SyntaxKind.SyntaxUnpairedLowSurrogate:
      return "unpaired_low_surrogate";
    case SyntaxKind.SyntaxInvalidUnicodeEscape:
      return "invalid_unicode_escape";
    case SyntaxKind.SyntaxInvalidFlowScalarIndent:
      return "invalid_flow_scalar_indent";
    case SyntaxKind.SyntaxPlainScalarStartsWithDashFlowIndicator:
      return "plain_scalar_starts_with_dash_flow_indicator";
    case SyntaxKind.SyntaxTabInPlainScalar:
      return "tab_in_plain_scalar";
    case SyntaxKind.SyntaxUnexpectedEndOfPlainScalar:
      return "unexpected_end_of_plain_scalar";
    case SyntaxKind.SyntaxMappingKeyNotAllowed:
      return "mapping_key_not_allowed";
    case SyntaxKind.SyntaxFlowMappingValueAdjacentCollection:
      return "flow_mapping_value_adjacent_collection";
    case SyntaxKind.SyntaxInvalidMappingValueWhitespace:
      return "invalid_mapping_value_whitespace";
    case SyntaxKind.SyntaxInvalidColonPlacement:
      return "invalid_colon_placement";
    case SyntaxKind.SyntaxMappingValueNotAllowed:
      return "mapping_value_not_allowed";
    default:
      return "";
  }
}

export function SyntaxKind_String(k: SyntaxKind): BStr {
  return SyntaxKind_AsStr(k);
}

// SyntaxKindFromCode parses a wire syntax_kind code into a SyntaxKind member.
export function SyntaxKindFromCode(code: BStr): [SyntaxKind, boolean] {
  for (const k of AllSyntaxKinds) {
    if (SyntaxKind_AsStr(k) === code) {
      return [k, true];
    }
  }
  return [0 as SyntaxKind, false];
}

// ErrorKind identifies the category of an engine-level error.
export enum ErrorKind {
  ErrorKindInvalidUtf8 = 1,
  ErrorKindSyntax = 2,
  ErrorKindUnsupportedYamlVersion = 3,
  ErrorKindLimitExceeded = 4,
  ErrorKindInvalidOptions = 5,
  ErrorKindUnknownAnchor = 6,
  ErrorKindInternal = 7,
}

// Name returns the canonical wire name for the error kind.
export function ErrorKind_Name(k: ErrorKind): BStr {
  switch (k) {
    case ErrorKind.ErrorKindInvalidUtf8:
      return "invalid_utf8";
    case ErrorKind.ErrorKindSyntax:
      return "syntax";
    case ErrorKind.ErrorKindUnsupportedYamlVersion:
      return "unsupported_yaml_version";
    case ErrorKind.ErrorKindLimitExceeded:
      return "limit_exceeded";
    case ErrorKind.ErrorKindInvalidOptions:
      return "invalid_options";
    case ErrorKind.ErrorKindUnknownAnchor:
      return "unknown_anchor";
    case ErrorKind.ErrorKindInternal:
      return "internal";
    default:
      return "internal";
  }
}

// SiteKind distinguishes source-attributable errors from non-source errors.
export enum SiteKind {
  SiteSource = 1,
  SiteNotSource = 2,
}

// Site holds either a source Location or an optional last-known Location.
export class Site {
  Kind: SiteKind = 0 as SiteKind;
  Location: Location = new Location();
  LastKnown: Location | null = null;

  constructor(init?: { Kind?: SiteKind; Location?: Location; LastKnown?: Location | null }) {
    if (init !== undefined) {
      if (init.Kind !== undefined) this.Kind = init.Kind;
      if (init.Location !== undefined) this.Location = init.Location.clone();
      if (init.LastKnown !== undefined) this.LastKnown = init.LastKnown;
    }
  }

  // Pointer field LastKnown is shared, as in a Go struct copy.
  clone(): Site {
    return new Site({ Kind: this.Kind, Location: this.Location, LastKnown: this.LastKnown });
  }
}

// Error represents a terminal engine or input-gate error.
// PORT: Go type `Error` is `EngineError` to avoid shadowing the JS global.
// It is a plain class (not a JS Error subclass); Go's Error() method is kept.
export class EngineError {
  Kind: ErrorKind = 0 as ErrorKind;
  Syntax: SyntaxKind = 0 as SyntaxKind;
  Limit: LimitKind = 0 as LimitKind;
  // PORT: Go uint64; JS number (configured limits are well inside the safe range).
  Configured = 0;
  InvalidUtf8Len: number | null = null;
  Site: Site = new Site();
  Message: BStr = "";
  EngineDetail: BStr = "";

  constructor(init?: {
    Kind?: ErrorKind;
    Syntax?: SyntaxKind;
    Limit?: LimitKind;
    Configured?: number;
    InvalidUtf8Len?: number | null;
    Site?: Site;
    Message?: BStr;
    EngineDetail?: BStr;
  }) {
    if (init !== undefined) {
      if (init.Kind !== undefined) this.Kind = init.Kind;
      if (init.Syntax !== undefined) this.Syntax = init.Syntax;
      if (init.Limit !== undefined) this.Limit = init.Limit;
      if (init.Configured !== undefined) this.Configured = init.Configured;
      if (init.InvalidUtf8Len !== undefined) this.InvalidUtf8Len = init.InvalidUtf8Len;
      if (init.Site !== undefined) this.Site = init.Site.clone();
      if (init.Message !== undefined) this.Message = init.Message;
      if (init.EngineDetail !== undefined) this.EngineDetail = init.EngineDetail;
    }
  }

  // PORT: InvalidUtf8Len is a Go *int; a JS number|null is immutable, so
  // sharing it is equivalent to sharing the pointer.
  clone(): EngineError {
    return new EngineError({
      Kind: this.Kind,
      Syntax: this.Syntax,
      Limit: this.Limit,
      Configured: this.Configured,
      InvalidUtf8Len: this.InvalidUtf8Len,
      Site: this.Site,
      Message: this.Message,
      EngineDetail: this.EngineDetail,
    });
  }

  Error(): BStr {
    if (this.Site.Kind === SiteKind.SiteSource) {
      return `${this.Site.Location.Line}:${this.Site.Location.Column}: ${ErrorKind_Name(this.Kind)}: ${this.Message}`;
    }
    return `${ErrorKind_Name(this.Kind)}: ${this.Message}`;
  }

  // Location returns the source Location when Site.Kind == SiteSource.
  Location(): [Location, boolean] {
    if (this.Site.Kind === SiteKind.SiteSource) {
      return [this.Site.Location.clone(), true];
    }
    return [new Location(), false];
  }
}

export function newSourceError(kind: ErrorKind, loc: Location, msg: BStr): EngineError {
  return new EngineError({
    Kind: kind,
    Site: new Site({ Kind: SiteKind.SiteSource, Location: loc }),
    Message: BoundedString(msg, 4096),
  });
}

export function newNotSourceError(kind: ErrorKind, lastKnown: Location | null, msg: BStr): EngineError {
  let lk: Location | null = null;
  if (lastKnown !== null) {
    const cp = lastKnown.clone();
    lk = cp;
  }
  return new EngineError({
    Kind: kind,
    Site: new Site({ Kind: SiteKind.SiteNotSource, LastKnown: lk }),
    Message: BoundedString(msg, 4096),
  });
}

export function newLimitError(limit: LimitKind, configured: number, loc: Location): EngineError {
  return new EngineError({
    Kind: ErrorKind.ErrorKindLimitExceeded,
    Limit: limit,
    Configured: configured,
    Site: new Site({ Kind: SiteKind.SiteSource, Location: loc }),
    Message: BoundedString(`${LimitKind_FieldName(limit)} limit (${configured}) exceeded`, 4096),
  });
}

export function newInternalError(what: BStr): EngineError {
  return newNotSourceError(ErrorKind.ErrorKindInternal, null, "internal error: " + what);
}

// BoundedString truncates s to at most max UTF-8 bytes on a rune boundary,
// appending '…' (3 UTF-8 bytes) if truncated.
export function BoundedString(s: BStr, max: number): BStr {
  if (s.length <= max) {
    return s;
  }
  const ellipsis = "\xE2\x80\xA6"; // "…" as UTF-8 bytes
  if (max < ellipsis.length) {
    return "";
  }
  let i = max - ellipsis.length;
  while (i > 0 && !runeStart(s.charCodeAt(i))) {
    i--;
  }
  return s.slice(0, i) + ellipsis;
}

// MergeKeys configures YAML 1.1 `<<` merge key handling.
export enum MergeKeys {
  MergeKeysReject = 0,
  MergeKeysApply = 1,
  MergeKeysAsKey = 2,
}

// UnknownTags configures handling of tags outside the YAML 1.2 Core Schema.
export enum UnknownTags {
  UnknownTagsPreserve = 0,
  UnknownTagsReject = 1,
}

// Limits holds the 12 configurable resource limits (spec §6).
export class Limits {
  MaxInputBytes = 0;
  MaxDepth = 0;
  MaxNodes = 0;
  MaxExpandedNodes = 0;
  MaxAliasEvents = 0;
  MaxOwnedBytes = 0;
  MaxScalarBytes = 0;
  MaxKeyBytes = 0;
  MaxMappingEntries = 0;
  MaxDocuments = 0;
  MaxOutputBytes = 0;
  MaxWarnings = 0;

  constructor(init?: {
    MaxInputBytes?: number;
    MaxDepth?: number;
    MaxNodes?: number;
    MaxExpandedNodes?: number;
    MaxAliasEvents?: number;
    MaxOwnedBytes?: number;
    MaxScalarBytes?: number;
    MaxKeyBytes?: number;
    MaxMappingEntries?: number;
    MaxDocuments?: number;
    MaxOutputBytes?: number;
    MaxWarnings?: number;
  }) {
    if (init !== undefined) {
      if (init.MaxInputBytes !== undefined) this.MaxInputBytes = init.MaxInputBytes;
      if (init.MaxDepth !== undefined) this.MaxDepth = init.MaxDepth;
      if (init.MaxNodes !== undefined) this.MaxNodes = init.MaxNodes;
      if (init.MaxExpandedNodes !== undefined) this.MaxExpandedNodes = init.MaxExpandedNodes;
      if (init.MaxAliasEvents !== undefined) this.MaxAliasEvents = init.MaxAliasEvents;
      if (init.MaxOwnedBytes !== undefined) this.MaxOwnedBytes = init.MaxOwnedBytes;
      if (init.MaxScalarBytes !== undefined) this.MaxScalarBytes = init.MaxScalarBytes;
      if (init.MaxKeyBytes !== undefined) this.MaxKeyBytes = init.MaxKeyBytes;
      if (init.MaxMappingEntries !== undefined) this.MaxMappingEntries = init.MaxMappingEntries;
      if (init.MaxDocuments !== undefined) this.MaxDocuments = init.MaxDocuments;
      if (init.MaxOutputBytes !== undefined) this.MaxOutputBytes = init.MaxOutputBytes;
      if (init.MaxWarnings !== undefined) this.MaxWarnings = init.MaxWarnings;
    }
  }

  clone(): Limits {
    return new Limits({
      MaxInputBytes: this.MaxInputBytes,
      MaxDepth: this.MaxDepth,
      MaxNodes: this.MaxNodes,
      MaxExpandedNodes: this.MaxExpandedNodes,
      MaxAliasEvents: this.MaxAliasEvents,
      MaxOwnedBytes: this.MaxOwnedBytes,
      MaxScalarBytes: this.MaxScalarBytes,
      MaxKeyBytes: this.MaxKeyBytes,
      MaxMappingEntries: this.MaxMappingEntries,
      MaxDocuments: this.MaxDocuments,
      MaxOutputBytes: this.MaxOutputBytes,
      MaxWarnings: this.MaxWarnings,
    });
  }
}

// DefaultLimits returns the spec §6 default resource limits.
export function DefaultLimits(): Limits {
  return new Limits({
    MaxInputBytes: 8 << 20,
    MaxDepth: 128,
    MaxNodes: 250_000,
    MaxExpandedNodes: 100_000,
    MaxAliasEvents: 10_000,
    MaxOwnedBytes: 64 << 20,
    MaxScalarBytes: 1 << 20,
    MaxKeyBytes: 64 << 10,
    MaxMappingEntries: 100_000,
    MaxDocuments: 1_024,
    MaxOutputBytes: 64 << 20,
    MaxWarnings: 1_000,
  });
}

// Options configures loader behavior and resource limits.
export class Options {
  MergeKeys: MergeKeys = MergeKeys.MergeKeysReject;
  UnknownTags: UnknownTags = UnknownTags.UnknownTagsPreserve;
  Limits: Limits = new Limits();

  constructor(init?: { MergeKeys?: MergeKeys; UnknownTags?: UnknownTags; Limits?: Limits }) {
    if (init !== undefined) {
      if (init.MergeKeys !== undefined) this.MergeKeys = init.MergeKeys;
      if (init.UnknownTags !== undefined) this.UnknownTags = init.UnknownTags;
      if (init.Limits !== undefined) this.Limits = init.Limits.clone();
    }
  }

  clone(): Options {
    return new Options({ MergeKeys: this.MergeKeys, UnknownTags: this.UnknownTags, Limits: this.Limits });
  }

  // Validate checks that all 12 limits are >= 1, MaxDepth <= 255, and
  // MaxScalarBytes and MaxKeyBytes do not exceed MaxOwnedBytes.
  Validate(): EngineError | null {
    const l = this.Limits.clone();
    const all: readonly number[] = [
      l.MaxInputBytes,
      l.MaxDepth,
      l.MaxNodes,
      l.MaxExpandedNodes,
      l.MaxAliasEvents,
      l.MaxOwnedBytes,
      l.MaxScalarBytes,
      l.MaxKeyBytes,
      l.MaxMappingEntries,
      l.MaxDocuments,
      l.MaxOutputBytes,
      l.MaxWarnings,
    ];
    for (const v of all) {
      if (v <= 0) {
        return newNotSourceError(ErrorKind.ErrorKindInvalidOptions, null, "every limit must be at least 1");
      }
    }
    if (l.MaxDepth > 255) {
      return newNotSourceError(ErrorKind.ErrorKindInvalidOptions, null, "max_depth must be at most 255");
    }
    if (l.MaxScalarBytes > l.MaxOwnedBytes || l.MaxKeyBytes > l.MaxOwnedBytes) {
      return newNotSourceError(
        ErrorKind.ErrorKindInvalidOptions,
        null,
        "max_scalar_bytes and max_key_bytes must not exceed max_owned_bytes",
      );
    }
    return null;
  }
}

// DefaultOptions returns Options initialized with DefaultLimits,
// MergeKeysReject, and UnknownTagsPreserve.
export function DefaultOptions(): Options {
  return new Options({
    MergeKeys: MergeKeys.MergeKeysReject,
    UnknownTags: UnknownTags.UnknownTagsPreserve,
    Limits: DefaultLimits(),
  });
}

export const utf8BOMBytes: readonly number[] = [0xef, 0xbb, 0xbf];

export const utf8BOMStr: BStr = "\xEF\xBB\xBF";

// GateBytes validates raw byte length against MaxInputBytes before stripping
// an optional initial UTF-8 BOM and validating UTF-8 (spec §6, §7.1, §7.2).
// PORT: Go []byte input is a Uint8Array; the (string, int, *Error) result is
// a tuple with null for a nil *Error.
export function GateBytes(input: Uint8Array, opts: Options): [BStr, number, EngineError | null] {
  if (input.length > opts.Limits.MaxInputBytes) {
    return [
      "",
      0,
      newLimitError(
        LimitKind.LimitMaxInputBytes,
        opts.Limits.MaxInputBytes,
        new Location({ ByteOffset: 0, Line: 1, Column: 1 }),
      ),
    ];
  }
  let body = input;
  let bom = 0;
  if (
    input.length >= utf8BOMBytes.length &&
    input[0] === utf8BOMBytes[0] &&
    input[1] === utf8BOMBytes[1] &&
    input[2] === utf8BOMBytes[2]
  ) {
    body = input.subarray(3);
    bom = 3;
  }
  const [validUpTo, errLen, ok] = validateUTF8(body);
  if (!ok) {
    const loc = ScanLocation(body.subarray(0, validUpTo), bom);
    const err = newSourceError(ErrorKind.ErrorKindInvalidUtf8, loc, "input is not valid UTF-8");
    err.InvalidUtf8Len = errLen;
    return ["", 0, err];
  }
  return [bytesToBStr(body), bom, null];
}

// GateStr validates string byte length against MaxInputBytes before stripping
// an optional initial UTF-8 BOM and validating UTF-8 (spec §6, §7.1, §7.2).
// A Go string can hold arbitrary bytes, so GateStr enforces the same UTF-8
// validity, InvalidUtf8Len, and original-byte Location rules as GateBytes.
export function GateStr(input: BStr, opts: Options): [BStr, number, EngineError | null] {
  if (input.length > opts.Limits.MaxInputBytes) {
    return [
      "",
      0,
      newLimitError(
        LimitKind.LimitMaxInputBytes,
        opts.Limits.MaxInputBytes,
        new Location({ ByteOffset: 0, Line: 1, Column: 1 }),
      ),
    ];
  }
  let body = input;
  let bom = 0;
  if (input.startsWith(utf8BOMStr)) {
    body = input.slice(3);
    bom = 3;
  }
  if (!validString(body)) {
    const raw = bstrToBytes(body);
    const [validUpTo, errLen] = validateUTF8(raw);
    const loc = ScanLocation(raw.subarray(0, validUpTo), bom);
    const err = newSourceError(ErrorKind.ErrorKindInvalidUtf8, loc, "input is not valid UTF-8");
    err.InvalidUtf8Len = errLen;
    return ["", 0, err];
  }
  return [body, bom, null];
}

// ScanLocation computes the 1-based Line, 1-based Unicode scalar Column, and
// original ByteOffset at the end of a valid UTF-8 prefix following an optional
// stripped BOM (bom is 0 or 3). Recognizes LF, CRLF, and lone CR as line breaks.
export function ScanLocation(prefix: Uint8Array, bom: number): Location {
  let line = 1;
  let col = 1;
  for (let i = 0; i < prefix.length; ) {
    const b = prefix[i] as number;
    if (b === 0x0d) {
      if (i + 1 < prefix.length && prefix[i + 1] === 0x0a) {
        i += 2;
      } else {
        i++;
      }
      line++;
      col = 1;
      continue;
    }
    if (b === 0x0a) {
      i++;
      line++;
      col = 1;
      continue;
    }
    if (b < 0x80) {
      i++;
      col++;
      continue;
    }
    const [, size] = decodeRune(prefix, i);
    i += size;
    col++;
  }
  return new Location({
    ByteOffset: prefix.length + bom,
    Line: line,
    Column: col,
  });
}

// validateUTF8 matches Rust std::str::from_utf8's (valid_up_to, error_len)
// semantics so InvalidUtf8 wire details match byte-for-byte.
// PORT: the *int error length is number|null (null for Go nil).
export function validateUTF8(b: Uint8Array): [validUpTo: number, errLen: number | null, ok: boolean] {
  const n = b.length;
  let i = 0;
  while (i < n) {
    const first = b[i] as number;
    if (first < 0x80) {
      i++;
      continue;
    }
    if (first >= 0xc2 && first <= 0xdf) {
      if (i + 1 >= n) {
        return [i, null, false];
      }
      const b1 = b[i + 1] as number;
      if (b1 < 0x80 || b1 > 0xbf) {
        return [i, 1, false];
      }
      i += 2;
    } else if (first >= 0xe0 && first <= 0xef) {
      if (i + 1 >= n) {
        return [i, null, false];
      }
      const b1 = b[i + 1] as number;
      let validSecond = b1 >= 0x80 && b1 <= 0xbf;
      if (first === 0xe0) {
        validSecond = b1 >= 0xa0 && b1 <= 0xbf;
      } else if (first === 0xed) {
        validSecond = b1 >= 0x80 && b1 <= 0x9f;
      }
      if (!validSecond) {
        return [i, 1, false];
      }
      if (i + 2 >= n) {
        return [i, null, false];
      }
      const b2 = b[i + 2] as number;
      if (b2 < 0x80 || b2 > 0xbf) {
        return [i, 2, false];
      }
      i += 3;
    } else if (first >= 0xf0 && first <= 0xf4) {
      if (i + 1 >= n) {
        return [i, null, false];
      }
      const b1 = b[i + 1] as number;
      let validSecond = b1 >= 0x80 && b1 <= 0xbf;
      if (first === 0xf0) {
        validSecond = b1 >= 0x90 && b1 <= 0xbf;
      } else if (first === 0xf4) {
        validSecond = b1 >= 0x80 && b1 <= 0x8f;
      }
      if (!validSecond) {
        return [i, 1, false];
      }
      if (i + 2 >= n) {
        return [i, null, false];
      }
      const b2 = b[i + 2] as number;
      if (b2 < 0x80 || b2 > 0xbf) {
        return [i, 2, false];
      }
      if (i + 3 >= n) {
        return [i, null, false];
      }
      const b3 = b[i + 3] as number;
      if (b3 < 0x80 || b3 > 0xbf) {
        return [i, 3, false];
      }
      i += 4;
    } else {
      return [i, 1, false];
    }
  }
  return [n, null, true];
}
