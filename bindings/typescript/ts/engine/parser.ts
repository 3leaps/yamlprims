// Port of yaml/internal/engine/parser.go. See NOTICE for attribution.

import type { BStr } from "./char_traits.js";
import {
  EngineError,
  ErrorKind,
  EventSpan,
  LimitKind,
  Location,
  Marker,
  Options,
  Span,
  SyntaxKind,
  emptyRawSpan,
  newInternalError,
  newLimitError,
  newSourceError,
  rawSpan,
} from "./marker.js";
import { newScanner, scanner, simpleKeyMaxLookahead } from "./scanner.js";
import {
  ScalarStyle,
  StructureStyle,
  Tag,
  Version,
  newScanError,
  queuedToken,
  scanErrKind,
  scanError,
  tokenKind,
} from "./token.js";

// EventKind identifies the type of a parser Event.
export enum EventKind {
  EventStreamStart = 1,
  EventStreamEnd = 2,
  EventDocumentStart = 3,
  EventDocumentEnd = 4,
  EventAlias = 5,
  EventScalar = 6,
  EventSequenceStart = 7,
  EventSequenceEnd = 8,
  EventMappingStart = 9,
  EventMappingEnd = 10,
}

// PORT: Go composite literal `Event{Kind: ..., ...}` -> `new Event({ Kind: ..., ... })`;
// omitted fields keep their Go zero values.
export interface EventInit {
  Kind?: EventKind;
  Explicit?: boolean;
  Version?: Version | null;
  AnchorID?: number;
  Value?: BStr;
  ScalarStyle?: ScalarStyle;
  StructureStyle?: StructureStyle;
  Tag?: Tag | null;
}

// Event is a YAML 1.2.2 parser event.
export class Event {
  // PORT: Go zero value of EventKind is 0, which is not a named member.
  Kind: EventKind = 0 as EventKind;
  Explicit: boolean = false;
  Version: Version | null = null;
  AnchorID: number = 0;
  Value: BStr = "";
  ScalarStyle: ScalarStyle = ScalarStyle.ScalarStylePlain;
  StructureStyle: StructureStyle = StructureStyle.StructureStyleBlock;
  Tag: Tag | null = null;

  constructor(init?: EventInit) {
    if (init === undefined) {
      return;
    }
    if (init.Kind !== undefined) this.Kind = init.Kind;
    if (init.Explicit !== undefined) this.Explicit = init.Explicit;
    if (init.Version !== undefined) this.Version = init.Version;
    if (init.AnchorID !== undefined) this.AnchorID = init.AnchorID;
    if (init.Value !== undefined) this.Value = init.Value;
    if (init.ScalarStyle !== undefined) this.ScalarStyle = init.ScalarStyle;
    if (init.StructureStyle !== undefined) this.StructureStyle = init.StructureStyle;
    if (init.Tag !== undefined) this.Tag = init.Tag;
  }

  // PORT: Go value copy. Version and Tag are pointers in Go, so they stay shared.
  clone(): Event {
    const out = new Event();
    out.Kind = this.Kind;
    out.Explicit = this.Explicit;
    out.Version = this.Version;
    out.AnchorID = this.AnchorID;
    out.Value = this.Value;
    out.ScalarStyle = this.ScalarStyle;
    out.StructureStyle = this.StructureStyle;
    out.Tag = this.Tag;
    return out;
  }

  isNode(): boolean {
    switch (this.Kind) {
      case EventKind.EventAlias:
      case EventKind.EventScalar:
      case EventKind.EventSequenceStart:
      case EventKind.EventMappingStart:
        return true;
      default:
        return false;
    }
  }
}

export function emptyScalar(): Event {
  return new Event({
    Kind: EventKind.EventScalar,
    Value: "~",
    ScalarStyle: ScalarStyle.ScalarStylePlain,
  });
}

export function emptyScalarWithAnchor(anchor: number, tag: Tag | null): Event {
  let val: BStr = "~";
  if (tag !== null) {
    val = "";
  }
  return new Event({
    Kind: EventKind.EventScalar,
    Value: val,
    ScalarStyle: ScalarStyle.ScalarStylePlain,
    AnchorID: anchor,
    Tag: tag,
  });
}

export enum parserState {
  stateStreamStart = 0,
  stateImplicitDocumentStart = 1,
  stateDocumentStart = 2,
  stateDocumentContent = 3,
  stateDocumentEnd = 4,
  stateBlockNode = 5,
  stateBlockNodeOrIndentlessSequence = 6,
  stateFlowNode = 7,
  stateBlockSequenceFirstEntry = 8,
  stateBlockSequenceEntry = 9,
  stateIndentlessSequenceEntry = 10,
  stateIndentlessSequenceEntryNode = 11,
  stateBlockMappingFirstKey = 12,
  stateBlockMappingKey = 13,
  stateBlockMappingValue = 14,
  stateFlowSequenceFirstEntry = 15,
  stateFlowSequenceEntry = 16,
  stateFlowSequenceEntryMappingKey = 17,
  stateFlowSequenceEntryMappingValue = 18,
  stateFlowSequenceEntryMappingEnd = 19,
  stateFlowMappingFirstKey = 20,
  stateFlowMappingKey = 21,
  stateFlowMappingValue = 22,
  stateFlowMappingEmptyValue = 23,
  stateEnd = 24,
}

// PORT: Go multi-value returns -> tuples. `(Event, rawSpan, *scanError)`.
export type parseResult = [Event, rawSpan, scanError | null];

// PORT: Go `return Event{}, rawSpan{}, err`.
function parseErr(err: scanError): parseResult {
  return [new Event(), new rawSpan(), err];
}

// PORT: Go `(*queuedToken, *scanError)`; exactly one side is non-nil.
type tokenResult = [queuedToken, null] | [null, scanError];

export class parser {
  scanner: scanner;
  blockNestingLimit: number;
  blockLevel: number = 0;
  states: parserState[];
  state: parserState;
  token: queuedToken | null = null;
  currentEvent: Event | null = null;
  currentSpan: rawSpan = new rawSpan();
  currentError: scanError | null = null;
  pendingKeyIndent: number = 0;
  hasPendingKeyIndent: boolean = false;
  pendingEmptyScalarSpan: rawSpan | null = null;
  lastNonCommentEventEnd: Marker | null = null;
  // PORT: Go map[string]int. Never iterated, so Go map order cannot leak.
  anchors: Map<BStr, number>;
  anchorIDCount: number;
  // PORT: Go map[string]string. Never iterated, so Go map order cannot leak.
  tags: Map<BStr, BStr>;
  streamEndEmitted: boolean = false;
  keepTags: boolean = false;

  // PORT: body of Go newParser.
  constructor(src: BStr, nativeDepth: number) {
    this.scanner = newScanner(src, nativeDepth);
    this.blockNestingLimit = nativeDepth;
    this.states = [];
    this.state = parserState.stateStreamStart;
    this.anchors = new Map<BStr, number>();
    this.anchorIDCount = 1;
    this.tags = new Map<BStr, BStr>();
  }

  nextEvent(): [Event, rawSpan, boolean, scanError | null] {
    if (this.currentError !== null) {
      const err = this.currentError;
      this.currentError = null;
      this.streamEndEmitted = true;
      return [new Event(), new rawSpan(), true, err];
    }
    if (this.streamEndEmitted) {
      return [new Event(), new rawSpan(), false, null];
    }
    const [ev, span, err] = this.nextEventImpl();
    if (err !== null) {
      this.streamEndEmitted = true;
      return [new Event(), new rawSpan(), true, err];
    }
    if (ev.Kind === EventKind.EventStreamEnd) {
      this.streamEndEmitted = true;
    }
    return [ev, span, true, null];
  }

  nextEventImpl(): parseResult {
    if (this.currentEvent !== null) {
      let ev = this.currentEvent.clone();
      let span = this.currentSpan.clone();
      this.currentEvent = null;
      [ev, span] = this.rememberNonCommentEventEnd(ev, span);
      return [ev, span, null];
    }
    let [ev, span, err] = this.parse();
    if (err !== null) {
      return parseErr(err);
    }
    [ev, span] = this.rememberNonCommentEventEnd(ev, span);
    return [ev, span, null];
  }

