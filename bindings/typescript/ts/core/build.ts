// SPDX-License-Identifier: MIT OR Apache-2.0
// Direct TypeScript port of yaml/build.go (iterative builder, anchors, merges, budgets, spans).

import type { BStr } from "../engine/char_traits.js";
import {
  DefaultOptions as defaultEngineOptions,
  ErrorKind as EngineErrorKind,
  EventSpan,
  GateBytes,
  LimitKind_FieldName,
  Location as EngineLocation,
  ScanLocation,
  SiteKind,
  Span as EngineSpan,
  SyntaxKind_AsStr,
  type EngineError,
} from "../engine/marker.js";
import { Engine, Event, EventKind, New as newEngine } from "../engine/parser.js";
import { ScalarStyle, StructureStyle } from "../engine/token.js";
import type {
  Document,
  ErrorDetail,
  ErrorKind,
  ErrorSite,
  LimitKind,
  Location,
  Node,
  Options,
  PathSegment,
  Related,
  RelatedRole,
  Span,
  Tag,
  Via,
  YamlprimsError,
} from "../index.js";
import { Budget, ENTRY_OVERHEAD, NODE_OVERHEAD, metrics, tagBytes, utf8ByteLength } from "./budget.js";
import {
  TagClassKind,
  YAML_NAMESPACE_PREFIX,
  bstrToString,
  classifyEngineTag,
  resolveScalarValue,
  type TagClass,
} from "./resolve.js";

export interface KeyMap {
  contains(key: Node): boolean;
  insert(key: Node): Node | null; // returns existing key on duplicate, or null on success
}

export interface BuildHost {
  makeError(init: {
    kind: ErrorKind;
    detail: ErrorDetail;
    site: ErrorSite;
    related?: Related[];
    path?: PathSegment[];
    message: string;
    engineDetail?: string;
  }): YamlprimsError;
  floatToBits(f: number): string;
  containsNan(node: Node): boolean;
  createKeyMap(): KeyMap;
  createUtf16Lookup(bytes: Uint8Array, limitByteOffset?: number): (byteOffset: number) => number;
}

export interface LintHook {
  classifyUntaggedPlain(raw: string): number;
  recordScalar(
    docIndex: number,
    path: readonly PathSegment[],
    hazard: number,
    raw: string,
    node: Node,
    span: Span,
    charge: (count: bigint, weight: bigint) => YamlprimsError | null,
  ): YamlprimsError | null;
  recordMergeKey(
    docIndex: number,
    path: readonly PathSegment[],
    span: Span,
    charge: (count: bigint, weight: bigint) => YamlprimsError | null,
  ): YamlprimsError | null;
}

function locsEqual(a: Location, b: Location): boolean {
  return a.byteOffset === b.byteOffset && a.line === b.line && a.column === b.column;
}

function spansEqual(a: Span, b: Span): boolean {
  return locsEqual(a.start, b.start) && locsEqual(a.end, b.end);
}

// Iterative deep clone of a Node (stack-safe on deeply nested trees).
export function cloneNode(root: Node, stripMetadata = false): Node {
  type Frame =
    | { op: "visit"; src: Node }
    | { op: "finishSeq"; src: Node; count: number }
    | { op: "finishMap"; src: Node; count: number }
    | { op: "finishTagged"; src: Node };

  const stack: Frame[] = [{ op: "visit", src: root }];
  const out: Node[] = [];

  const meta = (src: Node) =>
    stripMetadata
      ? { span: null, via: null, tagStart: null }
      : {
          span: src.span !== null ? { start: { ...src.span.start }, end: { ...src.span.end } } : null,
          via:
            src.via === null
              ? null
              : src.via.kind === "alias"
                ? {
                    kind: "alias" as const,
                    alias: { start: { ...src.via.alias.start }, end: { ...src.via.alias.end } },
                    useSite: { start: { ...src.via.useSite.start }, end: { ...src.via.useSite.end } },
                  }
                : {
                    kind: "merge" as const,
                    merge: { start: { ...src.via.merge.start }, end: { ...src.via.merge.end } },
                    directive: { start: { ...src.via.directive.start }, end: { ...src.via.directive.end } },
                  },
          tagStart: src.tagStart !== null ? { ...src.tagStart } : null,
        };

  while (stack.length > 0) {
    const f = stack.pop()!;
    switch (f.op) {
      case "visit": {
        const n = f.src;
        switch (n.kind) {
          case "null":
            out.push({ kind: "null", ...meta(n) });
            break;
          case "bool":
            out.push({ kind: "bool", value: n.value, ...meta(n) });
            break;
          case "int":
            out.push({ kind: "int", value: n.value, ...meta(n) });
            break;
          case "float":
            out.push({ kind: "float", value: n.value, bits: n.bits, ...meta(n) });
            break;
          case "string":
            out.push({ kind: "string", value: n.value, ...meta(n) });
            break;
          case "tagged":
            stack.push({ op: "finishTagged", src: n });
            stack.push({ op: "visit", src: n.value });
            break;
          case "sequence":
            stack.push({ op: "finishSeq", src: n, count: n.items.length });
            for (let i = n.items.length - 1; i >= 0; i--) {
              stack.push({ op: "visit", src: n.items[i]! });
            }
            break;
          case "mapping":
            stack.push({ op: "finishMap", src: n, count: n.entries.length });
            for (let i = n.entries.length - 1; i >= 0; i--) {
              const pair = n.entries[i]!;
              stack.push({ op: "visit", src: pair[1] });
              stack.push({ op: "visit", src: pair[0] });
            }
            break;
        }
        break;
      }
      case "finishTagged": {
        const inner = out.pop()!;
        const src = f.src as Extract<Node, { kind: "tagged" }>;
        out.push({
          kind: "tagged",
          tag: { uri: src.tag.uri, handle: src.tag.handle, suffix: src.tag.suffix },
          value: inner,
          ...meta(src),
        });
        break;
      }
      case "finishSeq": {
        const start = out.length - f.count;
        const items = out.slice(start);
        out.length = start;
        out.push({ kind: "sequence", items, ...meta(f.src) });
        break;
      }
      case "finishMap": {
        const start = out.length - f.count * 2;
        const entries: Array<[Node, Node]> = [];
        for (let i = start; i < out.length; i += 2) {
          entries.push([out[i]!, out[i + 1]!]);
        }
        out.length = start;
        out.push({ kind: "mapping", entries, ...meta(f.src) });
        break;
      }
    }
  }
  return out[0]!;
}

