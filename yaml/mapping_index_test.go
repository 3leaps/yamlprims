package yaml

import (
	"encoding/binary"
	"fmt"
	"math"
	"strings"
	"sync"
	"testing"
)

func TestMappingConcurrentReadersNoRace(t *testing.T) {
	// Condition 1: Verify Get / GetValue / ContainsValue are strictly read-only
	// under -race on both <= mappingLinearThreshold (6 keys) and > mappingLinearThreshold (24 keys).
	buildDoc := func(n int) *Mapping {
		var yamlText string
		for i := 0; i < n; i++ {
			yamlText += fmt.Sprintf("key_%03d: val_%03d\n", i, i)
		}
		doc, err := LoadBytes([]byte(yamlText), DefaultOptions())
		if err != nil {
			t.Fatalf("LoadBytes(%d): %v", n, err)
		}
		m, ok := doc.IntoRoot().Value().AsMapping()
		if !ok {
			t.Fatalf("expected root mapping")
		}
		return m
	}

	for _, keyCount := range []int{6, 8, 9, 24} {
		m := buildDoc(keyCount)
		if keyCount <= mappingLinearThreshold && m.state.buckets != nil {
			t.Fatalf("expected nil buckets at %d keys, got non-nil", keyCount)
		}
		if keyCount > mappingLinearThreshold && m.state.buckets == nil {
			t.Fatalf("expected non-nil buckets at %d keys", keyCount)
		}

		var wg sync.WaitGroup
		for g := 0; g < 16; g++ {
			wg.Add(1)
			go func(gid int) {
				defer wg.Done()
				for iter := 0; iter < 50; iter++ {
					k := fmt.Sprintf("key_%03d", (gid+iter)%keyCount)
					got, ok := m.Get(k)
					if !ok {
						t.Errorf("missing key %s", k)
						return
					}
					s, _ := got.Value().AsStr()
					if want := fmt.Sprintf("val_%03d", (gid+iter)%keyCount); s != want {
						t.Errorf("got %q, want %q", s, want)
						return
					}
					if !m.ContainsValue(StringValue(k)) {
						t.Errorf("ContainsValue(%s) = false", k)
						return
					}
					if m.ContainsValue(StringValue("absent_key")) {
						t.Errorf("ContainsValue(absent_key) = true")
						return
					}
				}
			}(g)
		}
		wg.Wait()
		if keyCount <= mappingLinearThreshold && m.state.buckets != nil {
			t.Fatalf("read path mutated m.state.buckets at %d keys", keyCount)
		}
	}
}