  applyPendingKeyIndent(ev: Event, span: rawSpan): [Event, rawSpan] {
    if (ev.isNode() && this.hasPendingKeyIndent) {
      const indent = this.pendingKeyIndent;
      this.hasPendingKeyIndent = false;
      return [ev, span.withIndent(indent, true)];
    }
    return [ev, span];
  }

  rememberNonCommentEventEnd(ev: Event, span: rawSpan): [Event, rawSpan] {
    const end = span.end.clone();
    this.lastNonCommentEventEnd = end;
    return [ev, span];
  }

  peekToken(): tokenResult {
    if (this.token === null) {
      const [tok, err] = this.scanNextToken();
      if (err !== null) {
        return [null, err];
      }
      this.token = tok;
    }
    return [this.token, null];
  }

  scanNextToken(): tokenResult {
    const [tok, ok, err] = this.scanner.nextQueuedToken();
    if (err !== null) {
      return [null, err];
    }
    if (!ok || tok === null) {
      throw new Error("unreachable: scanner ended before parser consumed stream-end token");
    }
    return [tok, null];
  }

  fetchToken(): queuedToken {
    if (this.token === null) {
      throw new Error("unreachable: fetchToken needs to be preceded by peekToken");
    }
    const tok = this.token.clone();
    this.token = null;
    return tok;
  }

  skip(): void {
    this.token = null;
  }

  popState(): void {
    // PORT: Go `p.states[n-1]` panics on an empty stack; throw instead.
    const s = this.states.pop();
    if (s === undefined) {
      throw new Error("unreachable: popState on empty parser state stack");
    }
    this.state = s;
  }

  pushState(state: parserState): void {
    this.states.push(state);
  }

  startBlockCollection(mark: Marker): scanError | null {
    if (this.blockLevel >= this.blockNestingLimit) {
      return newScanError(mark, scanErrKind.scanErrRecursionLimitExceeded);
    }
    this.blockLevel++;
    return null;
  }

  endBlockCollection(): void {
    this.blockLevel--;
  }

  deferParseNode(
    nodeState: parserState,
    returnState: parserState,
    block: boolean,
    indentlessSequence: boolean,
  ): parseResult {
    this.pushState(returnState);
    this.state = nodeState;
    return this.parseNode(block, indentlessSequence);
  }

  parse(): parseResult {
    if (this.state === parserState.stateEnd) {
      return [
        new Event({ Kind: EventKind.EventStreamEnd }),
        emptyRawSpan(this.scanner.mark),
        null,
      ];
    }
    let [ev, span, err] = this.stateMachine();
    if (err !== null) {
      return parseErr(err);
    }
    [ev, span] = this.applyPendingKeyIndent(ev, span);
    return [ev, span, null];
  }

  stateMachine(): parseResult {
    switch (this.state) {
      case parserState.stateStreamStart:
        return this.streamStart();
      case parserState.stateImplicitDocumentStart:
        return this.documentStart(true);
      case parserState.stateDocumentStart:
        return this.documentStart(false);
      case parserState.stateDocumentContent:
        return this.documentContent();
      case parserState.stateDocumentEnd:
        return this.documentEnd();
      case parserState.stateBlockNode:
        return this.parseNode(true, false);
      case parserState.stateBlockNodeOrIndentlessSequence:
        return this.parseNode(true, true);
      case parserState.stateFlowNode:
        return this.parseNode(false, false);
      case parserState.stateBlockMappingFirstKey:
        return this.blockMappingKey(true);
      case parserState.stateBlockMappingKey:
        return this.blockMappingKey(false);
      case parserState.stateBlockMappingValue:
        return this.blockMappingValue();
      case parserState.stateBlockSequenceFirstEntry:
        return this.blockSequenceEntry(true);
      case parserState.stateBlockSequenceEntry:
        return this.blockSequenceEntry(false);
      case parserState.stateFlowSequenceFirstEntry:
        return this.flowSequenceEntry(true);
      case parserState.stateFlowSequenceEntry:
        return this.flowSequenceEntry(false);
      case parserState.stateFlowMappingFirstKey:
        return this.flowMappingKey(true);
      case parserState.stateFlowMappingKey:
        return this.flowMappingKey(false);
      case parserState.stateFlowMappingValue:
        return this.flowMappingValue(false);
      case parserState.stateIndentlessSequenceEntry:
        return this.indentlessSequenceEntry();
      case parserState.stateIndentlessSequenceEntryNode:
        return this.indentlessSequenceEntryNode();
      case parserState.stateFlowSequenceEntryMappingKey:
        return this.flowSequenceEntryMappingKey();
      case parserState.stateFlowSequenceEntryMappingValue:
        return this.flowSequenceEntryMappingValue();
      case parserState.stateFlowSequenceEntryMappingEnd:
        return this.flowSequenceEntryMappingEnd();
      case parserState.stateFlowMappingEmptyValue:
        return this.flowMappingValue(true);
      default:
        throw new Error("unreachable: end state is handled before state-machine dispatch");
    }
  }