function positionSpan(n: Node): Span | null {
  if (n.via !== null) {
    return n.via.kind === "alias" ? n.via.alias : n.via.merge;
  }
  return n.span;
}

function aliasUse(n: Node): Span | null {
  if (n.via !== null && n.via.kind === "alias") {
    return n.via.alias;
  }
  return null;
}

function isCollection(n: Node): boolean {
  return n.kind === "sequence" || n.kind === "mapping";
}

function placeEmptyRoot(root: Node, at: Location): void {
  if (root.span === null) {
    return;
  }
  const old = root.span;
  const innerCollection = root.kind === "tagged" && isCollection(root.value);
  if (!locsEqual(old.start, old.end) || root.via !== null || isCollection(root) || innerCollection) {
    return;
  }
  const newSpan: Span = { start: at, end: at };
  root.span = newSpan;
  if (root.kind === "tagged" && root.value.span !== null && spansEqual(root.value.span, old)) {
    root.value.span = { start: at, end: at };
  }
}

interface Built {
  node: Node;
  count: bigint;
  weight: bigint;
  height: number;
  mergeDirective: boolean;
  lintHazard: number;
  lintRaw: string;
}

interface MergeDirectiveSlot {
  slot: number;
  dspan: Span;
  source: Node;
}

interface PendingKey {
  node: Node;
  count: bigint;
  weight: bigint;
  height: number;
  keyEnd: Location;
  kspan: Span;
  keyUse: Span | null;
  isDirective: boolean;
}

const enum OpenKind {
  Seq = 0,
  Map = 1,
}

interface OpenFrame {
  kind: OpenKind;
  seqItems: Node[];
  mapEntries: Array<[Node, Node]>;
  mapKeys: KeyMap | null;
  directive: MergeDirectiveSlot | null;
  pending: PendingKey | null;

  anchor: number;
  tagClass: TagClass;
  flow: boolean;
  span: Span;
  tagStart: Location | null;
  count: bigint;
  weight: bigint;
  height: number;
  lastStart: Location;
  lastEnd: Location;
  floor: Location;
}

interface Anchored {
  node: Node;
  count: bigint;
  weight: bigint;
  height: number;
}

class NativeLoader {
  private readonly rawBytes: Uint8Array;
  private readonly input: BStr;
  private readonly bom: number;
  private readonly opts: Options;
  private readonly host: BuildHost;
  private readonly utf16At: (byteOffset: number) => number;
  private readonly eng: Engine;
  private readonly budget: Budget;
  private readonly anchors = new Map<number, Anchored>();
  private readonly openAnchors = new Set<number>();
  private readonly path: PathSegment[] = [];
  private readonly lint: LintHook | null;
  private docIndex = 0;

  private hasPeeked = false;
  private peekedEv: Event | null = null;
  private peekedSpan: EventSpan | null = null;

  constructor(
    rawBytes: Uint8Array,
    body: BStr,
    bom: number,
    opts: Options,
    host: BuildHost,
    utf16At: (byteOffset: number) => number,
    lint: LintHook | null,
  ) {
    this.rawBytes = rawBytes;
    this.input = body;
    this.bom = bom;
    this.opts = opts;
    this.host = host;
    this.utf16At = utf16At;
    this.lint = lint;

    const eOpts = defaultEngineOptions();
    eOpts.Limits.MaxInputBytes = opts.limits.maxInputBytes;
    eOpts.Limits.MaxDepth = opts.limits.maxDepth;
    this.eng = newEngine(body, bom, eOpts);
    this.budget = new Budget(opts.limits);
  }

  private fromEngineLoc(l: EngineLocation): Location {
    return {
      byteOffset: l.ByteOffset,
      utf16Offset: this.utf16At(l.ByteOffset),
      line: l.Line,
      column: l.Column,
    };
  }

  private fromEngineSpan(s: EngineSpan): Span {
    return {
      start: this.fromEngineLoc(s.Start),
      end: this.fromEngineLoc(s.End),
    };
  }