func TestMappingForcedHashCollisionsAndOverflow(t *testing.T) {
	// Condition 2: Force unequal keys onto the same 64-bit hash (including slot 0)
	// and verify primary + overflow insert, duplicate refusal on primary and every
	// overflow slot, lookup hit/miss, Clone(), and copy-on-write detach().
	const collidedHash uint64 = 0xdeadbeefcafebabe
	colliders := map[string]bool{
		"collide_0":      true,
		"collide_1":      true,
		"collide_2":      true,
		"collide_3":      true,
		"collide_absent": true,
	}
	mappingHashOverrideHook = func(v Value) (uint64, bool) {
		if s, ok := v.AsStr(); ok && colliders[s] {
			return collidedHash, true
		}
		return 0, false
	}
	defer func() { mappingHashOverrideHook = nil }()

	m := NewMapping()
	// Insert collide_0 at index 0 so primary bucket stores index 0 (catches zero-value map lookup mutants).
	firstSpan := Span{
		Start: Location{ByteOffset: 10, Line: 2, Column: 1},
		End:   Location{ByteOffset: 19, Line: 2, Column: 10},
	}
	if err := m.InsertNew(NewNode(StringValue("collide_0"), firstSpan), NewSyntheticNode(StringValue("v0"))); err != nil {
		t.Fatalf("insert collide_0: %v", err)
	}
	for i := 1; i <= 3; i++ {
		sp := Span{
			Start: Location{ByteOffset: 20 * i, Line: 2 + i, Column: 1},
			End:   Location{ByteOffset: 20*i + 9, Line: 2 + i, Column: 10},
		}
		if err := m.InsertNew(
			NewNode(StringValue(fmt.Sprintf("collide_%d", i)), sp),
			NewSyntheticNode(StringValue(fmt.Sprintf("v%d", i))),
		); err != nil {
			t.Fatalf("insert collide_%d: %v", i, err)
		}
	}
	// Cross mappingLinearThreshold (8) so buckets + overflow are materialized.
	for i := 0; i < 10; i++ {
		if err := m.InsertNew(
			NewSyntheticNode(StringValue(fmt.Sprintf("normal_%d", i))),
			NewSyntheticNode(StringValue(fmt.Sprintf("nv%d", i))),
		); err != nil {
			t.Fatalf("insert normal_%d: %v", i, err)
		}
	}
	if m.state.buckets == nil || m.state.overflow == nil {
		t.Fatalf("expected buckets and overflow to be populated; buckets=%v overflow=%v", m.state.buckets != nil, m.state.overflow != nil)
	}

	// Insert another colliding key directly onto the active indexed path.
	colliders["collide_4"] = true
	sp4 := Span{
		Start: Location{ByteOffset: 200, Line: 20, Column: 1},
		End:   Location{ByteOffset: 209, Line: 20, Column: 10},
	}
	if err := m.InsertNew(NewNode(StringValue("collide_4"), sp4), NewSyntheticNode(StringValue("v4"))); err != nil {
		t.Fatalf("insert collide_4 on indexed path: %v", err)
	}

	// Verify duplicate refusal on primary slot (collide_0) AND every overflow slot (collide_1..4).
	for i := 0; i <= 4; i++ {
		k := fmt.Sprintf("collide_%d", i)
		dupErr := m.InsertNew(NewSyntheticNode(StringValue(k)), NewSyntheticNode(StringValue("dup")))
		if dupErr == nil || dupErr.Kind != InsertErrorDuplicate {
			t.Fatalf("expected InsertErrorDuplicate for %s, got %+v", k, dupErr)
		}
		gotExisting, _ := dupErr.Existing.Value().AsStr()
		if gotExisting != k {
			t.Fatalf("duplicate Existing mismatch for %s: got %q", k, gotExisting)
		}
		if i == 0 {
			exSpan, ok := dupErr.Existing.Span()
			if !ok || exSpan != firstSpan {
				t.Fatalf("primary duplicate Existing span mismatch: got %+v (ok=%v), want %+v", exSpan, ok, firstSpan)
			}
		}
	}

	// Verify lookups for all colliding keys plus miss on collide_absent.
	checkLookups := func(label string, target *Mapping) {
		for i := 0; i <= 4; i++ {
			k := fmt.Sprintf("collide_%d", i)
			want := fmt.Sprintf("v%d", i)
			n, ok := target.Get(k)
			if !ok {
				t.Fatalf("%s: Get(%s) = false", label, k)
			}
			if got, _ := n.Value().AsStr(); got != want {
				t.Fatalf("%s: Get(%s) = %q, want %q", label, k, got, want)
			}
			if !target.ContainsValue(StringValue(k)) {
				t.Fatalf("%s: ContainsValue(%s) = false", label, k)
			}
		}
		if _, ok := target.Get("collide_absent"); ok {
			t.Fatalf("%s: Get(collide_absent) = true", label)
		}
		if target.ContainsValue(StringValue("collide_absent")) {
			t.Fatalf("%s: ContainsValue(collide_absent) = true", label)
		}
	}
	checkLookups("original", m)

	// Verify Clone() and value-copy detach() preserve overflow collision behavior.
	cloned := m.Clone()
	checkLookups("cloned", cloned)
	for i := 0; i <= 4; i++ {
		k := fmt.Sprintf("collide_%d", i)
		if dupErr := cloned.InsertNew(NewSyntheticNode(StringValue(k)), NewSyntheticNode(StringValue("x"))); dupErr == nil || dupErr.Kind != InsertErrorDuplicate {
			t.Fatalf("cloned failed to refuse duplicate %s: %+v", k, dupErr)
		}
	}

	copied := *m
	colliders["collide_5"] = true
	if err := copied.InsertNew(NewSyntheticNode(StringValue("collide_5")), NewSyntheticNode(StringValue("v5"))); err != nil {
		t.Fatalf("copied detach insert collide_5: %v", err)
	}
	if m.ContainsValue(StringValue("collide_5")) {
		t.Fatalf("original mapping saw collide_5 after value-copy mutation")
	}
	if !copied.ContainsValue(StringValue("collide_5")) {
		t.Fatalf("copied mapping missing collide_5")
	}
}