  streamStart(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenStreamStart) {
      const span = tok.span.clone();
      this.state = parserState.stateImplicitDocumentStart;
      this.skip();
      return [new Event({ Kind: EventKind.EventStreamStart }), span, null];
    }
    return parseErr(newScanError(tok.span.start, scanErrKind.scanErrExpectedStreamStart));
  }

  documentStart(implicit: boolean): parseResult {
    for (;;) {
      const [tok, err] = this.peekToken();
      if (err !== null) {
        return parseErr(err);
      }
      if (tok.kind !== tokenKind.tokenDocumentEnd) {
        break;
      }
      this.skip();
    }
    this.anchors.clear();

    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    switch (tok.kind) {
      case tokenKind.tokenStreamEnd: {
        const span = tok.span.clone();
        this.state = parserState.stateEnd;
        this.skip();
        return [new Event({ Kind: EventKind.EventStreamEnd }), span, null];
      }
      case tokenKind.tokenVersionDirective:
      case tokenKind.tokenTagDirective:
      case tokenKind.tokenReservedDirective:
      case tokenKind.tokenDocumentStart:
        return this.explicitDocumentStart();
      default: {
        if (implicit) {
          const span = tok.span.clone();
          const [, err2] = this.parserProcessDirectives(null, false, new Set<BStr>());
          if (err2 !== null) {
            return parseErr(err2);
          }
          this.pushState(parserState.stateDocumentEnd);
          this.state = parserState.stateBlockNode;
          return [
            new Event({ Kind: EventKind.EventDocumentStart, Explicit: false, Version: null }),
            span,
            null,
          ];
        }
        return this.explicitDocumentStart();
      }
    }
  }

  // PORT: Go map[string]struct{} -> Set<BStr>.
  parserProcessDirectives(
    version: Version | null,
    continuing: boolean,
    documentTagHandles: Set<BStr>,
  ): [Version | null, scanError | null] {
    let tags: Map<BStr, BStr>;
    if (continuing || this.keepTags) {
      tags = this.tags;
      this.tags = new Map<BStr, BStr>();
    } else {
      tags = new Map<BStr, BStr>();
    }

    for (;;) {
      const [tok, err] = this.peekToken();
      if (err !== null) {
        return [null, err];
      }
      if (
        tok.kind !== tokenKind.tokenVersionDirective &&
        tok.kind !== tokenKind.tokenTagDirective &&
        tok.kind !== tokenKind.tokenReservedDirective
      ) {
        break;
      }
      const qt = this.fetchToken();
      switch (qt.kind) {
        case tokenKind.tokenVersionDirective: {
          if (version !== null) {
            return [null, newScanError(qt.span.start, scanErrKind.scanErrDuplicateVersionDirective)];
          }
          if (qt.major !== 1) {
            return [null, newScanError(qt.span.start, scanErrKind.scanErrUnsupportedYamlMajorVersion)];
          }
          const v = new Version({ Major: qt.major, Minor: qt.minor });
          version = v;
          break;
        }
        case tokenKind.tokenTagDirective: {
          if (documentTagHandles.has(qt.text1)) {
            return [null, newScanError(qt.span.start, scanErrKind.scanErrDuplicateTagDirective)];
          }
          if (qt.badNamedHandle) {
            return [null, newScanError(qt.span.start, scanErrKind.scanErrExpectedTagDirectiveBang)];
          }
          if (qt.prefixGap !== null) {
            return [null, newScanError(qt.prefixGap, scanErrKind.scanErrExpectedWhitespace)];
          }
          documentTagHandles.add(qt.text1);
          tags.set(qt.text1, qt.text2);
          break;
        }
        case tokenKind.tokenReservedDirective:
          // Reserved directives are ignored per YAML 1.2.2.
          break;
      }
    }
    this.tags = tags;
    return [version, null];
  }

  explicitDocumentStart(): parseResult {
    const [version, err] = this.parserProcessDirectives(null, false, new Set<BStr>());
    if (err !== null) {
      return parseErr(err);
    }
    const [tok, err2] = this.peekToken();
    if (err2 !== null) {
      return parseErr(err2);
    }
    if (tok.kind === tokenKind.tokenDocumentStart) {
      const mark = tok.span.clone();
      this.pushState(parserState.stateDocumentEnd);
      this.state = parserState.stateDocumentContent;
      this.skip();
      return [new Event({ Kind: EventKind.EventDocumentStart, Explicit: true, Version: version }), mark, null];
    }
    return parseErr(newScanError(tok.span.start, scanErrKind.scanErrExpectedDocumentStart));
  }

  documentContent(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    switch (tok.kind) {
      case tokenKind.tokenVersionDirective:
      case tokenKind.tokenTagDirective:
      case tokenKind.tokenReservedDirective:
      case tokenKind.tokenDocumentStart:
      case tokenKind.tokenDocumentEnd:
      case tokenKind.tokenStreamEnd: {
        this.popState();
        let span = emptyRawSpan(tok.span.start);
        if (this.lastNonCommentEventEnd !== null) {
          span = emptyRawSpan(this.lastNonCommentEventEnd);
        }
        return [emptyScalar(), span, null];
      }
      default:
        this.state = parserState.stateBlockNode;
        return this.parseNode(true, false);
    }
  }

  documentEnd(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    let explicitEnd = false;
    let span: rawSpan;
    if (tok.kind === tokenKind.tokenDocumentEnd) {
      explicitEnd = true;
      span = tok.span.clone();
      this.skip();
    } else if (this.lastNonCommentEventEnd !== null) {
      span = emptyRawSpan(this.lastNonCommentEventEnd);
    } else {
      span = emptyRawSpan(tok.span.start);
    }

    if (this.keepTags) {
      this.tags.delete("!!");
      this.tags.delete("!");
    } else {
      this.tags.clear();
    }

    if (explicitEnd) {
      this.state = parserState.stateImplicitDocumentStart;
    } else {
      const [nextTok, err2] = this.peekToken();
      if (err2 !== null) {
        return parseErr(err2);
      }
      if (
        nextTok.kind === tokenKind.tokenVersionDirective ||
        nextTok.kind === tokenKind.tokenTagDirective ||
        nextTok.kind === tokenKind.tokenReservedDirective
      ) {
        return parseErr(
          newScanError(nextTok.span.start, scanErrKind.scanErrMissingDocumentEndBeforeDirective),
        );
      }
      this.state = parserState.stateDocumentStart;
    }
    return [new Event({ Kind: EventKind.EventDocumentEnd }), span, null];
  }

  registerAnchor(name: BStr, mark: rawSpan): [number, scanError | null] {
    const newID = this.anchorIDCount;
    // PORT: Go math.MaxInt -> Number.MAX_SAFE_INTEGER. Unreachable in practice
    // (one increment per anchor token, bounded by input size).
    if (this.anchorIDCount === Number.MAX_SAFE_INTEGER) {
      return [0, newScanError(mark.start, scanErrKind.scanErrAnchorCountOverflow)];
    }
    this.anchorIDCount++;
    this.anchors.set(name, newID);
    return [newID, null];
  }

  parseNode(block: boolean, indentlessSequence: boolean): parseResult {
    let anchorID = 0;
    let tag: Tag | null = null;
    let tagStart: Marker | null = null;
    let propertyEnd: Marker | null = null;

    {
      const [tok, err] = this.peekToken();
      if (err !== null) {
        return parseErr(err);
      }
      // PORT: Go tagless `switch { case cond: ... }` -> if / else if chain.
      if (tok.kind === tokenKind.tokenAlias && anchorID === 0 && tag === null) {
        this.popState();
        const qt = this.fetchToken();
        const id = this.anchors.get(qt.text1);
        if (id === undefined) {
          return parseErr(newScanError(qt.span.start, scanErrKind.scanErrUnknownAnchor));
        }
        return [new Event({ Kind: EventKind.EventAlias, AnchorID: id }), qt.span, null];
      } else if (tok.kind === tokenKind.tokenAnchor && anchorID === 0) {
        const qt = this.fetchToken();
        const [id, err1] = this.registerAnchor(qt.text1, qt.span);
        if (err1 !== null) {
          return parseErr(err1);
        }
        anchorID = id;
        const end = qt.span.end.clone();
        propertyEnd = end;

        const [nextTok, err2] = this.peekToken();
        if (err2 !== null) {
          return parseErr(err2);
        }
        if (tag === null && nextTok.kind === tokenKind.tokenTag) {
          const tagTok = this.fetchToken();
          const ts = tagTok.span.start.clone();
          tagStart = ts;
          const [resolved, err3] = this.resolveTag(tagTok.span, tagTok.text1, tagTok.text2);
          if (err3 !== null) {
            return parseErr(err3);
          }
          tag = resolved;
          const te = tagTok.span.end.clone();
          propertyEnd = te;
        }
      } else if (tok.kind === tokenKind.tokenTag && tag === null) {
        const tagTok = this.fetchToken();
        const ts = tagTok.span.start.clone();
        tagStart = ts;
        const te = tagTok.span.end.clone();
        propertyEnd = te;
        const [resolved, err1] = this.resolveTag(tagTok.span, tagTok.text1, tagTok.text2);
        if (err1 !== null) {
          return parseErr(err1);
        }
        tag = resolved;

        const [nextTok, err2] = this.peekToken();
        if (err2 !== null) {
          return parseErr(err2);
        }
        if (anchorID === 0 && nextTok.kind === tokenKind.tokenAnchor) {
          const anchTok = this.fetchToken();
          const [id, err3] = this.registerAnchor(anchTok.text1, anchTok.span);
          if (err3 !== null) {
            return parseErr(err3);
          }
          anchorID = id;
          const ae = anchTok.span.end.clone();
          propertyEnd = ae;
        }
      }
    }

    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenBlockEntry && indentlessSequence) {
      const mark = tok.span.clone();
      const err1 = this.startBlockCollection(mark.start);
      if (err1 !== null) {
        return parseErr(err1);
      }
      this.skip();
      const cp = mark.clone();
      this.pendingEmptyScalarSpan = cp;
      this.state = parserState.stateIndentlessSequenceEntryNode;
      return [
        new Event({
          Kind: EventKind.EventSequenceStart,
          StructureStyle: StructureStyle.StructureStyleBlock,
          AnchorID: anchorID,
          Tag: tag,
        }),
        mark.withTagStart(tagStart),
        null,
      ];
    } else if (tok.kind === tokenKind.tokenScalar) {
      this.popState();
      const qt = this.fetchToken();
      return [
        new Event({
          Kind: EventKind.EventScalar,
          Value: qt.text1,
          ScalarStyle: qt.style,
          AnchorID: anchorID,
          Tag: tag,
        }),
        qt.span.withTagStart(tagStart),
        null,
      ];
    } else if (tok.kind === tokenKind.tokenFlowSequenceStart) {
      const mark = tok.span.clone();
      this.state = parserState.stateFlowSequenceFirstEntry;
      this.skip();
      return [
        new Event({
          Kind: EventKind.EventSequenceStart,
          StructureStyle: StructureStyle.StructureStyleFlow,
          AnchorID: anchorID,
          Tag: tag,
        }),
        mark.withTagStart(tagStart),
        null,
      ];
    } else if (tok.kind === tokenKind.tokenFlowMappingStart) {
      const mark = tok.span.clone();
      this.state = parserState.stateFlowMappingFirstKey;
      this.skip();
      return [
        new Event({
          Kind: EventKind.EventMappingStart,
          StructureStyle: StructureStyle.StructureStyleFlow,
          AnchorID: anchorID,
          Tag: tag,
        }),
        mark.withTagStart(tagStart),
        null,
      ];
    } else if (tok.kind === tokenKind.tokenBlockSequenceStart && block) {
      const mark = tok.span.clone();
      const err1 = this.startBlockCollection(mark.start);
      if (err1 !== null) {
        return parseErr(err1);
      }
      this.state = parserState.stateBlockSequenceFirstEntry;
      this.skip();
      return [
        new Event({
          Kind: EventKind.EventSequenceStart,
          StructureStyle: StructureStyle.StructureStyleBlock,
          AnchorID: anchorID,
          Tag: tag,
        }),
        mark.withTagStart(tagStart),
        null,
      ];
    } else if (tok.kind === tokenKind.tokenBlockMappingStart && block) {
      const mark = tok.span.clone();
      const err1 = this.startBlockCollection(mark.start);
      if (err1 !== null) {
        return parseErr(err1);
      }
      this.state = parserState.stateBlockMappingFirstKey;
      this.skip();
      return [
        new Event({
          Kind: EventKind.EventMappingStart,
          StructureStyle: StructureStyle.StructureStyleBlock,
          AnchorID: anchorID,
          Tag: tag,
        }),
        mark.withTagStart(tagStart),
        null,
      ];
    } else if (tag !== null || anchorID > 0) {
      this.popState();
      let span = emptyRawSpan(tok.span.start);
      if (propertyEnd !== null) {
        span = emptyRawSpan(propertyEnd);
      }
      return [emptyScalarWithAnchor(anchorID, tag), span.withTagStart(tagStart), null];
    } else {
      let kind: scanErrKind;
      switch (this.state) {
        case parserState.stateFlowSequenceFirstEntry:
        case parserState.stateFlowSequenceEntry:
          kind = scanErrKind.scanErrUnexpectedEofFlowSequence;
          break;
        case parserState.stateFlowMappingFirstKey:
        case parserState.stateFlowMappingKey:
        case parserState.stateFlowMappingValue:
        case parserState.stateFlowMappingEmptyValue:
          kind = scanErrKind.scanErrUnexpectedEofFlowMapping;
          break;
        case parserState.stateFlowSequenceEntryMappingKey:
        case parserState.stateFlowSequenceEntryMappingValue:
        case parserState.stateFlowSequenceEntryMappingEnd:
        case parserState.stateFlowNode:
          kind = scanErrKind.scanErrUnexpectedEofImplicitFlowMapping;
          break;
        case parserState.stateBlockSequenceFirstEntry:
        case parserState.stateBlockSequenceEntry:
        case parserState.stateBlockNode:
          kind = scanErrKind.scanErrUnexpectedEofBlockSequence;
          break;
        case parserState.stateBlockMappingFirstKey:
        case parserState.stateBlockMappingKey:
        case parserState.stateBlockMappingValue:
        case parserState.stateBlockNodeOrIndentlessSequence:
          kind = scanErrKind.scanErrUnexpectedEofBlockMapping;
          break;
        default:
          kind = scanErrKind.scanErrExpectedNodeContent;
          break;
      }
      return parseErr(newScanError(tok.span.start, kind));
    }
  }

  blockMappingKey(_first: boolean): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    switch (tok.kind) {
      case tokenKind.tokenKey:
        this.pendingKeyIndent = tok.span.start.col;
        this.hasPendingKeyIndent = true;
        this.skip();
        return this.blockMappingKeyNode();
      case tokenKind.tokenValue: {
        const mark = tok.span.clone();
        this.state = parserState.stateBlockMappingValue;
        return [emptyScalar(), emptyRawSpan(mark.start), null];
      }
      case tokenKind.tokenBlockEnd: {
        const mark = tok.span.clone();
        this.endBlockCollection();
        this.popState();
        this.skip();
        return [new Event({ Kind: EventKind.EventMappingEnd }), mark, null];
      }
      default:
        return parseErr(newScanError(tok.span.start, scanErrKind.scanErrExpectedBlockMappingKey));
    }
  }

  blockMappingKeyNode(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (
      tok.kind === tokenKind.tokenKey ||
      tok.kind === tokenKind.tokenValue ||
      tok.kind === tokenKind.tokenBlockEnd
    ) {
      this.state = parserState.stateBlockMappingValue;
      return [emptyScalar(), emptyRawSpan(tok.span.start), null];
    }
    return this.deferParseNode(
      parserState.stateBlockNodeOrIndentlessSequence,
      parserState.stateBlockMappingValue,
      true,
      true,
    );
  }

  blockMappingValue(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenValue) {
      const mark = tok.span.clone();
      this.skip();
      return this.blockMappingValueNodeWithEmptySpan(mark);
    }
    this.state = parserState.stateBlockMappingKey;
    return [emptyScalar(), emptyRawSpan(tok.span.start), null];
  }

  blockMappingValueNodeWithEmptySpan(mark: rawSpan): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (
      tok.kind === tokenKind.tokenKey ||
      tok.kind === tokenKind.tokenValue ||
      tok.kind === tokenKind.tokenBlockEnd
    ) {
      this.state = parserState.stateBlockMappingKey;
      return [emptyScalar(), mark, null];
    }
    return this.deferParseNode(
      parserState.stateBlockNodeOrIndentlessSequence,
      parserState.stateBlockMappingKey,
      true,
      true,
    );
  }

  flowMappingKey(first: boolean): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    let span: rawSpan;
    if (tok.kind === tokenKind.tokenFlowMappingEnd) {
      span = tok.span.clone();
    } else {
      if (!first) {
        if (tok.kind === tokenKind.tokenFlowEntry) {
          this.skip();
        } else {
          return parseErr(
            newScanError(tok.span.start, scanErrKind.scanErrExpectedFlowMappingSeparator),
          );
        }
      }
      const [tok2, err2] = this.peekToken();
      if (err2 !== null) {
        return parseErr(err2);
      }
      switch (tok2.kind) {
        case tokenKind.tokenKey:
          this.skip();
          return this.flowMappingKeyNode();
        case tokenKind.tokenValue: {
          const marker = tok2.span.clone();
          this.state = parserState.stateFlowMappingValue;
          return [emptyScalar(), emptyRawSpan(marker.start), null];
        }
        case tokenKind.tokenFlowMappingEnd:
          span = tok2.span.clone();
          break;
        default:
          return this.deferParseNode(
            parserState.stateFlowNode,
            parserState.stateFlowMappingEmptyValue,
            false,
            false,
          );
      }
    }
    this.popState();
    this.skip();
    return [new Event({ Kind: EventKind.EventMappingEnd }), span, null];
  }

  flowMappingKeyNode(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (
      tok.kind === tokenKind.tokenValue ||
      tok.kind === tokenKind.tokenFlowEntry ||
      tok.kind === tokenKind.tokenFlowMappingEnd
    ) {
      this.state = parserState.stateFlowMappingValue;
      return [emptyScalar(), emptyRawSpan(tok.span.start), null];
    }
    return this.deferParseNode(parserState.stateFlowNode, parserState.stateFlowMappingValue, false, false);
  }

  flowMappingValue(empty: boolean): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (empty) {
      this.state = parserState.stateFlowMappingKey;
      return [emptyScalar(), emptyRawSpan(tok.span.start), null];
    }
    if (tok.kind === tokenKind.tokenValue) {
      const span = tok.span.clone();
      this.skip();
      return this.flowMappingValueNodeWithEmptySpan(span);
    }
    this.state = parserState.stateFlowMappingKey;
    return [emptyScalar(), emptyRawSpan(tok.span.start), null];
  }

  flowMappingValueNodeWithEmptySpan(mark: rawSpan): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenFlowEntry || tok.kind === tokenKind.tokenFlowMappingEnd) {
      this.state = parserState.stateFlowMappingKey;
      return [emptyScalar(), mark, null];
    }
    return this.deferParseNode(parserState.stateFlowNode, parserState.stateFlowMappingKey, false, false);
  }

  flowSequenceEntry(first: boolean): parseResult {
    {
      const [tok, err] = this.peekToken();
      if (err !== null) {
        return parseErr(err);
      }
      // PORT: Go tagless `switch { case cond: ... }` -> if / else if chain.
      if (tok.kind === tokenKind.tokenFlowSequenceEnd) {
        const mark = tok.span.clone();
        this.popState();
        this.skip();
        return [new Event({ Kind: EventKind.EventSequenceEnd }), mark, null];
      } else if (tok.kind === tokenKind.tokenFlowEntry && !first) {
        this.skip();
      } else if (!first) {
        return parseErr(
          newScanError(tok.span.start, scanErrKind.scanErrExpectedFlowSequenceSeparator),
        );
      }
    }

    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    switch (tok.kind) {
      case tokenKind.tokenFlowSequenceEnd: {
        const mark = tok.span.clone();
        this.popState();
        this.skip();
        return [new Event({ Kind: EventKind.EventSequenceEnd }), mark, null];
      }
      case tokenKind.tokenKey: {
        const mark = tok.span.clone();
        this.state = parserState.stateFlowSequenceEntryMappingKey;
        this.skip();
        return [
          new Event({
            Kind: EventKind.EventMappingStart,
            StructureStyle: StructureStyle.StructureStyleFlow,
          }),
          mark,
          null,
        ];
      }
      default:
        return this.deferParseNode(parserState.stateFlowNode, parserState.stateFlowSequenceEntry, false, false);
    }
  }

  indentlessSequenceEntry(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenBlockEntry) {
      const mark = tok.span.clone();
      this.skip();
      return this.indentlessSequenceEntryNodeWithEmptySpan(mark);
    }
    this.endBlockCollection();
    this.popState();
    return [new Event({ Kind: EventKind.EventSequenceEnd }), emptyRawSpan(tok.span.start), null];
  }

  indentlessSequenceEntryNode(): parseResult {
    // PORT: Go `*p.pendingEmptyScalarSpan` panics on nil; throw instead.
    if (this.pendingEmptyScalarSpan === null) {
      throw new Error("unreachable: indentlessSequenceEntryNode without pending empty scalar span");
    }
    const mark = this.pendingEmptyScalarSpan.clone();
    this.pendingEmptyScalarSpan = null;
    return this.indentlessSequenceEntryNodeWithEmptySpan(mark);
  }

  indentlessSequenceEntryNodeWithEmptySpan(mark: rawSpan): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    switch (tok.kind) {
      case tokenKind.tokenBlockEntry:
      case tokenKind.tokenKey:
      case tokenKind.tokenValue:
      case tokenKind.tokenBlockEnd:
        this.state = parserState.stateIndentlessSequenceEntry;
        return [emptyScalar(), mark, null];
      default:
        return this.deferParseNode(parserState.stateBlockNode, parserState.stateIndentlessSequenceEntry, true, false);
    }
  }

  blockSequenceEntry(_first: boolean): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    switch (tok.kind) {
      case tokenKind.tokenBlockEnd: {
        const mark = tok.span.clone();
        this.endBlockCollection();
        this.popState();
        this.skip();
        return [new Event({ Kind: EventKind.EventSequenceEnd }), mark, null];
      }
      case tokenKind.tokenBlockEntry: {
        const mark = tok.span.clone();
        this.skip();
        return this.blockSequenceEntryNodeWithEmptySpan(mark);
      }
      default:
        return parseErr(newScanError(tok.span.start, scanErrKind.scanErrExpectedBlockSequenceEntry));
    }
  }

  blockSequenceEntryNodeWithEmptySpan(mark: rawSpan): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenBlockEntry || tok.kind === tokenKind.tokenBlockEnd) {
      this.state = parserState.stateBlockSequenceEntry;
      return [emptyScalar(), mark, null];
    }
    return this.deferParseNode(parserState.stateBlockNode, parserState.stateBlockSequenceEntry, true, false);
  }

  flowSequenceEntryMappingKey(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenFlowEntry || tok.kind === tokenKind.tokenFlowSequenceEnd) {
      this.state = parserState.stateFlowSequenceEntryMappingValue;
      return [emptyScalar(), emptyRawSpan(tok.span.start), null];
    }
    return this.deferParseNode(
      parserState.stateFlowNode,
      parserState.stateFlowSequenceEntryMappingValue,
      false,
      false,
    );
  }

  flowSequenceEntryMappingValue(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenValue) {
      this.skip();
      return this.flowSequenceEntryMappingValueNode();
    }
    this.state = parserState.stateFlowSequenceEntryMappingEnd;
    return [emptyScalar(), emptyRawSpan(tok.span.start), null];
  }

  flowSequenceEntryMappingValueNode(): parseResult {
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    if (tok.kind === tokenKind.tokenFlowEntry || tok.kind === tokenKind.tokenFlowSequenceEnd) {
      this.state = parserState.stateFlowSequenceEntryMappingEnd;
      return [emptyScalar(), emptyRawSpan(tok.span.start), null];
    }
    return this.deferParseNode(
      parserState.stateFlowNode,
      parserState.stateFlowSequenceEntryMappingEnd,
      false,
      false,
    );
  }

  flowSequenceEntryMappingEnd(): parseResult {
    this.state = parserState.stateFlowSequenceEntry;
    const [tok, err] = this.peekToken();
    if (err !== null) {
      return parseErr(err);
    }
    return [new Event({ Kind: EventKind.EventMappingEnd }), emptyRawSpan(tok.span.start), null];
  }

  // PORT: Go `(*Tag, *scanError)`; exactly one side is non-nil.
  resolveTag(span: rawSpan, handle: BStr, suffix: BStr): [Tag, null] | [null, scanError] {
    const originalHandle = handle;
    if (handle === "!!") {
      let prefix = this.tags.get("!!");
      if (prefix === undefined) {
        prefix = "tag:yaml.org,2002:";
      }
      return [new Tag({ Handle: prefix, Suffix: suffix, OriginalHandle: originalHandle }), null];
    }
    if (handle === "" && suffix === "!") {
      return [new Tag({ Handle: "", Suffix: suffix, OriginalHandle: originalHandle }), null];
    }
    if (!validNamedHandleSpelling(handle)) {
      return [null, newScanError(span.start, scanErrKind.scanErrInvalidTagTerminator)];
    }
    const prefix = this.tags.get(handle);
    if (prefix !== undefined) {
      return [new Tag({ Handle: prefix, Suffix: suffix, OriginalHandle: originalHandle }), null];
    }
    if (handle.length >= 2 && handle.charCodeAt(0) === 0x21 && handle.charCodeAt(handle.length - 1) === 0x21) {
      return [null, newScanError(span.start, scanErrKind.scanErrUndeclaredTagHandle)];
    }
    return [new Tag({ Handle: handle, Suffix: suffix, OriginalHandle: originalHandle }), null];
  }
}