  private fromEngineError(ee: EngineError): YamlprimsError {
    const loc = this.fromEngineLoc(ee.Site.Location);
    switch (ee.Kind) {
      case EngineErrorKind.ErrorKindInvalidUtf8:
        return this.host.makeError({
          kind: "invalid_utf8",
          detail: { invalid_len: ee.InvalidUtf8Len },
          site: { source: loc },
          message: bstrToString(ee.Message) || "invalid UTF-8",
        });
      case EngineErrorKind.ErrorKindSyntax: {
        const sk = bstrToString(SyntaxKind_AsStr(ee.Syntax));
        return this.host.makeError({
          kind: "syntax",
          detail: { syntax_kind: sk },
          site: { source: loc },
          message: bstrToString(ee.Message),
        });
      }
      case EngineErrorKind.ErrorKindUnsupportedYamlVersion:
        return this.host.makeError({
          kind: "unsupported_yaml_version",
          detail: {},
          site: { source: loc },
          message: bstrToString(ee.Message),
        });
      case EngineErrorKind.ErrorKindLimitExceeded: {
        const fieldName = bstrToString(LimitKind_FieldName(ee.Limit)) as LimitKind;
        return this.host.makeError({
          kind: "limit_exceeded",
          detail: { limit: fieldName, configured: ee.Configured },
          site: { source: loc },
          message: `${fieldName} (${ee.Configured}) exceeded`,
        });
      }
      case EngineErrorKind.ErrorKindInvalidOptions:
        return this.host.makeError({
          kind: "invalid_options",
          detail: {},
          site: { notSource: { lastKnown: null } },
          message: bstrToString(ee.Message),
        });
      case EngineErrorKind.ErrorKindUnknownAnchor:
        return this.host.makeError({
          kind: "unknown_anchor",
          detail: {},
          site: { source: loc },
          message: bstrToString(ee.Message),
        });
      default: {
        const lastKnown = ee.Site.LastKnown !== null ? this.fromEngineLoc(ee.Site.LastKnown) : null;
        return this.host.makeError({
          kind: "internal",
          detail: {},
          site: { notSource: { lastKnown } },
          message: bstrToString(ee.Message) || "internal error",
        });
      }
    }
  }

  private utf8RuneCount(start: number, end: number): number {
    let count = 0;
    for (let i = start; i < end; i++) {
      if ((this.input.charCodeAt(i) & 0xc0) !== 0x80) {
        count++;
      }
    }
    return count;
  }

  private trimBreaks(end: Location, floor: Location): Location {
    const floorIdx = floor.byteOffset - this.bom;
    let j = end.byteOffset - this.bom;
    let line = end.line;
    while (j > floorIdx && (this.input.charCodeAt(j - 1) === 0x0a || this.input.charCodeAt(j - 1) === 0x0d)) {
      if (this.input.charCodeAt(j - 1) === 0x0a && j - 1 > floorIdx && this.input.charCodeAt(j - 2) === 0x0d) {
        j -= 2;
      } else {
        j--;
      }
      line--;
    }
    if (j === end.byteOffset - this.bom) {
      return end;
    }
    let lineStart = 0;
    for (let i = j - 1; i >= 0; i--) {
      const c = this.input.charCodeAt(i);
      if (c === 0x0a || c === 0x0d) {
        lineStart = i + 1;
        break;
      }
    }
    const byteOffset = j + this.bom;
    return {
      byteOffset,
      utf16Offset: this.utf16At(byteOffset),
      line,
      column: this.utf8RuneCount(lineStart, j) + 1,
    };
  }

  private skipIndentation(at: Location, floor: Location): Location {
    const j = at.byteOffset - this.bom;
    const floorIdx = floor.byteOffset - this.bom;
    let k = j;
    while (k > floorIdx && this.input.charCodeAt(k - 1) === 0x20) {
      k--;
    }
    if (
      k === j ||
      k === floorIdx ||
      (this.input.charCodeAt(k - 1) !== 0x0a && this.input.charCodeAt(k - 1) !== 0x0d)
    ) {
      return at;
    }
    const byteOffset = k + this.bom;
    return {
      byteOffset,
      utf16Offset: this.utf16At(byteOffset),
      line: at.line,
      column: 1,
    };
  }