func TestMappingValueCopyRestoreEnsureOwned(t *testing.T) {
	// Condition 3: saved := *m; m.InsertNew(a); *m = saved; m.InsertNew(b)
	// Tested across small (linear), boundary (8 -> 9), and large (indexed) mappings.
	for _, initKeys := range []int{2, 8, 12} {
		m := NewMapping()
		for i := 0; i < initKeys; i++ {
			if err := m.InsertNew(
				NewSyntheticNode(StringValue(fmt.Sprintf("base_%d", i))),
				NewSyntheticNode(StringValue(fmt.Sprintf("v_%d", i))),
			); err != nil {
				t.Fatalf("init %d: %v", i, err)
			}
		}

		saved := *m
		if err := m.InsertNew(NewSyntheticNode(StringValue("key_a")), NewSyntheticNode(StringValue("va"))); err != nil {
			t.Fatalf("initKeys=%d insert key_a: %v", initKeys, err)
		}
		*m = saved
		if m.ContainsValue(StringValue("key_a")) {
			t.Fatalf("initKeys=%d: restored mapping must not see key_a before detach", initKeys)
		}
		if err := m.InsertNew(NewSyntheticNode(StringValue("key_b")), NewSyntheticNode(StringValue("vb"))); err != nil {
			t.Fatalf("initKeys=%d insert key_b after restore: %v", initKeys, err)
		}
		if m.ContainsValue(StringValue("key_a")) {
			t.Fatalf("initKeys=%d: restored mapping still contains key_a", initKeys)
		}
		if !m.ContainsValue(StringValue("key_b")) {
			t.Fatalf("initKeys=%d: restored mapping missing key_b", initKeys)
		}
		if dup := m.InsertNew(NewSyntheticNode(StringValue("key_b")), NewSyntheticNode(StringValue("vb2"))); dup == nil || dup.Kind != InsertErrorDuplicate {
			t.Fatalf("initKeys=%d: expected duplicate on re-inserting key_b, got %+v", initKeys, dup)
		}
		if err := m.InsertNew(NewSyntheticNode(StringValue("key_a")), NewSyntheticNode(StringValue("va2"))); err != nil {
			t.Fatalf("initKeys=%d: re-inserting key_a after restore should succeed, got %v", initKeys, err)
		}
	}
}

func TestSipHasherChunkedEquivalence(t *testing.T) {
	// Verify word-chunked writeUint64 and writeString produce bit-for-bit identical
	// 64-bit hashes to byte-by-byte writeByte across all alignments (nbuf 0..7) and lengths (0..135).
	refWriteUint64 := func(s *sipHasher, x uint64) {
		var b [8]byte
		binary.LittleEndian.PutUint64(b[:], x)
		for i := 0; i < 8; i++ {
			s.writeByte(b[i])
		}
	}
	refWriteString := func(s *sipHasher, str string) {
		refWriteUint64(s, uint64(len(str)))
		for i := 0; i < len(str); i++ {
			s.writeByte(str[i])
		}
	}

	raw := make([]byte, 140)
	for i := range raw {
		raw[i] = byte(i*37 + 11)
	}
	full := string(raw)

	for align := 0; align < 8; align++ {
		for strLen := 0; strLen <= 135; strLen++ {
			var fast, ref sipHasher
			fast.init(0x0123456789abcdef, 0xfedcba9876543210)
			ref.init(0x0123456789abcdef, 0xfedcba9876543210)
			for p := 0; p < align; p++ {
				fast.writeByte(byte(0xa0 + p))
				ref.writeByte(byte(0xa0 + p))
			}
			sub := full[:strLen]
			fast.writeString(sub)
			refWriteString(&ref, sub)
			if g, w := fast.finish(), ref.finish(); g != w {
				t.Fatalf("sipHasher mismatch align=%d len=%d: got %016x want %016x", align, strLen, g, w)
			}
		}
	}
}

