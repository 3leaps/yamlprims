// SPDX-License-Identifier: MIT OR Apache-2.0
// Direct TypeScript port of yaml/ijson.go (strict RFC 7493 I-JSON projection, spec-v1.5 §11.6).

import type {
  ErrorDetail,
  ErrorKind,
  ErrorSite,
  LimitKind,
  Node,
  Options,
  Related,
  YamlprimsError,
} from "../index.js";
import { NODE_OVERHEAD, utf8ByteLength } from "./budget.js";

const MAX_SAFE_IJSON_BIGINT = 9_007_199_254_740_991n;
const MIN_SAFE_IJSON_BIGINT = -9_007_199_254_740_991n;

export interface IjsonHost {
  makeError(init: {
    kind: ErrorKind;
    detail: ErrorDetail;
    site: ErrorSite;
    related?: Related[];
    message: string;
  }): YamlprimsError;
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

function isUnicodeNoncharacter(cp: number): boolean {
  return (cp >= 0xfdd0 && cp <= 0xfdef) || ((cp & 0xfffe) === 0xfffe && cp <= 0x10ffff);
}

function containsNoncharacter(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00);
        if (isUnicodeNoncharacter(cp)) {
          return true;
        }
        i++;
        continue;
      }
    }
    if (isUnicodeNoncharacter(c)) {
      return true;
    }
  }
  return false;
}

// RFC 8785 §3.2.2.3 (ECMAScript Number::toString); -0.0 formats as "0".
function formatIjsonFloat(f: number): string {
  if (f === 0) {
    return "0";
  }
  return String(f);
}

function nodeSite(n: Node): ErrorSite {
  if (n.span !== null) {
    return { source: n.span.start };
  }
  return { notSource: { lastKnown: null } };
}

function nodeOriginRelated(n: Node): Related[] {
  if (n.via === null) {
    return [];
  }
  if (n.via.kind === "alias") {
    return [{ role: "alias_use", span: n.via.alias }];
  }
  return [{ role: "merge_directive", span: n.via.merge }];
}

class IjsonOutBuf {
  private readonly chunks: string[] = [];
  private bytes = 0;
  private readonly maxBytes: number;
  private readonly host: IjsonHost;

  constructor(maxBytes: number, host: IjsonHost) {
    this.maxBytes = maxBytes;
    this.host = host;
  }