export function newParser(src: BStr, nativeDepth: number): parser {
  return new parser(src, nativeDepth);
}

interface bomLine {
  start: number;
  after: number;
  delta: number;
  known: boolean;
}

const BOM_BYTES: BStr = "\xEF\xBB\xBF";

// findBOMLines returns the lines of input (1-based, LF, CR and CRLF breaks)
// that start with U+FEFF, or null if there are none.
function findBOMLines(input: BStr): Map<number, bomLine> | null {
  if (!input.includes(BOM_BYTES)) {
    return null;
  }
  let out: Map<number, bomLine> | null = null;
  let line = 1;
  let start = 0;
  for (;;) {
    if (input.startsWith(BOM_BYTES, start)) {
      let after = start;
      while (input.startsWith(BOM_BYTES, after)) {
        after += BOM_BYTES.length;
      }
      if (out === null) {
        out = new Map<number, bomLine>();
      }
      out.set(line, { start, after, delta: 0, known: false });
    }
    let idx = -1;
    for (let i = start; i < input.length; i++) {
      const c = input.charCodeAt(i);
      if (c === 0x0a || c === 0x0d) {
        idx = i;
        break;
      }
    }
    if (idx < 0) {
      return out;
    }
    let next = idx + 1;
    if (input.charCodeAt(idx) === 0x0d && next < input.length && input.charCodeAt(next) === 0x0a) {
      next++;
    }
    line++;
    start = next;
  }
}

