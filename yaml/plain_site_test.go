package yaml

import "testing"

// A plain projection loss on a synthetic node under a source-spanned parent is
// not_source with the parent's start as last_known; a wholly synthetic tree
// has none (spec §7.1, §11.3).
func TestPlainLossSyntheticUnderSourceParent(t *testing.T) {
	doc, err := Load("[1]\n")
	if err != nil {
		t.Fatal(err)
	}
	seq := doc.IntoRoot()
	span, ok := seq.Span()
	if !ok {
		t.Fatal("loaded sequence has no span")
	}
	synth := NewSyntheticNode(TaggedValue(NewTagged(NewTag("!x", "!", "x"), NewSyntheticNode(StringValue("v")))))
	seq.value.seq = []Node{synth}

	check := func(name string, got *Error, want *Location) {
		t.Helper()
		if got == nil {
			t.Fatalf("%s: no error", name)
		}
		if got.Kind != ErrorKindUnknownTag {
			t.Fatalf("%s: kind %v", name, got.Kind)
		}
		if got.Site.Kind != SiteKindNotSource {
			t.Fatalf("%s: site %+v, want not_source", name, got.Site)
		}
		switch {
		case want == nil && got.Site.LastKnown != nil:
			t.Fatalf("%s: last_known %+v, want none", name, *got.Site.LastKnown)
		case want != nil && (got.Site.LastKnown == nil || *got.Site.LastKnown != *want):
			t.Fatalf("%s: last_known %+v, want %+v", name, got.Site.LastKnown, *want)
		}
	}

	_, perr := EncodePlain(seq, DefaultOptions())
	check("EncodePlain mixed", perr, &span.Start)
	_, perr = ToPlain(seq)
	check("ToPlain mixed", perr, &span.Start)
	_, perr = EncodePlain(synth, DefaultOptions())
	check("EncodePlain synthetic", perr, nil)
	_, perr = ToPlain(synth)
	check("ToPlain synthetic", perr, nil)
}

// Unmarshal into *any: a value outside int64 is IntegerOutOfRange, as ToPlain
// and the integer targets report it, and a Tagged key fails as a tagged value
// before the key-kind check (spec §11.3).
func TestUnmarshalAnyLossKinds(t *testing.T) {
	var v any
	err := Unmarshal([]byte("a: 99999999999999999999\n"), &v)
	if err == nil || err.Kind != ErrorKindIntegerOutOfRange {
		t.Fatalf("integer outside int64: got %+v, want IntegerOutOfRange", err)
	}
	opts := DefaultOptions()
	opts.UnknownTags = UnknownTagsPreserve
	err = UnmarshalWith([]byte("!t k: 1\n"), &v, opts)
	if err == nil || err.Kind != ErrorKindType || err.Detail.Found != "tagged value" {
		t.Fatalf("tagged key: got %+v, want Type found tagged value", err)
	}
	if err.Site.Kind != SiteKindSource || err.Site.Source.ByteOffset != 3 {
		t.Fatalf("tagged key site: got %+v, want byte 3", err.Site)
	}
}
