package engine

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

// TestEventDump writes the engine's event stream for each input as JSON
// lines, for comparison with other engine ports. It runs only when
// YAMLPRIMS_ENGINE_DUMP_IN names an input file of JSON lines
// {"id": S, "input_hex": S, "max_depth": N?}; output goes to
// YAMLPRIMS_ENGINE_DUMP_OUT.
func TestEventDump(t *testing.T) {
	in := os.Getenv("YAMLPRIMS_ENGINE_DUMP_IN")
	if in == "" {
		t.Skip("YAMLPRIMS_ENGINE_DUMP_IN not set")
	}
	outPath := os.Getenv("YAMLPRIMS_ENGINE_DUMP_OUT")
	if outPath == "" {
		t.Fatal("YAMLPRIMS_ENGINE_DUMP_OUT not set")
	}
	f, err := os.Open(in)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	out, err := os.Create(outPath)
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	w := bufio.NewWriter(out)
	defer w.Flush()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 1<<20), 1<<30)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	for sc.Scan() {
		var rec struct {
			ID       string `json:"id"`
			InputHex string `json:"input_hex"`
			MaxDepth *int   `json:"max_depth"`
		}
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			t.Fatal(err)
		}
		input, err := hex.DecodeString(rec.InputHex)
		if err != nil {
			t.Fatal(err)
		}
		if err := enc.Encode(dumpEvents(rec.ID, input, rec.MaxDepth)); err != nil {
			t.Fatal(err)
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
}

func dumpEvents(id string, input []byte, maxDepth *int) map[string]any {
	opts := DefaultOptions()
	if maxDepth != nil {
		opts.Limits.MaxDepth = *maxDepth
	}
	res := map[string]any{"id": id}
	body, bom, gerr := GateBytes(input, opts)
	if gerr != nil {
		res["gate_error"] = dumpError(gerr)
		return res
	}
	eng := New(body, bom, opts)
	if e := eng.SyntaxPass(); e != nil {
		res["syntax_pass_error"] = dumpError(e)
	} else {
		res["syntax_pass_error"] = nil
	}
	events := []any{}
	eng = New(body, bom, opts)
	for {
		ev, span, ok, e := eng.Next()
		if e != nil {
			res["next_error"] = dumpError(e)
			break
		}
		if !ok {
			break
		}
		events = append(events, dumpEvent(ev, span))
	}
	res["events"] = events
	return res
}

func dumpLoc(l Location) []int { return []int{l.ByteOffset, l.Line, l.Column} }

func dumpEvent(ev Event, span EventSpan) map[string]any {
	m := map[string]any{
		"kind":     int(ev.Kind),
		"explicit": ev.Explicit,
		"anchor":   ev.AnchorID,
		"value":    hex.EncodeToString([]byte(ev.Value)),
		"scalar":   int(ev.ScalarStyle),
		"struct":   int(ev.StructureStyle),
		"span":     []any{dumpLoc(span.Span.Start), dumpLoc(span.Span.End)},
		"indent":   []any{span.Indent, span.HasIndent},
	}
	if ev.Version != nil {
		m["version"] = []uint32{ev.Version.Major, ev.Version.Minor}
	}
	if ev.Tag != nil {
		m["tag"] = []string{
			hex.EncodeToString([]byte(ev.Tag.Handle)),
			hex.EncodeToString([]byte(ev.Tag.Suffix)),
			hex.EncodeToString([]byte(ev.Tag.OriginalHandle)),
		}
	}
	if span.TagStart != nil {
		m["tag_start"] = dumpLoc(*span.TagStart)
	}
	return m
}

func dumpError(e *Error) map[string]any {
	m := map[string]any{
		"kind":       int(e.Kind),
		"syntax":     int(e.Syntax),
		"limit":      int(e.Limit),
		"configured": e.Configured,
		"site_kind":  int(e.Site.Kind),
		"message":    hex.EncodeToString([]byte(e.Message)),
		"detail":     hex.EncodeToString([]byte(e.EngineDetail)),
	}
	if e.Site.Kind == SiteSource {
		m["loc"] = dumpLoc(e.Site.Location)
	} else if e.Site.LastKnown != nil {
		m["loc"] = dumpLoc(*e.Site.LastKnown)
	}
	if e.InvalidUtf8Len != nil {
		m["invalid_len"] = *e.InvalidUtf8Len
	}
	return m
}