// utf8RuneCount counts UTF-8 scalar values in a valid UTF-8 byte string slice.
function utf8RuneCount(input: BStr, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if ((input.charCodeAt(i) & 0xc0) !== 0x80) {
      count++;
    }
  }
  return count;
}

// blockScalarEOFLineFeed reports whether the scanner appended a line feed
// that is not in the source to a block scalar ending at end of input.
function blockScalarEOFLineFeed(input: BStr, raw: rawSpan, value: BStr): boolean {
  if (input.length === 0 || value.length === 0 || value.charCodeAt(value.length - 1) !== 0x0a) {
    return false;
  }
  if (!raw.end.hasByteOffset || raw.end.byteOffset !== input.length || !raw.start.hasByteOffset) {
    return false;
  }
  const last = input.charCodeAt(input.length - 1);
  if (last === 0x0a || last === 0x0d) {
    return false;
  }
  let lineStart = 0;
  for (let i = input.length - 1; i >= 0; i--) {
    const c = input.charCodeAt(i);
    if (c === 0x0a || c === 0x0d) {
      lineStart = i + 1;
      break;
    }
  }
  for (let i = lineStart; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09) {
      return true;
    }
  }
  let breaks = 0;
  for (let i = raw.start.byteOffset; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c === 0x0a) {
      breaks++;
    } else if (c === 0x0d) {
      breaks++;
      if (i + 1 < input.length && input.charCodeAt(i + 1) === 0x0a) {
        i++;
      }
    }
  }
  if (breaks === 1 && value === "\n") {
    return true;
  }
  let restIdx = 0;
  while (restIdx < value.length && value.charCodeAt(restIdx) === 0x0a) {
    restIdx++;
  }
  if (restIdx === value.length) {
    return false;
  }
  let first = 0;
  for (let i = raw.start.byteOffset - 1; i >= 0; i--) {
    const c = input.charCodeAt(i);
    if (c === 0x0a || c === 0x0d) {
      first = i + 1;
      break;
    }
  }
  let inputLead = 0;
  while (first + inputLead < input.length && input.charCodeAt(first + inputLead) === 0x20) {
    inputLead++;
  }
  let restLead = 0;
  while (restIdx + restLead < value.length && value.charCodeAt(restIdx + restLead) === 0x20) {
    restLead++;
  }
  const n = inputLead - restLead;
  if (n < 0) {
    return false;
  }
  return input.length - lineStart > n;
}