func padYAMLMappingEntries(n int) string {
	var sb strings.Builder
	for i := 0; i < n; i++ {
		fmt.Fprintf(&sb, "pad_%d: %d\n", i, i)
	}
	return sb.String()
}

func TestMappingDuplicateRefusalLinearAndIndexedRegimes(t *testing.T) {
	// Exercise duplicate-key refusal across both linear (<=8) and indexed (>8)
	// regimes, including signed-zero float key folding (0.0 vs -0.0).
	pairs := [][2]string{
		{"0.0", "-0.0"},
		{"[0.0]", "[-0.0]"},
		{"{a: 0.0}", "{a: -0.0}"},
		{"1", "0x1"},
		{"a", "\"a\""},
		{"~", "null"},
		{"true", "True"},
		{"1e3", "1000.0"},
	}
	for _, pad := range []int{0, 3, 7, 8, 9, 40} {
		prefix := padYAMLMappingEntries(pad)
		for _, p := range pairs {
			src := prefix + p[0] + ": x\n" + p[1] + ": y\n"
			_, err := LoadAllBytes([]byte(src), DefaultOptions())
			if err == nil || err.Kind != ErrorKindDuplicateKey {
				t.Fatalf("pad=%d keys=%q/%q: expected ErrorKindDuplicateKey, got %v", pad, p[0], p[1], err)
			}
		}
	}
}

func TestMappingIndexThresholdInvariant(t *testing.T) {
	// Verify that every Mapping above mappingLinearThreshold carries a live hash
	// index across insert growth, Clone, value-copy detach, and loaded views.
	assertIndexed := func(label string, m *Mapping) {
		t.Helper()
		if m.Len() > mappingLinearThreshold && (m.state == nil || m.state.buckets == nil) {
			t.Fatalf("%s: len=%d exceeds threshold %d without buckets index", label, m.Len(), mappingLinearThreshold)
		}
	}

	m := NewMappingWithCapacity(4)
	for i := 0; i < 30; i++ {
		if err := m.InsertNew(NewSyntheticNode(StringValue(fmt.Sprintf("k%d", i))), NewSyntheticNode(NullValue())); err != nil {
			t.Fatalf("insert %d: %v", i, err)
		}
		assertIndexed("insert", m)
	}

	cl := m.Clone()
	assertIndexed("clone", cl)

	cp := *m
	if err := cp.InsertNew(NewSyntheticNode(StringValue("extra")), NewSyntheticNode(NullValue())); err != nil {
		t.Fatalf("value-copy insert: %v", err)
	}
	assertIndexed("value-copy-detach", &cp)

	cpDup := *m
	if dupErr := cpDup.InsertNew(NewSyntheticNode(StringValue("k3")), NewSyntheticNode(NullValue())); dupErr == nil || dupErr.Kind != InsertErrorDuplicate {
		t.Fatalf("value-copy duplicate insert: expected InsertErrorDuplicate, got %+v", dupErr)
	}
	assertIndexed("value-copy-dup-detach", &cpDup)

	doc, err := LoadBytes([]byte(padYAMLMappingEntries(20)), DefaultOptions())
	if err != nil {
		t.Fatalf("LoadBytes(20): %v", err)
	}
	lm, ok := doc.IntoRoot().Value().AsMapping()
	if !ok {
		t.Fatalf("expected mapping root")
	}
	assertIndexed("loaded-view", lm)
	if err := lm.InsertNew(NewSyntheticNode(StringValue("extra")), NewSyntheticNode(NullValue())); err != nil {
		t.Fatalf("loaded-view detach insert: %v", err)
	}
	assertIndexed("loaded-view-detach", lm)

	handles := []struct {
		name string
		m    *Mapping
		dup  string
	}{
		{"m", m, "k3"},
		{"clone", cl, "k3"},
		{"copy", &cp, "k3"},
		{"loaded", lm, "pad_3"},
	}
	for _, h := range handles {
		if dupErr := h.m.InsertNew(NewSyntheticNode(StringValue(h.dup)), NewSyntheticNode(NullValue())); dupErr == nil || dupErr.Kind != InsertErrorDuplicate {
			t.Fatalf("%s: expected duplicate refusal for %q, got %+v", h.name, h.dup, dupErr)
		}
	}
}

