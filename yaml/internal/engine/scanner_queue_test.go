package engine

import (
	"fmt"
	"strings"
	"testing"
)

func TestScannerQueueHeadReuseAndSimpleKeys(t *testing.T) {
	// Exercise repeated pops, front-slack simple-key insertions (pos == 0),
	// mid-queue insertions (anchor/tag before simple key: pos > 0), and
	// popped-slot zeroing across hundreds of keys.
	var sb strings.Builder
	for i := 0; i < 200; i++ {
		if i%5 == 0 {
			fmt.Fprintf(&sb, "&a%d !custom%d key_%03d: \"val_%03d\"\n", i, i, i, i)
		} else {
			fmt.Fprintf(&sb, "key_%03d:\n  nested_%03d: %d\n  list_%03d: [a, b, {k1: v1, k2: v2}]\n", i, i, i, i)
		}
	}
	src := sb.String()
	s := newScanner(src, 128)
	count := 0
	for {
		tok, ok, err := s.nextQueuedToken()
		if err != nil {
			t.Fatalf("unexpected scan error at token %d: %v", count, err)
		}
		if !ok {
			break
		}
		count++
		// Every slot strictly below s.tokenHead must be zeroed so no references linger.
		for idx := 0; idx < s.tokenHead; idx++ {
			z := s.tokens[idx]
			if z.kind != tokenNoToken || z.text1 != "" || z.text2 != "" || z.params != nil || z.prefixGap != nil {
				t.Fatalf("unzeroed popped slot %d (tokenHead=%d): %+v", idx, s.tokenHead, z)
			}
		}
		if tok.kind == tokenStreamEnd {
			break
		}
	}
	if count < 1000 {
		t.Fatalf("expected >1000 tokens, got %d", count)
	}

	// Cross-check full parser event stream succeeds cleanly.
	eng := New(src, 0, DefaultOptions())
	if err := eng.SyntaxPass(); err != nil {
		t.Fatalf("SyntaxPass failed: %v", err)
	}
}

func TestScannerQueueCompactionWithDelayedSimpleKey(t *testing.T) {
	// Force > tokenQueueCompactThreshold (32) queued tokens inside a flow collection
	// while exercising simple-key insertions at non-zero logical offsets.
	var sb strings.Builder
	sb.WriteString("[")
	for i := 0; i < 80; i++ {
		if i > 0 {
			sb.WriteString(", ")
		}
		fmt.Fprintf(&sb, "k%d: v%d", i, i)
	}
	sb.WriteString("]\n")
	src := sb.String()

	s := newScanner(src, 128)
	// Prime and manually enqueue >40 tokens before draining to force the compaction branch.
	for len(s.tokens)-s.tokenHead < 45 && !s.streamEndProduced {
		if err := s.fetchNextToken(); err != nil {
			t.Fatalf("fetchNextToken: %v", err)
		}
	}
	s.tokenAvailable = true

	var kinds []tokenKind
	for {
		tok, ok, err := s.nextQueuedToken()
		if err != nil {
			t.Fatalf("nextQueuedToken: %v", err)
		}
		if !ok {
			break
		}
		kinds = append(kinds, tok.kind)
		for idx := 0; idx < s.tokenHead; idx++ {
			if s.tokens[idx].kind != tokenNoToken || s.tokens[idx].text1 != "" {
				t.Fatalf("slot %d not cleared after pop/compaction", idx)
			}
		}
		if tok.kind == tokenStreamEnd {
			break
		}
	}

	// Verify identical token sequence against standard parser consumption.
	s2 := newScanner(src, 128)
	var kinds2 []tokenKind
	for {
		tok, ok, err := s2.nextQueuedToken()
		if err != nil {
			t.Fatalf("s2 nextQueuedToken: %v", err)
		}
		if !ok {
			break
		}
		kinds2 = append(kinds2, tok.kind)
		if tok.kind == tokenStreamEnd {
			break
		}
	}
	if len(kinds) != len(kinds2) {
		t.Fatalf("token count mismatch: %d vs %d", len(kinds), len(kinds2))
	}
	for i := 0; i < len(kinds); i++ {
		if kinds[i] != kinds2[i] {
			t.Fatalf("token kind mismatch at %d: %v vs %v", i, kinds[i], kinds2[i])
		}
	}
}