// Engine wraps the YAML 1.2.2 event parser with original-byte coordinate
// translation and the bounded source-validation pass (spec §7.1, §7.2).
export class Engine {
  parser: parser;
  input: BStr;
  bom: number;
  maxDepth: number;
  nativeDepth: number;
  bomLines: Map<number, bomLine> | null;

  constructor(p: parser, input: BStr, bom: number, maxDepth: number, nativeDepth: number) {
    this.parser = p;
    this.input = input;
    this.bom = bom;
    this.maxDepth = maxDepth;
    this.nativeDepth = nativeDepth;
    this.bomLines = findBOMLines(input);
  }

  // SyntaxPass executes the bounded source-validation pass (spec §7.1 phase 4),
  // checking combined block and flow collection depth against MaxDepth in
  // yielded event/error order before node construction without consuming the
  // primary event iterator.
  SyntaxPass(): EngineError | null {
    const p = newParser(this.input, this.nativeDepth);
    let depth = 0;
    for (;;) {
      const [ev, raw, ok, sErr] = p.nextEvent();
      if (sErr !== null) {
        return this.scanErr(sErr);
      }
      if (!ok) {
        return null;
      }
      switch (ev.Kind) {
        case EventKind.EventScalar: {
          const err = this.checkTagIdentity(ev.Tag, raw);
          if (err !== null) {
            return err;
          }
          break;
        }
        case EventKind.EventSequenceStart:
        case EventKind.EventMappingStart: {
          depth++;
          if (depth > this.maxDepth) {
            const [start, err] = this.loc(raw.start);
            if (err !== null) {
              return err;
            }
            // PORT: Go uint64(e.maxDepth). maxDepth is a validated positive int, so the
            // number is passed unchanged.
            return newLimitError(LimitKind.LimitMaxDepth, this.maxDepth, start);
          }
          const err = this.checkTagIdentity(ev.Tag, raw);
          if (err !== null) {
            return err;
          }
          break;
        }
        case EventKind.EventSequenceEnd:
        case EventKind.EventMappingEnd:
          if (depth === 0) {
            return newInternalError("source depth underflow");
          }
          depth--;
          break;
        case EventKind.EventDocumentStart:
        case EventKind.EventDocumentEnd:
        case EventKind.EventStreamEnd:
          if (depth !== 0) {
            return newInternalError("unbalanced source document");
          }
          break;
      }
    }
  }

  // checkTagIdentity applies the §7.1 resolved-tag identity check to a node
  // event's tag. The non-specific "!" keeps its own resolution path.
  checkTagIdentity(t: Tag | null, raw: rawSpan): EngineError | null {
    if (t === null) {
      return null;
    }
    let at = raw.start;
    if (raw.tagStart !== null) {
      at = raw.tagStart;
    }
    if (t.Handle === "" && t.Suffix === "!") {
      // Only the bare "!" token is non-specific; a verbatim "!<!>" is a
      // specific tag whose identity is "!" alone (YAML 1.2.2 Example 6.25).
      // PORT: Go `strings.HasPrefix(e.input[at.byteOffset:], "!<")`. Go panics if
      // byteOffset > len(input); startsWith returns false. The offset always
      // points at the tag token inside input.
      if (!this.input.startsWith("!<", at.byteOffset)) {
        return null;
      }
    } else if (ValidResolvedTagIdentity(t.String())) {
      return null;
    }
    const [loc, err] = this.loc(at);
    if (err !== null) {
      return err;
    }
    const out = newSourceError(ErrorKind.ErrorKindSyntax, loc, InvalidTagIdentityMessage);
    out.Syntax = SyntaxKind.SyntaxInvalidGlobalTagCharacter;
    return out;
  }

  // Next yields the next parser Event and translated EventSpan. When the stream
  // is exhausted, ok is false and err is nil.
  Next(): [Event, EventSpan, boolean, EngineError | null] {
    const [ev, raw, ok, sErr] = this.parser.nextEvent();
    if (sErr !== null) {
      return [new Event(), new EventSpan(), false, this.scanErr(sErr)];
    }
    if (!ok) {
      return [new Event(), new EventSpan(), false, null];
    }
    const [span, err] = this.span(raw);
    if (err !== null) {
      return [new Event(), new EventSpan(), false, err];
    }
    if (
      ev.Kind === EventKind.EventScalar &&
      (ev.ScalarStyle === ScalarStyle.ScalarStyleLiteral || ev.ScalarStyle === ScalarStyle.ScalarStyleFolded) &&
      blockScalarEOFLineFeed(this.input, raw, ev.Value)
    ) {
      ev.Value = ev.Value.slice(0, ev.Value.length - 1);
    }
    return [ev, span, true, null];
  }

  loc(m: Marker): [Location, EngineError | null] {
    if (!m.hasByteOffset) {
      return [new Location(), newInternalError("parser emitted a marker without a byte offset on slice input")];
    }
    let column = m.col + 1;
    if (this.bomLines !== null) {
      const bl = this.bomLines.get(m.line);
      if (bl !== undefined && m.byteOffset >= bl.after) {
        if (!bl.known) {
          bl.delta = utf8RuneCount(this.input, bl.start, m.byteOffset) + 1 - column;
          bl.known = true;
        }
        column += bl.delta;
      }
    }
    return [
      new Location({
        ByteOffset: m.byteOffset + this.bom,
        Line: m.line,
        Column: column,
      }),
      null,
    ];
  }

  span(s: rawSpan): [EventSpan, EngineError | null] {
    const [start, err1] = this.loc(s.start);
    if (err1 !== null) {
      return [new EventSpan(), err1];
    }
    const [end, err2] = this.loc(s.end);
    if (err2 !== null) {
      return [new EventSpan(), err2];
    }
    let tagStart: Location | null = null;
    if (s.tagStart !== null) {
      const [ts, err3] = this.loc(s.tagStart);
      if (err3 !== null) {
        return [new EventSpan(), err3];
      }
      tagStart = ts;
    }
    return [
      new EventSpan({
        Span: new Span({ Start: start, End: end }),
        TagStart: tagStart,
        Indent: s.indent,
        HasIndent: s.hasIndent,
      }),
      null,
    ];
  }