  pushAscii(s: string): void {
    const next = this.bytes + s.length;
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

  pushJsonString(s: string): void {
    const escaped = JSON.stringify(s);
    const len = utf8ByteLength(escaped);
    const next = this.bytes + len;
    if (next > this.maxBytes) {
      throw this.host.makeError({
        kind: "output_limit_exceeded",
        detail: { configured: this.maxBytes },
        site: { notSource: { lastKnown: null } },
        message: `max_output_bytes (${this.maxBytes}) exceeded`,
      });
    }
    this.chunks.push(escaped);
    this.bytes = next;
  }

  finish(): string {
    return this.chunks.join("");
  }
}

export function encodeIjsonNative(root: Node, opts: Options, host: IjsonHost): string {
  type Frame =
    | { kind: "node"; node: Node; depth: number; isKey: boolean }
    | { kind: "literal"; text: string }
    | { kind: "seq"; items: readonly Node[]; idx: number; depth: number }
    | { kind: "map"; entries: ReadonlyArray<readonly [Node, Node]>; idx: number; depth: number };

  const out = new IjsonOutBuf(opts.limits.maxOutputBytes, host);
  let nodesSeen = 0;
  const stack: Frame[] = [{ kind: "node", node: root, depth: 0, isKey: false }];

  const nodeSimpleErr = (n: Node, kind: ErrorKind, message: string): YamlprimsError =>
    host.makeError({
      kind,
      detail: {},
      site: nodeSite(n),
      related: nodeOriginRelated(n),
      message,
    });

  const nodeLimitErr = (n: Node, limit: LimitKind, configured: number, message: string): YamlprimsError =>
    host.makeError({
      kind: "limit_exceeded",
      detail: { limit, configured },
      site: nodeSite(n),
      related: nodeOriginRelated(n),
      message,
    });

  const nodeTypeErr = (n: Node, expected: string, found: string, message: string): YamlprimsError =>
    host.makeError({
      kind: "type",
      detail: { expected, found },
      site: nodeSite(n),
      related: nodeOriginRelated(n),
      message,
    });

  const nodeInvalidUtf8Err = (n: Node): YamlprimsError =>
    host.makeError({
      kind: "invalid_utf8",
      detail: { invalid_len: null },
      site: nodeSite(n),
      related: nodeOriginRelated(n),
      message: "string is not valid UTF-8",
    });

  while (stack.length > 0) {
    const f = stack.pop()!;
    switch (f.kind) {
      case "literal":
        out.pushAscii(f.text);
        break;

      case "seq":
        if (f.idx >= f.items.length) {
          out.pushAscii("]");
        } else {
          if (f.idx > 0) {
            out.pushAscii(",");
          }
          stack.push({ kind: "seq", items: f.items, idx: f.idx + 1, depth: f.depth });
          stack.push({ kind: "node", node: f.items[f.idx]!, depth: f.depth, isKey: false });
        }
        break;

      case "map":
        if (f.idx >= f.entries.length) {
          out.pushAscii("}");
        } else {
          if (f.idx > 0) {
            out.pushAscii(",");
          }
          const entry = f.entries[f.idx]!;
          stack.push({ kind: "map", entries: f.entries, idx: f.idx + 1, depth: f.depth });
          stack.push({ kind: "node", node: entry[1], depth: f.depth, isKey: false });
          stack.push({ kind: "literal", text: ":" });
          stack.push({ kind: "node", node: entry[0], depth: f.depth, isKey: true });
        }
        break;

      case "node": {
        const n = f.node;
        nodesSeen++;
        if (nodesSeen > opts.limits.maxNodes) {
          throw nodeLimitErr(n, "max_nodes", opts.limits.maxNodes, "I-JSON node count exceeds max_nodes");
        }
        if (n.kind === "tagged") {
          const site: ErrorSite = n.tagStart !== null ? { source: n.tagStart } : nodeSite(n);
          throw host.makeError({
            kind: "unknown_tag",
            detail: {},
            site,
            related: nodeOriginRelated(n),
            message: "tagged values are rejected in RFC 7493 I-JSON projection",
          });
        }
        if (f.isKey) {
          if (n.kind !== "string") {
            throw nodeTypeErr(
              n,
              "I-JSON string key",
              "non_string_key",
              "mapping key must be a String in RFC 7493 I-JSON projection",
            );
          }
          if (hasUnpairedSurrogate(n.value)) {
            throw nodeInvalidUtf8Err(n);
          }
          const keyWeight = NODE_OVERHEAD + BigInt(utf8ByteLength(n.value));
          if (keyWeight > BigInt(opts.limits.maxKeyBytes)) {
            throw nodeLimitErr(n, "max_key_bytes", opts.limits.maxKeyBytes, "mapping key exceeds max_key_bytes");
          }
        }

        switch (n.kind) {
          case "null":
            out.pushAscii("null");
            break;
          case "bool":
            out.pushAscii(n.value ? "true" : "false");
            break;
          case "int":
            if (n.value < MIN_SAFE_IJSON_BIGINT || n.value > MAX_SAFE_IJSON_BIGINT) {
              throw nodeSimpleErr(
                n,
                "integer_out_of_range",
                "integer exceeds RFC 7493 I-JSON safe range ±(2^53 - 1)",
              );
            }
            out.pushAscii(n.value.toString());
            break;
          case "float":
            if (!Number.isFinite(n.value)) {
              throw nodeSimpleErr(
                n,
                "float_out_of_range",
                "non-finite float cannot be represented in RFC 7493 I-JSON",
              );
            }
            out.pushAscii(formatIjsonFloat(n.value));
            break;
          case "string": {
            const s = n.value;
            if (hasUnpairedSurrogate(s)) {
              throw nodeInvalidUtf8Err(n);
            }
            if (utf8ByteLength(s) > opts.limits.maxScalarBytes) {
              throw nodeLimitErr(n, "max_scalar_bytes", opts.limits.maxScalarBytes, "string exceeds max_scalar_bytes");
            }
            if (containsNoncharacter(s)) {
              throw nodeTypeErr(
                n,
                "RFC 7493 I-JSON string",
                "noncharacter",
                "string contains a Unicode noncharacter prohibited by RFC 7493",
              );
            }
            out.pushJsonString(s);
            break;
          }
          case "sequence":
            if (f.depth + 1 > opts.limits.maxDepth) {
              throw nodeLimitErr(n, "max_depth", opts.limits.maxDepth, "sequence nesting exceeds max_depth");
            }
            out.pushAscii("[");
            stack.push({ kind: "seq", items: n.items, idx: 0, depth: f.depth + 1 });
            break;
          case "mapping":
            if (f.depth + 1 > opts.limits.maxDepth) {
              throw nodeLimitErr(n, "max_depth", opts.limits.maxDepth, "mapping nesting exceeds max_depth");
            }
            if (n.entries.length > opts.limits.maxMappingEntries) {
              throw nodeLimitErr(
                n,
                "max_mapping_entries",
                opts.limits.maxMappingEntries,
                "mapping exceeds max_mapping_entries",
              );
            }
            out.pushAscii("{");
            stack.push({ kind: "map", entries: n.entries, idx: 0, depth: f.depth + 1 });
            break;
        }
        break;
      }
    }
  }
  return out.finish();
}
