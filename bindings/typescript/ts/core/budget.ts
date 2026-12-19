// SPDX-License-Identifier: MIT OR Apache-2.0
// Direct TypeScript port of yaml/budget.go (spec-v1.4 §6 logical weight budgets).

import type { LimitKind, Limits, Node, Tag } from "../index.js";

export const NODE_OVERHEAD = 64n;
export const ENTRY_OVERHEAD = 24n;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(s: string): number {
  let ascii = true;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) {
    return s.length;
  }
  return utf8Encoder.encode(s).byteLength;
}

export function tagBytes(t: Tag): bigint {
  return BigInt(utf8ByteLength(t.uri)) + BigInt(utf8ByteLength(t.handle)) + BigInt(utf8ByteLength(t.suffix));
}

export class Budget {
  readonly limits: Limits;
  nodes = 0n;
  expanded = 0n;
  owned = 0n;
  aliasEvents = 0n;

  constructor(limits: Limits) {
    this.limits = limits;
  }

  charge(count: bigint, weight: bigint, expanded: boolean): [LimitKind, number, boolean] {
    const nextNodes = this.nodes + count;
    if (nextNodes > BigInt(this.limits.maxNodes)) {
      return ["max_nodes", this.limits.maxNodes, false];
    }
    if (expanded) {
      const nextExpanded = this.expanded + count;
      if (nextExpanded > BigInt(this.limits.maxExpandedNodes)) {
        return ["max_expanded_nodes", this.limits.maxExpandedNodes, false];
      }
      this.expanded = nextExpanded;
    }
    const nextOwned = this.owned + weight;
    if (nextOwned > BigInt(this.limits.maxOwnedBytes)) {
      return ["max_owned_bytes", this.limits.maxOwnedBytes, false];
    }
    this.nodes = nextNodes;
    this.owned = nextOwned;
    return ["max_nodes", 0, true];
  }

  alias(): [LimitKind, number, boolean] {
    const next = this.aliasEvents + 1n;
    if (next > BigInt(this.limits.maxAliasEvents)) {
      return ["max_alias_events", this.limits.maxAliasEvents, false];
    }
    this.aliasEvents = next;
    return ["max_alias_events", 0, true];
  }
}

// metrics computes [nodeCount, logicalWeight, collectionHeight] iteratively per spec-v1.4 §6.
export function metrics(root: Node): [bigint, bigint, number] {
  type Step =
    | { collection: false; node: Node }
    | { collection: true; childHeights: number };

  let count = 0n;
  let weight = 0n;
  const heights: number[] = [];
  const stack: Step[] = [{ collection: false, node: root }];

  while (stack.length > 0) {
    const s = stack.pop()!;
    if (s.collection) {
      const start = heights.length - s.childHeights;
      let maxChild = 0;
      for (let i = start; i < heights.length; i++) {
        const h = heights[i]!;
        if (h > maxChild) {
          maxChild = h;
        }
      }
      heights.length = start;
      heights.push(1 + maxChild);
      continue;
    }
    const n = s.node;
    count += 1n;
    weight += NODE_OVERHEAD;
    switch (n.kind) {
      case "null":
      case "bool":
      case "int":
      case "float":
        heights.push(0);
        break;
      case "string":
        weight += BigInt(utf8ByteLength(n.value));
        heights.push(0);
        break;
      case "tagged":
        weight += tagBytes(n.tag);
        stack.push({ collection: false, node: n.value });
        break;
      case "sequence": {
        const items = n.items;
        stack.push({ collection: true, childHeights: items.length });
        for (let i = items.length - 1; i >= 0; i--) {
          stack.push({ collection: false, node: items[i]! });
        }
        break;
      }
      case "mapping": {
        const entries = n.entries;
        weight += BigInt(entries.length) * ENTRY_OVERHEAD;
        stack.push({ collection: true, childHeights: entries.length * 2 });
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i]!;
          stack.push({ collection: false, node: entry[1] });
          stack.push({ collection: false, node: entry[0] });
        }
        break;
      }
    }
  }

  return [count, weight, heights.length > 0 ? heights[heights.length - 1]! : 0];
}