  scanErr(err: scanError): EngineError {
    const [loc, locErr] = this.loc(err.mark);
    if (locErr !== null) {
      return locErr;
    }
    const detail = err.info();
    const syntax = (sk: SyntaxKind): EngineError => {
      const out = newSourceError(ErrorKind.ErrorKindSyntax, loc, `syntax error: ${detail}`);
      out.Syntax = sk;
      out.EngineDetail = detail;
      return out;
    };

    switch (err.kind) {
      case scanErrKind.scanErrUnknownAnchor: {
        const out = newSourceError(ErrorKind.ErrorKindUnknownAnchor, loc, "unknown anchor");
        out.EngineDetail = detail;
        return out;
      }
      case scanErrKind.scanErrUnsupportedYamlMajorVersion: {
        const out = newSourceError(ErrorKind.ErrorKindUnsupportedYamlVersion, loc, "unsupported YAML version");
        out.EngineDetail = detail;
        return out;
      }
      case scanErrKind.scanErrRecursionLimitExceeded: {
        // PORT: Go uint64(e.maxDepth); see SyntaxPass.
        const out = newLimitError(LimitKind.LimitMaxDepth, this.maxDepth, loc);
        out.EngineDetail = detail;
        return out;
      }
      case scanErrKind.scanErrInputOffsetsWithoutSlice:
        return newInternalError("parser input offsets had no backing slice");

      case scanErrKind.scanErrUnexpectedEofFlowSequence:
        return syntax(SyntaxKind.SyntaxUnexpectedEofFlowSequence);
      case scanErrKind.scanErrUnexpectedEofFlowMapping:
        return syntax(SyntaxKind.SyntaxUnexpectedEofFlowMapping);
      case scanErrKind.scanErrUnexpectedEofImplicitFlowMapping:
        return syntax(SyntaxKind.SyntaxUnexpectedEofImplicitFlowMapping);
      case scanErrKind.scanErrUnexpectedEofBlockSequence:
        return syntax(SyntaxKind.SyntaxUnexpectedEofBlockSequence);
      case scanErrKind.scanErrUnexpectedEofBlockMapping:
        return syntax(SyntaxKind.SyntaxUnexpectedEofBlockMapping);
      case scanErrKind.scanErrUnexpectedEof:
        return syntax(SyntaxKind.SyntaxUnexpectedEof);
      case scanErrKind.scanErrExpectedStreamStart:
        return syntax(SyntaxKind.SyntaxExpectedStreamStart);
      case scanErrKind.scanErrDuplicateVersionDirective:
        return syntax(SyntaxKind.SyntaxDuplicateVersionDirective);
      case scanErrKind.scanErrDuplicateTagDirective:
        return syntax(SyntaxKind.SyntaxDuplicateTagDirective);
      case scanErrKind.scanErrExpectedDocumentStart:
        return syntax(SyntaxKind.SyntaxExpectedDocumentStart);
      case scanErrKind.scanErrMissingDocumentEndBeforeDirective:
        return syntax(SyntaxKind.SyntaxMissingDocumentEndBeforeDirective);
      case scanErrKind.scanErrAnchorCountOverflow:
        return syntax(SyntaxKind.SyntaxAnchorCountOverflow);
      case scanErrKind.scanErrExpectedNodeContent:
        return syntax(SyntaxKind.SyntaxExpectedNodeContent);
      case scanErrKind.scanErrExpectedBlockMappingKey:
        return syntax(SyntaxKind.SyntaxExpectedBlockMappingKey);
      case scanErrKind.scanErrExpectedFlowMappingSeparator:
        return syntax(SyntaxKind.SyntaxExpectedFlowMappingSeparator);
      case scanErrKind.scanErrExpectedFlowSequenceSeparator:
        return syntax(SyntaxKind.SyntaxExpectedFlowSequenceSeparator);
      case scanErrKind.scanErrExpectedBlockSequenceEntry:
        return syntax(SyntaxKind.SyntaxExpectedBlockSequenceEntry);
      case scanErrKind.scanErrUndeclaredTagHandle:
        return syntax(SyntaxKind.SyntaxUndeclaredTagHandle);
      case scanErrKind.scanErrExpectedTagBang:
        return syntax(SyntaxKind.SyntaxExpectedTagBang);
      case scanErrKind.scanErrExpectedTagDirectiveBang:
        return syntax(SyntaxKind.SyntaxExpectedTagDirectiveBang);
      case scanErrKind.scanErrInvalidGlobalTagCharacter:
        return syntax(SyntaxKind.SyntaxInvalidGlobalTagCharacter);
      case scanErrKind.scanErrSimpleKeyExpected:
        return syntax(SyntaxKind.SyntaxSimpleKeyExpected);
      case scanErrKind.scanErrInvalidSimpleKey:
        return syntax(SyntaxKind.SyntaxInvalidSimpleKey);
      case scanErrKind.scanErrInvalidDocumentEnd:
        return syntax(SyntaxKind.SyntaxInvalidDocumentEnd);
      case scanErrKind.scanErrInvalidIndentation:
        return syntax(SyntaxKind.SyntaxInvalidIndentation);
      case scanErrKind.scanErrBomInsideDocument:
        return syntax(SyntaxKind.SyntaxBomInsideDocument);
      case scanErrKind.scanErrUnexpectedCharacter:
        return syntax(SyntaxKind.SyntaxUnexpectedCharacter);
      case scanErrKind.scanErrTabNotAllowed:
        return syntax(SyntaxKind.SyntaxTabNotAllowed);
      case scanErrKind.scanErrTabInBlockIndentation:
        return syntax(SyntaxKind.SyntaxTabInBlockIndentation);
      case scanErrKind.scanErrCommentInterceptedScalar:
        return syntax(SyntaxKind.SyntaxCommentInterceptedScalar);
      case scanErrKind.scanErrExpectedWhitespace:
        return syntax(SyntaxKind.SyntaxExpectedWhitespace);
      case scanErrKind.scanErrCommentNotSeparated:
        return syntax(SyntaxKind.SyntaxCommentNotSeparated);
      case scanErrKind.scanErrInvalidDirectiveTerminator:
        return syntax(SyntaxKind.SyntaxInvalidDirectiveTerminator);
      case scanErrKind.scanErrMissingYamlVersionSeparator:
        return syntax(SyntaxKind.SyntaxMissingYamlVersionSeparator);
      case scanErrKind.scanErrMissingDirectiveName:
        return syntax(SyntaxKind.SyntaxMissingDirectiveName);
      case scanErrKind.scanErrInvalidDirectiveName:
        return syntax(SyntaxKind.SyntaxInvalidDirectiveName);
      case scanErrKind.scanErrDirectiveByteLimitExceeded:
        return syntax(SyntaxKind.SyntaxDirectiveByteLimitExceeded);
      case scanErrKind.scanErrTooManyReservedDirectiveParams:
        return syntax(SyntaxKind.SyntaxTooManyReservedDirectiveParams);
      case scanErrKind.scanErrYamlVersionTooLong:
        return syntax(SyntaxKind.SyntaxYamlVersionTooLong);
      case scanErrKind.scanErrMissingYamlVersion:
        return syntax(SyntaxKind.SyntaxMissingYamlVersion);
      case scanErrKind.scanErrInvalidTagDirectiveTerminator:
        return syntax(SyntaxKind.SyntaxInvalidTagDirectiveTerminator);
      case scanErrKind.scanErrInvalidTagTerminator:
        return syntax(SyntaxKind.SyntaxInvalidTagTerminator);
      case scanErrKind.scanErrMissingTagUri:
        return syntax(SyntaxKind.SyntaxMissingTagUri);
      case scanErrKind.scanErrUnclosedVerbatimTag:
        return syntax(SyntaxKind.SyntaxUnclosedVerbatimTag);
      case scanErrKind.scanErrInvalidTagEscape:
        return syntax(SyntaxKind.SyntaxInvalidTagEscape);
      case scanErrKind.scanErrInvalidTagUtf8LeadingByte:
        return syntax(SyntaxKind.SyntaxInvalidTagUtf8LeadingByte);
      case scanErrKind.scanErrInvalidTagUtf8TrailingByte:
        return syntax(SyntaxKind.SyntaxInvalidTagUtf8TrailingByte);
      case scanErrKind.scanErrInvalidTagUtf8:
        return syntax(SyntaxKind.SyntaxInvalidTagUtf8);
      case scanErrKind.scanErrMissingAnchorOrAliasName:
        return syntax(SyntaxKind.SyntaxMissingAnchorOrAliasName);
      case scanErrKind.scanErrMisplacedFlowCollectionEnd:
        return syntax(SyntaxKind.SyntaxMisplacedFlowCollectionEnd);
      case scanErrKind.scanErrMismatchedFlowCollectionEnd:
        return syntax(SyntaxKind.SyntaxMismatchedFlowCollectionEnd);
      case scanErrKind.scanErrUnclosedFlowCollection:
        return syntax(SyntaxKind.SyntaxUnclosedFlowCollection);
      case scanErrKind.scanErrBlockEntryInFlowCollection:
        return syntax(SyntaxKind.SyntaxBlockEntryInFlowCollection);
      case scanErrKind.scanErrBlockSequenceEntryNotAllowed:
        return syntax(SyntaxKind.SyntaxBlockSequenceEntryNotAllowed);
      case scanErrKind.scanErrInvalidBlockEntryWhitespace:
        return syntax(SyntaxKind.SyntaxInvalidBlockEntryWhitespace);
      case scanErrKind.scanErrZeroBlockScalarIndent:
        return syntax(SyntaxKind.SyntaxZeroBlockScalarIndent);
      case scanErrKind.scanErrInvalidBlockScalarHeader:
        return syntax(SyntaxKind.SyntaxInvalidBlockScalarHeader);
      case scanErrKind.scanErrTabAtBlockScalarStart:
        return syntax(SyntaxKind.SyntaxTabAtBlockScalarStart);
      case scanErrKind.scanErrInvalidBlockScalarIndent:
        return syntax(SyntaxKind.SyntaxInvalidBlockScalarIndent);
      case scanErrKind.scanErrDocumentIndicatorInQuotedScalar:
        return syntax(SyntaxKind.SyntaxDocumentIndicatorInQuotedScalar);
      case scanErrKind.scanErrUnclosedQuotedScalar:
        return syntax(SyntaxKind.SyntaxUnclosedQuotedScalar);
      case scanErrKind.scanErrTabInIndentation:
        return syntax(SyntaxKind.SyntaxTabInIndentation);
      case scanErrKind.scanErrInvalidQuotedScalarIndent:
        return syntax(SyntaxKind.SyntaxInvalidQuotedScalarIndent);
      case scanErrKind.scanErrInvalidTrailingSingleQuotedScalar:
        return syntax(SyntaxKind.SyntaxInvalidTrailingSingleQuotedScalar);
      case scanErrKind.scanErrInvalidTrailingDoubleQuotedScalar:
        return syntax(SyntaxKind.SyntaxInvalidTrailingDoubleQuotedScalar);
      case scanErrKind.scanErrUnknownQuotedScalarEscape:
        return syntax(SyntaxKind.SyntaxUnknownQuotedScalarEscape);
      case scanErrKind.scanErrInvalidQuotedScalarHexEscape:
        return syntax(SyntaxKind.SyntaxInvalidQuotedScalarHexEscape);
      case scanErrKind.scanErrInvalidLowSurrogateHexEscape:
        return syntax(SyntaxKind.SyntaxInvalidLowSurrogateHexEscape);
      case scanErrKind.scanErrInvalidLowSurrogate:
        return syntax(SyntaxKind.SyntaxInvalidLowSurrogate);
      case scanErrKind.scanErrMissingLowSurrogate:
        return syntax(SyntaxKind.SyntaxMissingLowSurrogate);
      case scanErrKind.scanErrUnpairedLowSurrogate:
        return syntax(SyntaxKind.SyntaxUnpairedLowSurrogate);
      case scanErrKind.scanErrInvalidUnicodeEscape:
        return syntax(SyntaxKind.SyntaxInvalidUnicodeEscape);
      case scanErrKind.scanErrInvalidFlowScalarIndent:
        return syntax(SyntaxKind.SyntaxInvalidFlowScalarIndent);
      case scanErrKind.scanErrPlainScalarStartsWithDashFlowIndicator:
        return syntax(SyntaxKind.SyntaxPlainScalarStartsWithDashFlowIndicator);
      case scanErrKind.scanErrTabInPlainScalar:
        return syntax(SyntaxKind.SyntaxTabInPlainScalar);
      case scanErrKind.scanErrUnexpectedEndOfPlainScalar:
        return syntax(SyntaxKind.SyntaxUnexpectedEndOfPlainScalar);
      case scanErrKind.scanErrMappingKeyNotAllowed:
        return syntax(SyntaxKind.SyntaxMappingKeyNotAllowed);
      case scanErrKind.scanErrFlowMappingValueAdjacentCollection:
        return syntax(SyntaxKind.SyntaxFlowMappingValueAdjacentCollection);
      case scanErrKind.scanErrInvalidMappingValueWhitespace:
        return syntax(SyntaxKind.SyntaxInvalidMappingValueWhitespace);
      case scanErrKind.scanErrInvalidColonPlacement:
        return syntax(SyntaxKind.SyntaxInvalidColonPlacement);
      case scanErrKind.scanErrMappingValueNotAllowed:
        return syntax(SyntaxKind.SyntaxMappingValueNotAllowed);
      default:
        return newInternalError("unclassified parser error kind");
    }
  }
}