func TestMappingDistinctStringKeySpread(t *testing.T) {
	// Pin that distinct string keys disperse across 64-bit SipHash buckets rather
	// than degenerating into the collision overflow chain.
	m := NewMapping()
	for i := 0; i < 20000; i++ {
		if err := m.InsertNew(NewSyntheticNode(StringValue(fmt.Sprintf("key-%d", i))), NewSyntheticNode(NullValue())); err != nil {
			t.Fatalf("insert %d: %v", i, err)
		}
	}
	overflowCount := 0
	for _, idxs := range m.state.overflow {
		overflowCount += len(idxs)
	}
	if overflowCount > 2 {
		t.Fatalf("excessive hash collisions across 20000 distinct keys: overflowCount=%d", overflowCount)
	}
}

func TestScalarFloatNaNKeyEqAndCanonicalClone(t *testing.T) {
	nanA := FloatValue(math.NaN())
	nanPayload := Value{kind: ValueKindFloat, f: math.Float64frombits(0x7ff8000000000123)}
	if KeyEq(nanA, nanA) || KeyEq(nanA, nanPayload) {
		t.Fatalf("KeyEq must return false for NaN == NaN")
	}
	clonedNaN := nanPayload.Clone()
	fNaN, ok := clonedNaN.AsFloat()
	if !ok || math.Float64bits(fNaN) != 0x7ff8000000000000 {
		t.Fatalf("expected canonical NaN bits 0x7ff8000000000000, got %#016x (ok=%v)", math.Float64bits(fNaN), ok)
	}
	negZero := FloatValue(math.Copysign(0, -1))
	clonedNegZero := negZero.Clone()
	fNZ, ok := clonedNegZero.AsFloat()
	if !ok || math.Float64bits(fNZ) != 0x8000000000000000 {
		t.Fatalf("expected -0.0 sign bit preserved on Clone, got %#016x", math.Float64bits(fNZ))
	}
}

func TestMultilineFlowKeyIndentationAndLintEventEndSpans(t *testing.T) {
	// Multiline flow mapping key after prior tokens have advanced s.tokenHead > 0.
	opts := DefaultOptions()
	opts.MergeKeys = MergeKeysApply
	validMultiline := "base: &b {a: 1}\nout: {<<: *b,\n  b\n  : 2}\n"
	doc, err := LoadBytes([]byte(validMultiline), opts)
	if err != nil {
		t.Fatalf("expected valid multiline flow key to load, got %v", err)
	}
	rootMap, _ := doc.IntoRoot().Value().AsMapping()
	outNode, ok := rootMap.Get("out")
	if !ok {
		t.Fatalf("missing out key")
	}
	outMap, _ := outNode.Value().AsMapping()
	if outMap.Len() != 2 {
		t.Fatalf("expected 2 merged entries in out, got %d", outMap.Len())
	}

	// Under-indented multiline flow key with anchor/tag at column <= blockIndent (2) must be refused.
	underIndented := "parent:\n  base: 1\n  out: {a: 1,\n  &ak\n    b\n    : 2}\n"
	if _, err := LoadBytes([]byte(underIndented), DefaultOptions()); err == nil || err.Kind != ErrorKindSyntax {
		t.Fatalf("expected syntax error on under-indented multiline flow key, got %v", err)
	}

	// LintYAML11Bytes + merge error on "{<<: 42}\n" exercises implicit document-end event span tracking.
	lintRes, lerr := LintYAML11Bytes([]byte("{<<: 42}\n"), DefaultOptions())
	if lerr != nil {
		t.Fatalf("LintYAML11Bytes({<<: 42}): %v", lerr)
	}
	if len(lintRes.Diagnostics) != 1 || lintRes.Diagnostics[0].Code != LintCodeYAML11MergeKey {
		t.Fatalf("unexpected lint diagnostics: %+v", lintRes.Diagnostics)
	}
	mergeOpts := DefaultOptions()
	mergeOpts.MergeKeys = MergeKeysApply
	if _, merr := LoadBytes([]byte("{<<: 42}\n"), mergeOpts); merr == nil || merr.Kind != ErrorKindMergeSource {
		t.Fatalf("expected ErrorKindMergeSource on {<<: 42} under MergeKeysApply, got %v", merr)
	}
}