  private blockScalarEnd(span: Span): Location {
    const s = span.start.byteOffset - this.bom;
    const e = span.end.byteOffset - this.bom;
    let k = e;
    while (k > s) {
      const c = this.input.charCodeAt(k - 1);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        k--;
      } else {
        break;
      }
    }
    while (k < e) {
      const c = this.input.charCodeAt(k);
      if (c !== 0x0a && c !== 0x0d) {
        k++;
      } else {
        break;
      }
    }
    if (k === e) {
      return span.end;
    }
    let line = span.start.line;
    let column = span.start.column;
    for (let i = s; i < k; ) {
      const b = this.input.charCodeAt(i);
      if (b === 0x0a) {
        line++;
        column = 1;
        i++;
        continue;
      }
      if (b === 0x0d) {
        if (i + 1 < k && this.input.charCodeAt(i + 1) === 0x0a) {
          i += 2;
        } else {
          i++;
        }
        line++;
        column = 1;
        continue;
      }
      if (b < 0x80) {
        i += 1;
      } else if ((b & 0xe0) === 0xc0) {
        i += 2;
      } else if ((b & 0xf0) === 0xe0) {
        i += 3;
      } else {
        i += 4;
      }
      column++;
    }
    const byteOffset = k + this.bom;
    return {
      byteOffset,
      utf16Offset: this.utf16At(byteOffset),
      line,
      column,
    };
  }

  private settleEmpty(n: Node, floor: Location): void {
    if (n.span === null) {
      return;
    }
    const s = n.span;
    if (!locsEqual(s.start, s.end) || n.via !== null || s.start.byteOffset <= floor.byteOffset) {
      return;
    }
    if (isCollection(n) || (n.kind === "tagged" && isCollection(n.value))) {
      return;
    }
    const at = this.trimBreaks(this.skipIndentation(s.start, floor), floor);
    if (locsEqual(at, s.start)) {
      return;
    }
    n.span = { start: at, end: at };
    if (n.kind === "tagged" && n.value.span !== null && spansEqual(n.value.span, s)) {
      n.value.span = { start: at, end: at };
    }
  }

  private next(): [Event, EventSpan] {
    if (this.hasPeeked) {
      this.hasPeeked = false;
      return [this.peekedEv!, this.peekedSpan!];
    }
    const [ev, span, ok, ee] = this.eng.Next();
    if (ee !== null) {
      throw this.fromEngineError(ee);
    }
    if (!ok) {
      throw this.errInternal("event stream ended early");
    }
    return [ev, span];
  }

  private peek(): [Event, EventSpan] {
    if (!this.hasPeeked) {
      const [ev, span] = this.next();
      this.peekedEv = ev;
      this.peekedSpan = span;
      this.hasPeeked = true;
    }
    return [this.peekedEv!, this.peekedSpan!];
  }

  private eof(span: EventSpan): Location {
    const end = this.fromEngineLoc(span.Span.End);
    if (end.byteOffset < this.input.length + this.bom) {
      return this.fromEngineLoc(ScanLocation(this.rawBytes.subarray(this.bom), this.bom));
    }
    return end;
  }

  private clonePath(): PathSegment[] {
    return this.path.slice();
  }

  private errInternal(msg: string): YamlprimsError {
    return this.host.makeError({
      kind: "internal",
      detail: {},
      site: { notSource: { lastKnown: null } },
      message: msg,
    });
  }

  private errAt(kind: ErrorKind, at: Location, msg: string, related?: Related[]): YamlprimsError {
    return this.host.makeError({
      kind,
      detail: {},
      site: { source: at },
      related: related ?? [],
      path: this.clonePath(),
      message: msg,
    });
  }

  private errLimitAt(limit: LimitKind, configured: number, at: Location, related?: Related[]): YamlprimsError {
    return this.host.makeError({
      kind: "limit_exceeded",
      detail: { limit, configured },
      site: { source: at },
      related: related ?? [],
      path: this.clonePath(),
      message: `${limit} (${configured}) exceeded`,
    });
  }

  private withRelated(err: YamlprimsError, role: RelatedRole, span: Span): YamlprimsError {
    err.related.push({ role, span });
    return err;
  }

  private withAliasUse(err: YamlprimsError, useSite: Span | null): YamlprimsError {
    if (useSite !== null) {
      err.related.push({ role: "alias_use", span: useSite });
    }
    return err;
  }

  private charge(count: bigint, weight: bigint, at: Location, expanded: boolean): void {
    const [kind, configured, ok] = this.budget.charge(count, weight, expanded);
    if (!ok) {
      throw this.errLimitAt(kind, configured, at);
    }
  }

  loadStream(single: boolean, allowEmptySingle: boolean): Document[] {
    const maxDocs = single ? 1 : this.opts.limits.maxDocuments;
    const synErr = this.eng.SyntaxPass();
    if (synErr !== null) {
      throw this.fromEngineError(synErr);
    }
    const [startEv] = this.next();
    if (startEv.Kind !== EventKind.EventStreamStart) {
      throw this.errInternal("missing stream start");
    }
    const docs: Document[] = [];
    for (;;) {
      const [ev, evSpan] = this.next();
      switch (ev.Kind) {
        case EventKind.EventStreamEnd: {
          if (docs.length === 0 && single) {
            const end = this.eof(evSpan);
            if (!allowEmptySingle) {
              throw this.host.makeError({
                kind: "type",
                detail: { expected: "single YAML document", found: "empty_stream" },
                site: { source: end },
                message: "empty YAML stream has no document",
              });
            }
            docs.push({
              yamlVersion: null,
              explicitStart: false,
              root: { kind: "null", span: { start: end, end }, via: null, tagStart: null },
            });
          }
          return docs;
        }
        case EventKind.EventDocumentStart: {
          const at = this.fromEngineLoc(evSpan.Span.Start);
          if (docs.length >= maxDocs) {
            if (single) {
              throw this.host.makeError({
                kind: "multiple_documents",
                detail: {},
                site: { source: at },
                message: "more than one document",
              });
            }
            throw this.host.makeError({
              kind: "limit_exceeded",
              detail: { limit: "max_documents", configured: maxDocs },
              site: { source: at },
              message: `max_documents (${maxDocs}) exceeded`,
            });
          }
          if (ev.Version !== null && ev.Version.Major !== 1) {
            throw this.host.makeError({
              kind: "unsupported_yaml_version",
              detail: {},
              site: { source: at },
              message: "unsupported YAML version",
            });
          }
          this.docIndex = docs.length;
          this.anchors.clear();
          this.openAnchors.clear();
          const rootBuilt = this.node(0);
          const root = rootBuilt.node;
          const [endEv, endSpan] = this.next();
          if (endEv.Kind !== EventKind.EventDocumentEnd) {
            throw this.errInternal("missing document end");
          }
          let endMarker: Location | null = null;
          if (endSpan.Span.Start.ByteOffset < endSpan.Span.End.ByteOffset) {
            endMarker = this.fromEngineLoc(endSpan.Span.Start);
          }
          if (ev.Explicit) {
            let boundary: Location;
            if (endMarker !== null) {
              boundary = endMarker;
            } else {
              const [pEv, pSpan] = this.peek();
              if (pEv.Kind === EventKind.EventStreamEnd) {
                boundary = this.eof(pSpan);
              } else {
                boundary = this.fromEngineLoc(pSpan.Span.Start);
              }
            }
            placeEmptyRoot(root, boundary);
          }
          const ver: [number, number] | null =
            ev.Version !== null ? [ev.Version.Major, ev.Version.Minor] : null;
          docs.push({
            yamlVersion: ver,
            explicitStart: ev.Explicit,
            root,
          });
          break;
        }
        default:
          throw this.errInternal("unexpected event between documents");
      }
    }
  }

  private node(base: number): Built {
    const stack: OpenFrame[] = [];
    let curBuilt: Built | null = null;
    for (;;) {
      if (curBuilt !== null) {
        const b = curBuilt;
        curBuilt = null;
        if (stack.length === 0) {
          return b;
        }
        this.accept(stack[stack.length - 1]!, b);
      }
      if (stack.length > 0) {
        const top = stack[stack.length - 1]!;
        let ends = false;
        if (top.kind === OpenKind.Seq) {
          const [pEv] = this.peek();
          ends = pEv.Kind === EventKind.EventSequenceEnd;
        } else if (top.pending === null) {
          const [pEv] = this.peek();
          ends = pEv.Kind === EventKind.EventMappingEnd;
        }
        if (ends) {
          const o = stack.pop()!;
          curBuilt = this.close(o);
          continue;
        }
        if (top.kind === OpenKind.Seq) {
          this.path.push({ index: top.seqItems.length });
        }
      }
      const inMapKey =
        stack.length > 0 &&
        stack[stack.length - 1]!.kind === OpenKind.Map &&
        stack[stack.length - 1]!.pending === null;
      const st = this.start(base + stack.length, inMapKey);
      if (st.isOpen) {
        stack.push(st.open);
      } else {
        curBuilt = st.leaf;
      }
    }
  }

  private start(depth: number, inMapKey: boolean): { isOpen: true; open: OpenFrame } | { isOpen: false; leaf: Built } {
    const [ev, gspan] = this.next();
    const span = this.fromEngineSpan(gspan.Span);
    if (
      ev.Kind === EventKind.EventScalar &&
      (ev.ScalarStyle === ScalarStyle.ScalarStyleLiteral || ev.ScalarStyle === ScalarStyle.ScalarStyleFolded)
    ) {
      span.end = this.blockScalarEnd(span);
    }
    const tagStart: Location | null = gspan.TagStart !== null ? this.fromEngineLoc(gspan.TagStart) : null;
    const seq = ev.Kind === EventKind.EventSequenceStart;

    switch (ev.Kind) {
      case EventKind.EventScalar: {
        const rawBytesLen = ev.Value.length;
        if (rawBytesLen > this.opts.limits.maxScalarBytes) {
          throw this.errLimitAt("max_scalar_bytes", this.opts.limits.maxScalarBytes, span.start);
        }
        const text = bstrToString(ev.Value);
        const style = ev.ScalarStyle;
        const anchor = ev.AnchorID;
        const tagClass = classifyEngineTag(ev.Tag);
        const tagLoc = tagStart ?? span.start;
        if (tagClass.kind === TagClassKind.Other && this.opts.unknownTags === "reject") {
          throw this.errAt("unknown_tag", tagLoc, "unknown tag");
        }
        let mergeDirective = false;
        if (tagClass.kind === TagClassKind.None) {
          mergeDirective = style === ScalarStyle.ScalarStylePlain && text === "<<";
        } else if (tagClass.kind === TagClassKind.Merge) {
          mergeDirective = text === "<<";
        }
        const mergeTaggedOther = tagClass.kind === TagClassKind.Merge && text !== "<<";
        const [resolved, ek] = resolveScalarValue(text, style, tagClass);
        if (ek !== null || resolved === null) {
          throw this.errAt(ek ?? "internal", tagLoc, `cannot resolve scalar: ${ek ?? "internal"}`);
        }

        const innerMeta = { span, via: null as Via | null, tagStart: null as Location | null };
        let innerNode: Node;
        let stringBytes = 0n;
        switch (resolved.value.kind) {
          case "null":
            innerNode = { kind: "null", ...innerMeta };
            break;
          case "bool":
            innerNode = { kind: "bool", value: resolved.value.value, ...innerMeta };
            break;
          case "int":
            innerNode = { kind: "int", value: resolved.value.value, ...innerMeta };
            break;
          case "float":
            innerNode = {
              kind: "float",
              value: resolved.value.value,
              bits: this.host.floatToBits(resolved.value.value),
              ...innerMeta,
            };
            break;
          case "string":
            stringBytes = BigInt(utf8ByteLength(resolved.value.value));
            innerNode = { kind: "string", value: resolved.value.value, ...innerMeta };
            break;
        }

        let node: Node;
        let tBytes = 0n;
        let nodes = 1n;
        if (!resolved.isTagged) {
          node = innerNode;
        } else {
          const tag = resolved.tag!;
          tBytes = tagBytes(tag) + NODE_OVERHEAD;
          nodes = 2n;
          node = {
            kind: "tagged",
            tag,
            value: innerNode,
            span: { start: { ...span.start }, end: { ...span.end } },
            via: null,
            tagStart: null,
          };
        }
        const weight = NODE_OVERHEAD + stringBytes + tBytes;
        this.charge(nodes, weight, span.start, false);
        if (tagStart !== null) {
          node.tagStart = tagStart;
        }
        const b: Built = {
          node,
          count: nodes,
          weight,
          height: 0,
          mergeDirective,
          lintHazard: 0,
          lintRaw: "",
        };
        if (mergeTaggedOther) {
          b.mergeDirective = false;
          b.node.tagStart = tagLoc;
        }
        this.register(anchor, b);

        const untaggedPlain = style === ScalarStyle.ScalarStylePlain && tagClass.kind === TagClassKind.None;
        if (this.lint !== null && untaggedPlain && !(inMapKey && b.mergeDirective)) {
          const h = this.lint.classifyUntaggedPlain(text);
          if (h !== 0) {
            if (inMapKey) {
              b.lintHazard = h;
              b.lintRaw = text;
            } else {
              const lerr = this.lint.recordScalar(this.docIndex, this.path, h, text, b.node, span, (c, w) => {
                const [kind, configured, ok] = this.budget.charge(c, w, false);
                return ok ? null : this.errLimitAt(kind, configured, span.start);
              });
              if (lerr !== null) {
                throw lerr;
              }
            }
          }
        }
        return { isOpen: false, leaf: b };
      }

      case EventKind.EventAlias: {
        const id = ev.AnchorID;
        const [lkind, configured, ok] = this.budget.alias();
        if (!ok) {
          throw this.errLimitAt(lkind, configured, span.start);
        }
        if (this.openAnchors.has(id)) {
          throw this.errAt("recursive_alias", span.start, "alias refers to an enclosing node");
        }
        const a = this.anchors.get(id);
        if (a === undefined) {
          throw this.errAt("unknown_anchor", span.start, "unknown anchor");
        }
        if (depth + a.height > this.opts.limits.maxDepth) {
          const defSpan = a.node.span ?? span;
          throw this.withRelated(
            this.errLimitAt("max_depth", this.opts.limits.maxDepth, span.start),
            "anchor_definition",
            defSpan,
          );
        }
        this.charge(a.count, a.weight, span.start, true);
        const cloned = cloneNode(a.node);
        cloned.via = { kind: "alias", alias: span, useSite: span };
        return {
          isOpen: false,
          leaf: {
            node: cloned,
            count: a.count,
            weight: a.weight,
            height: a.height,
            mergeDirective: false,
            lintHazard: 0,
            lintRaw: "",
          },
        };
      }

      case EventKind.EventSequenceStart:
      case EventKind.EventMappingStart: {
        if (depth + 1 > this.opts.limits.maxDepth) {
          throw this.errLimitAt("max_depth", this.opts.limits.maxDepth, span.start);
        }
        const anchor = ev.AnchorID;
        if (anchor !== 0) {
          this.openAnchors.add(anchor);
        }
        const tagClass = classifyEngineTag(ev.Tag);
        const kindName = seq ? "seq" : "map";
        const tagLoc = tagStart ?? span.start;
        const [wrapCount, wrapWeight] = this.collectionTag(tagClass, kindName, tagLoc);
        const count = 1n + wrapCount;
        const weight = NODE_OVERHEAD + wrapWeight;
        this.charge(count, weight, span.start, false);
        return {
          isOpen: true,
          open: {
            kind: seq ? OpenKind.Seq : OpenKind.Map,
            seqItems: [],
            mapEntries: [],
            mapKeys: seq ? null : this.host.createKeyMap(),
            directive: null,
            pending: null,
            anchor,
            tagClass,
            flow: ev.StructureStyle === StructureStyle.StructureStyleFlow,
            span,
            tagStart,
            count,
            weight,
            height: 0,
            lastStart: span.start,
            lastEnd: span.end,
            floor: span.start,
          },
        };
      }

      default:
        throw this.errInternal("unexpected event in node position");
    }
  }

  private accept(o: OpenFrame, b: Built): void {
    if (o.kind === OpenKind.Seq) {
      if (this.path.length > 0) {
        this.path.pop();
      }
      this.settleEmpty(b.node, o.floor);
      const ps = positionSpan(b.node);
      if (ps !== null) {
        o.lastStart = ps.start;
        o.lastEnd = ps.end;
        o.floor = ps.end;
      }
      o.count += b.count;
      o.weight += b.weight;
      if (b.height > o.height) {
        o.height = b.height;
      }
      o.seqItems.push(b.node);
      return;
    }

    // OpenKind.Map
    if (o.pending === null) {
      const k = b;
      this.settleEmpty(k.node, o.floor);
      const ps = positionSpan(k.node);
      const keyEnd = ps !== null ? ps.end : o.floor;
      const kspan = k.node.span ?? o.span;
      const keyUse = aliasUse(k.node);
      if (k.weight > BigInt(this.opts.limits.maxKeyBytes)) {
        throw this.withAliasUse(
          this.errLimitAt("max_key_bytes", this.opts.limits.maxKeyBytes, kspan.start),
          keyUse,
        );
      }
      if (this.host.containsNan(k.node)) {
        throw this.withAliasUse(this.errAt("invalid_key", kspan.start, "NaN inside a mapping key"), keyUse);
      }
      if (
        !k.mergeDirective &&
        k.node.kind === "tagged" &&
        k.node.tag.uri === YAML_NAMESPACE_PREFIX + "merge"
      ) {
        const at = k.node.tagStart ?? kspan.start;
        throw this.withAliasUse(
          this.errAt("tag_value_mismatch", at, "!!merge key must be <<"),
          keyUse,
        );
      }
      const isDirective = k.mergeDirective;
      if (this.lint !== null) {
        const lintCharge = (c: bigint, w: bigint): YamlprimsError | null => {
          const [kind, configured, ok] = this.budget.charge(c, w, false);
          return ok ? null : this.errLimitAt(kind, configured, kspan.start);
        };
        if (isDirective) {
          const lerr = this.lint.recordMergeKey(this.docIndex, this.path, kspan, lintCharge);
          if (lerr !== null) {
            throw lerr;
          }
        } else if (k.lintHazard !== 0) {
          const lerr = this.lint.recordScalar(this.docIndex, this.path, k.lintHazard, k.lintRaw, k.node, kspan, lintCharge);
          if (lerr !== null) {
            throw lerr;
          }
        }
      } else if (isDirective && this.opts.mergeKeys === "reject") {
        throw this.withAliasUse(
          this.errAt("merge_rejected", kspan.start, "merge keys are rejected (merge_keys = Reject)"),
          keyUse,
        );
      }
      let keyNode = k.node;
      if (isDirective) {
        keyNode = {
          kind: "string",
          value: "<<",
          span: k.node.span,
          via: k.node.via,
          tagStart: k.node.tagStart,
        };
      }
      this.path.push({ key: cloneNode(keyNode, true) });
      o.pending = {
        node: keyNode,
        count: k.count,
        weight: k.weight,
        height: k.height,
        keyEnd,
        kspan,
        keyUse,
        isDirective,
      };
      return;
    }

    // Mapping value
    const k = o.pending;
    o.pending = null;
    const v = b;
    if (this.path.length > 0) {
      this.path.pop();
    }
    this.settleEmpty(v.node, k.keyEnd);
    const ps = positionSpan(v.node);
    if (ps !== null) {
      o.lastStart = ps.start;
      o.lastEnd = ps.end;
      o.floor = ps.end;
    }
    this.charge(0n, ENTRY_OVERHEAD, k.kspan.start, false);
    if (k.isDirective && this.opts.mergeKeys === "apply") {
      if (o.directive !== null) {
        throw this.withAliasUse(
          this.withRelated(
            this.errAt("duplicate_key", k.kspan.start, "second merge directive in one mapping"),
            "first_definition",
            o.directive.dspan,
          ),
          k.keyUse,
        );
      }
      o.directive = {
        slot: o.mapEntries.length,
        dspan: k.kspan,
        source: v.node,
      };
      return;
    }
    o.count += k.count + v.count;
    o.weight += k.weight + v.weight + ENTRY_OVERHEAD;
    if (k.height > o.height) {
      o.height = k.height;
    }
    if (v.height > o.height) {
      o.height = v.height;
    }
    if (o.mapEntries.length >= this.opts.limits.maxMappingEntries) {
      throw this.withAliasUse(
        this.errLimitAt("max_mapping_entries", this.opts.limits.maxMappingEntries, k.kspan.start),
        k.keyUse,
      );
    }
    const existing = o.mapKeys!.insert(k.node);
    if (existing !== null) {
      const e = this.withAliasUse(this.errAt("duplicate_key", k.kspan.start, "duplicate mapping key"), k.keyUse);
      if (existing.span !== null) {
        this.withRelated(e, "first_definition", existing.span);
      }
      throw e;
    }
    o.mapEntries.push([k.node, v.node]);
  }

  private close(o: OpenFrame): Built {
    const [, endSpan] = this.next();
    const end = o.flow ? this.fromEngineLoc(endSpan.Span.End) : this.trimBreaks(o.lastEnd, o.lastStart);
    const full: Span = { start: o.span.start, end };
    let count = o.count;
    let weight = o.weight;
    let height = o.height;

    let innerNode: Node;
    if (o.kind === OpenKind.Seq) {
      innerNode = {
        kind: "sequence",
        items: o.seqItems,
        span: full,
        via: null,
        tagStart: null,
      };
    } else {
      let entries = o.mapEntries;
      if (o.directive !== null) {
        const [merged, addCount, addWeight, addHeight] = this.applyMerge(
          entries,
          o.mapKeys!,
          o.directive.slot,
          o.directive.dspan,
          o.directive.source,
        );
        entries = merged;
        count += addCount;
        weight += addWeight;
        if (addHeight > height) {
          height = addHeight;
        }
      }
      innerNode = {
        kind: "mapping",
        entries,
        span: full,
        via: null,
        tagStart: null,
      };
    }

    let node: Node = innerNode;
    if (o.tagClass.kind === TagClassKind.Other && o.tagClass.other !== null) {
      node = {
        kind: "tagged",
        tag: o.tagClass.other,
        value: innerNode,
        span: { start: { ...full.start }, end: { ...full.end } },
        via: null,
        tagStart: null,
      };
    }
    if (o.tagStart !== null) {
      node.tagStart = o.tagStart;
    }

    const b: Built = {
      node,
      count,
      weight,
      height: height + 1,
      mergeDirective: false,
      lintHazard: 0,
      lintRaw: "",
    };
    if (o.anchor !== 0) {
      this.openAnchors.delete(o.anchor);
    }
    this.register(o.anchor, b);
    return b;
  }

  private register(anchor: number, b: Built): void {
    if (anchor === 0) {
      return;
    }
    const at: Location =
      b.node.span !== null ? b.node.span.start : { byteOffset: 0, utf16Offset: 0, line: 1, column: 1 };
    this.charge(0n, b.weight, at, false);
    this.anchors.set(anchor, {
      node: cloneNode(b.node),
      count: b.count,
      weight: b.weight,
      height: b.height,
    });
  }

  private collectionTag(tagClass: TagClass, kind: "seq" | "map", at: Location): [bigint, bigint] {
    switch (tagClass.kind) {
      case TagClassKind.None:
      case TagClassKind.NonSpecific:
        return [0n, 0n];
      case TagClassKind.Core:
        if (tagClass.coreName === kind) {
          return [0n, 0n];
        }
        throw this.errAt("tag_kind_mismatch", at, "core tag does not match node kind");
      case TagClassKind.Merge:
        throw this.errAt("tag_kind_mismatch", at, "!!merge on a collection");
      case TagClassKind.Other:
        if (this.opts.unknownTags === "reject") {
          throw this.errAt("unknown_tag", at, "unknown tag");
        }
        return [1n, NODE_OVERHEAD + tagBytes(tagClass.other!)];
    }
  }

  private applyMerge(
    explicit: Array<[Node, Node]>,
    explicitKeys: KeyMap,
    slot: number,
    dspan: Span,
    source: Node,
  ): [Array<[Node, Node]>, bigint, bigint, number] {
    const srcSpan = source.span ?? dspan;
    const srcUse = aliasUse(source);
    const sources: Array<Array<[Node, Node]>> = [];
    if (source.kind === "mapping") {
      sources.push(source.entries);
    } else if (source.kind === "sequence") {
      for (const it of source.items) {
        if (it.kind === "mapping") {
          sources.push(it.entries);
        } else {
          const at = it.span !== null ? it.span.start : srcSpan.start;
          const e = this.errAt("merge_source", at, "merge source must be a mapping");
          this.withAliasUse(e, aliasUse(it));
          this.withAliasUse(e, srcUse);
          this.withRelated(e, "merge_directive", dspan);
          throw e;
        }
      }
    } else {
      const e = this.errAt("merge_source", srcSpan.start, "merge source must be a mapping or a sequence of mappings");
      this.withAliasUse(e, srcUse);
      this.withRelated(e, "merge_directive", dspan);
      throw e;
    }

    const merged: Array<[Node, Node]> = [];
    const mergedKeys = this.host.createKeyMap();
    const capacity = Math.max(0, this.opts.limits.maxMappingEntries - explicit.length);
    let count = 0n;
    let weight = 0n;
    let height = 0;

    for (const entries of sources) {
      for (const [k0, v0] of entries) {
        if (explicitKeys.contains(k0) || mergedKeys.contains(k0)) {
          continue;
        }
        if (merged.length >= capacity) {
          throw this.withRelated(
            this.errLimitAt("max_mapping_entries", this.opts.limits.maxMappingEntries, dspan.start),
            "merge_directive",
            dspan,
          );
        }
        const [kc, kw, kh] = metrics(k0);
        const [vc, vw, vh] = metrics(v0);
        try {
          this.charge(kc + vc, kw + vw + ENTRY_OVERHEAD, dspan.start, true);
        } catch (err) {
          throw this.withRelated(err as YamlprimsError, "merge_directive", dspan);
        }
        count += kc + vc;
        weight += kw + vw + ENTRY_OVERHEAD;
        if (kh > height) {
          height = kh;
        }
        if (vh > height) {
          height = vh;
        }
        const via: Via = { kind: "merge", merge: dspan, directive: dspan };
        const k = cloneNode(k0);
        k.via = via;
        const v = cloneNode(v0);
        v.via = via;
        if (mergedKeys.insert(k) !== null) {
          throw this.errInternal("merge dup");
        }
        merged.push([k, v]);
      }
    }

    if (slot > explicit.length) {
      throw this.errInternal("merge slot");
    }
    const out: Array<[Node, Node]> = [];
    for (let i = 0; i < slot; i++) {
      out.push(explicit[i]!);
    }
    for (const entry of merged) {
      out.push(entry);
    }
    for (let i = slot; i < explicit.length; i++) {
      out.push(explicit[i]!);
    }
    return [out, count, weight, height];
  }
}

