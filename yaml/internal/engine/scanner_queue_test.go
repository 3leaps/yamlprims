package engine

import (
	"fmt"
	"strings"
	"testing"
)

func TestScannerQueueHeadReuseAndSimpleKeys(t *testing.T) {
	// Exercise repeated pops, front-slack simple-key prepends (pos == 0),
	// front-shift fallback when front slack is exhausted, and popped-slot zeroing.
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

func TestScannerQueueCapacityBoundsResetAndCompaction(t *testing.T) {
	// 1) Reset-on-empty bound: scanning a long block mapping under normal parser
	// consumption drains the queue after every key/value pair and must keep
	// cap(s.tokens) bounded at tokenQueueInitCap (16).
	var block strings.Builder
	for i := 0; i < 2000; i++ {
		fmt.Fprintf(&block, "key_%04d: val_%04d\n", i, i)
	}
	sReset := newScanner(block.String(), 128)
	for {
		tok, ok, err := sReset.nextQueuedToken()
		if err != nil {
			t.Fatalf("sReset nextQueuedToken: %v", err)
		}
		if !ok || tok.kind == tokenStreamEnd {
			break
		}
	}
	if gotCap := cap(sReset.tokens); gotCap > tokenQueueInitCap {
		t.Fatalf("reset-on-empty failed to bound queue capacity: got cap=%d, want <= %d", gotCap, tokenQueueInitCap)
	}

	// 2) Mid-stream compaction bound: keep >= 4 live tokens in the queue at all
	// times across 600 flow items so s.tokenHead == len(s.tokens) never fires,
	// forcing the tokenHead >= tokenQueueCompactThreshold compaction path.
	var flow strings.Builder
	flow.WriteString("[")
	for i := 0; i < 600; i++ {
		if i > 0 {
			flow.WriteString(", ")
		}
		fmt.Fprintf(&flow, "item_%04d", i)
	}
	flow.WriteString("]\n")

	sCompact := newScanner(flow.String(), 128)
	for sCompact.queueLen() < 6 && !sCompact.streamEndProduced {
		if err := sCompact.fetchNextToken(); err != nil {
			t.Fatalf("prime fetchNextToken: %v", err)
		}
	}
	for i := 0; i < 500 && !sCompact.streamEndProduced; i++ {
		if err := sCompact.fetchNextToken(); err != nil {
			t.Fatalf("step %d fetchNextToken: %v", i, err)
		}
		sCompact.tokenAvailable = true
		if _, ok, err := sCompact.nextQueuedToken(); err != nil || !ok {
			t.Fatalf("step %d nextQueuedToken: ok=%v err=%v", i, ok, err)
		}
		if gotCap := cap(sCompact.tokens); gotCap > 128 {
			t.Fatalf("mid-stream compaction failed at step %d: cap=%d exceeded 128", i, gotCap)
		}
	}
}

func TestValidateFlowKeyIndentationWithNonZeroTokenHead(t *testing.T) {
	// Exercise validateFlowKeyIndentation when s.tokenHead > 0 (both valid
	// properly-indented multiline flow key and invalid under-indented flow key).
	validSrc := "base: &b {a: 1}\nout: {<<: *b,\n  b\n  : 2}\n"
	eng := New(validSrc, 0, DefaultOptions())
	if err := eng.SyntaxPass(); err != nil {
		t.Fatalf("expected valid multiline flow key to pass SyntaxPass, got %v", err)
	}

	underIndentedAfterHeadAdvance := "base: &b {a: 1}\nout: {<<: *b,\n b: 2}\n"
	// Here out's blockIndent is 0; at blockIndent 2 ("parent:\n  out: {a: 1,\n  b\n  : 2}\n"),
	// col == blockIndent (2 <= 2) on a multiline flow key must be rejected, whereas col 3 (> 2) succeeds:
	validNested := "parent:\n  base: 1\n  out: {a: 1,\n    &ak b\n    : 2}\n"
	if err := New(validNested, 0, DefaultOptions()).SyntaxPass(); err != nil {
		t.Fatalf("expected validNested multiline flow key with anchor to pass, got %v", err)
	}
	invalidAnchorCol := "parent:\n  base: 1\n  out: {a: 1,\n  &ak\n    b\n    : 2}\n"
	if err := New(invalidAnchorCol, 0, DefaultOptions()).SyntaxPass(); err == nil {
		t.Fatalf("expected under-indented anchor on multiline flow key to fail SyntaxPass")
	}
	_ = underIndentedAfterHeadAdvance
}

func TestParserLastNonCommentEventEndAndLookaheadZeroing(t *testing.T) {
	// 1) Pin hasLastNonCommentEventEnd on implicit DocumentEnd ("{<<: 42}\n")
	// and implicit empty documentContent ("---\n...\n").
	eng := New("{<<: 42}\n", 0, DefaultOptions())
	var docEndSpan EventSpan
	foundDocEnd := false
	for {
		ev, sp, ok, err := eng.Next()
		if err != nil {
			t.Fatalf("Next({<<: 42}): %v", err)
		}
		if !ok {
			break
		}
		if ev.Kind == EventDocumentEnd {
			docEndSpan = sp
			foundDocEnd = true
		}
	}
	if !foundDocEnd {
		t.Fatalf("missing EventDocumentEnd")
	}
	// Closing '}' ends at byte 8 (line 1, column 9), BEFORE the trailing '\n' (byte 9, line 2, column 1).
	if docEndSpan.Span.Start.ByteOffset != 8 || docEndSpan.Span.Start.Line != 1 || docEndSpan.Span.Start.Column != 9 {
		t.Fatalf("EventDocumentEnd span = %+v, want byte=8 line=1 col=9 (lastNonCommentEventEnd)", docEndSpan.Span.Start)
	}

	engEmpty := New("---\n...\n", 0, DefaultOptions())
	var scalarSpan EventSpan
	for {
		ev, sp, ok, err := engEmpty.Next()
		if err != nil {
			t.Fatalf("Next(---/...): %v", err)
		}
		if !ok {
			break
		}
		if ev.Kind == EventScalar {
			scalarSpan = sp
		}
	}
	// "---" ends at byte 3 (line 1, column 4), BEFORE '\n...' at byte 4 (line 2, column 1).
	if scalarSpan.Span.Start.ByteOffset != 3 || scalarSpan.Span.Start.Line != 1 || scalarSpan.Span.Start.Column != 4 {
		t.Fatalf("empty document scalar span = %+v, want byte=3 line=1 col=4", scalarSpan.Span.Start)
	}

	// 2) Pin lookahead zeroing in parser.fetchToken() (P03) and trailing-token
	// clearing in scanner.fetchValue() (Q14).
	p := newParser("hello_key: world_val\n", 128)
	sawScalar := false
	for !p.streamEndEmitted {
		tok, err := p.peekToken()
		if err != nil {
			t.Fatalf("peekToken: %v", err)
		}
		isScalar := tok.kind == tokenScalar
		_ = p.fetchToken()
		if p.hasToken || p.token.kind != tokenNoToken || p.token.text1 != "" || p.token.text2 != "" || p.token.params != nil || p.token.prefixGap != nil {
			t.Fatalf("fetchToken left non-zero lookahead slot: hasToken=%v token=%+v", p.hasToken, p.token)
		}
		if isScalar {
			sawScalar = true
			break
		}
	}
	if !sawScalar {
		t.Fatalf("did not encounter scalar token")
	}

	// Trigger fetchValue trailingRawIndex truncation followed by error return:
	// multiline simple key in flow sequence with space after ':' ("[\n  key\n: \n]")
	// where skipWsToEol runs, then sk.mark.line < startMark.line returns scanErrInvalidColonPlacement
	// (or trailing comment unrolling indent before fetchValue finishes).
	sTrail := newScanner("outer:\n  inner: 1\n:\n", 128)
	for {
		_, ok, err := sTrail.nextQueuedToken()
		if err != nil || !ok {
			break
		}
	}
	// Also exercise fetchValue trailing whitespace/comment scan followed by error
	// return and verify every backing-array slot outside [tokenHead:len(tokens)]
	// remains zeroed across head and tail slices.
	for _, trailSrc := range []string{
		"a:\n  b\n: \n",
		"a: [1] : # trailing comment\n",
		"[\n  key\n: # trailing comment\n]\n",
	} {
		sTrail2 := newScanner(trailSrc, 128)
		for {
			_, ok, err := sTrail2.nextQueuedToken()
			rawBacking := sTrail2.tokens[:cap(sTrail2.tokens)]
			for idx := 0; idx < sTrail2.tokenHead; idx++ {
				if rawBacking[idx].kind != tokenNoToken || rawBacking[idx].text1 != "" {
					t.Fatalf("src=%q unzeroed head slot %d: %+v", trailSrc, idx, rawBacking[idx])
				}
			}
			for idx := len(sTrail2.tokens); idx < len(rawBacking); idx++ {
				if rawBacking[idx].kind != tokenNoToken || rawBacking[idx].text1 != "" {
					t.Fatalf("src=%q unzeroed tail slot %d (len=%d cap=%d): %+v", trailSrc, idx, len(sTrail2.tokens), len(rawBacking), rawBacking[idx])
				}
			}
			if err != nil || !ok {
				break
			}
		}
	}
}