// New constructs an Engine over a BOM-stripped UTF-8 string and its BOM byte
// length (0 or 3).
export function New(input: BStr, bom: number, opts: Options): Engine {
  const nativeDepth = opts.Limits.MaxDepth + simpleKeyMaxLookahead + 2;
  return new Engine(newParser(input, nativeDepth), input, bom, opts.Limits.MaxDepth, nativeDepth);
}

// InvalidTagIdentityMessage is the diagnostic for a resolved tag identity that
// is neither a local tag nor a global tag URI (spec §4.4, §7.1).
export const InvalidTagIdentityMessage: BStr =
  "syntax error: resolved tag is neither a local tag nor a global tag URI";

// validNamedHandleSpelling reports whether a tag handle is primary "!",
// secondary "!!", or a named handle "!" + [0-9A-Za-z-]+ + "!" (YAML 1.2.2
// productions [38], [92]). The scanner's word class also admits '_', which
// is not an ns-word-char.
export function validNamedHandleSpelling(handle: BStr): boolean {
  if (
    handle === "!" ||
    handle === "!!" ||
    handle.length < 3 ||
    handle.charCodeAt(0) !== 0x21 ||
    handle.charCodeAt(handle.length - 1) !== 0x21
  ) {
    return true;
  }
  for (let i = 1; i < handle.length - 1; i++) {
    const c = handle.charCodeAt(i);
    if (
      !(
        (c >= 0x30 && c <= 0x39) || // '0'..'9'
        (c >= 0x61 && c <= 0x7a) || // 'a'..'z'
        (c >= 0x41 && c <= 0x5a) || // 'A'..'Z'
        c === 0x2d // '-'
      )
    ) {
      return false;
    }
  }
  return true;
}

// ValidResolvedTagIdentity reports whether a resolved, percent-decoded tag
// identity other than the non-specific "!" is a local tag ("!" plus at least
// one character) or starts with an RFC 3986 §3.1 scheme followed by ':'
// (YAML 1.2.2 §6.9.1). Core Schema URIs satisfy the scheme rule.
export function ValidResolvedTagIdentity(uri: BStr): boolean {
  if (uri.startsWith("!")) {
    return uri.length >= 2;
  }
  // PORT: strings.IndexByte(uri, ':') -> indexOf(":") on the byte string.
  const idx = uri.indexOf(":");
  if (idx <= 0) {
    return false;
  }
  const c0 = uri.charCodeAt(0);
  if (!((c0 >= 0x41 && c0 <= 0x5a) || (c0 >= 0x61 && c0 <= 0x7a))) {
    return false;
  }
  for (let i = 1; i < idx; i++) {
    const b = uri.charCodeAt(i);
    if (
      !(
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a) ||
        (b >= 0x30 && b <= 0x39) ||
        b === 0x2b || // '+'
        b === 0x2d || // '-'
        b === 0x2e // '.'
      )
    ) {
      return false;
    }
  }
  return true;
}