export function loadStreamNative(
  bytes: Uint8Array,
  opts: Options,
  single: boolean,
  allowEmptySingle: boolean,
  host: BuildHost,
  lint: LintHook | null = null,
): Document[] {
  const eOpts = defaultEngineOptions();
  eOpts.Limits.MaxInputBytes = opts.limits.maxInputBytes;
  eOpts.Limits.MaxDepth = opts.limits.maxDepth;
  const [body, bom, gerr] = GateBytes(bytes, eOpts);
  if (gerr !== null) {
    const limitByte =
      gerr.Kind === EngineErrorKind.ErrorKindInvalidUtf8 ? gerr.Site.Location.ByteOffset : undefined;
    const utf16At = host.createUtf16Lookup(bytes, limitByte);
    const loc: Location = {
      byteOffset: gerr.Site.Location.ByteOffset,
      utf16Offset: gerr.Site.Kind === SiteKind.SiteSource ? utf16At(gerr.Site.Location.ByteOffset) : 0,
      line: gerr.Site.Location.Line,
      column: gerr.Site.Location.Column,
    };
    if (gerr.Kind === EngineErrorKind.ErrorKindInvalidUtf8) {
      throw host.makeError({
        kind: "invalid_utf8",
        detail: { invalid_len: gerr.InvalidUtf8Len },
        site: { source: loc },
        message: "invalid UTF-8",
      });
    }
    if (gerr.Kind === EngineErrorKind.ErrorKindLimitExceeded) {
      const fieldName = bstrToString(LimitKind_FieldName(gerr.Limit)) as LimitKind;
      throw host.makeError({
        kind: "limit_exceeded",
        detail: { limit: fieldName, configured: gerr.Configured },
        site: { source: loc },
        message: `${fieldName} (${gerr.Configured}) exceeded`,
      });
    }
    throw host.makeError({
      kind: "internal",
      detail: {},
      site: { notSource: { lastKnown: null } },
      message: bstrToString(gerr.Message) || "internal gate error",
    });
  }
  const utf16At = host.createUtf16Lookup(bytes);
  const loader = new NativeLoader(bytes, body, bom, opts, host, utf16At, lint);
  return loader.loadStream(single, allowEmptySingle);
}
