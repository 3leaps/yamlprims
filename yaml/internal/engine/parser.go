package engine

import (
	"fmt"
	"math"
	"strings"
	"unicode/utf8"
)

// EventKind identifies the type of a parser Event.
type EventKind uint8

const (
	EventStreamStart EventKind = iota + 1
	EventStreamEnd
	EventDocumentStart
	EventDocumentEnd
	EventAlias
	EventScalar
	EventSequenceStart
	EventSequenceEnd
	EventMappingStart
	EventMappingEnd
)

// Event is a YAML 1.2.2 parser event.
type Event struct {
	Kind           EventKind
	Explicit       bool
	Version        *Version
	AnchorID       int
	Value          string
	ScalarStyle    ScalarStyle
	StructureStyle StructureStyle
	Tag            *Tag
}

func (e Event) isNode() bool {
	switch e.Kind {
	case EventAlias, EventScalar, EventSequenceStart, EventMappingStart:
		return true
	default:
		return false
	}
}

func emptyScalar() Event {
	return Event{
		Kind:        EventScalar,
		Value:       "~",
		ScalarStyle: ScalarStylePlain,
	}
}

func emptyScalarWithAnchor(anchor int, tag *Tag) Event {
	val := "~"
	if tag != nil {
		val = ""
	}
	return Event{
		Kind:        EventScalar,
		Value:       val,
		ScalarStyle: ScalarStylePlain,
		AnchorID:    anchor,
		Tag:         tag,
	}
}

type parserState uint8

const (
	stateStreamStart parserState = iota
	stateImplicitDocumentStart
	stateDocumentStart
	stateDocumentContent
	stateDocumentEnd
	stateBlockNode
	stateBlockNodeOrIndentlessSequence
	stateFlowNode
	stateBlockSequenceFirstEntry
	stateBlockSequenceEntry
	stateIndentlessSequenceEntry
	stateIndentlessSequenceEntryNode
	stateBlockMappingFirstKey
	stateBlockMappingKey
	stateBlockMappingValue
	stateFlowSequenceFirstEntry
	stateFlowSequenceEntry
	stateFlowSequenceEntryMappingKey
	stateFlowSequenceEntryMappingValue
	stateFlowSequenceEntryMappingEnd
	stateFlowMappingFirstKey
	stateFlowMappingKey
	stateFlowMappingValue
	stateFlowMappingEmptyValue
	stateEnd
)

type parser struct {
	scanner                   *scanner
	blockNestingLimit         int
	blockLevel                int
	states                    []parserState
	state                     parserState
	token                     queuedToken
	hasToken                  bool
	currentEvent              *Event
	currentSpan               rawSpan
	currentError              *scanError
	pendingKeyIndent          int
	hasPendingKeyIndent       bool
	pendingEmptyScalarSpan    rawSpan
	hasPendingEmptyScalarSpan bool
	lastNonCommentEventEnd    Marker
	hasLastNonCommentEventEnd bool
	anchors                   map[string]int
	anchorIDCount             int
	tags                      map[string]string
	streamEndEmitted          bool
	keepTags                  bool
}

func newParser(src string, nativeDepth int) *parser {
	return &parser{
		scanner:           newScanner(src, nativeDepth),
		blockNestingLimit: nativeDepth,
		states:            make([]parserState, 0, 16),
		state:             stateStreamStart,
		anchors:           make(map[string]int),
		anchorIDCount:     1,
		tags:              make(map[string]string),
	}
}

func (p *parser) nextEvent() (Event, rawSpan, bool, *scanError) {
	if p.currentError != nil {
		err := p.currentError
		p.currentError = nil
		p.streamEndEmitted = true
		return Event{}, rawSpan{}, true, err
	}
	if p.streamEndEmitted {
		return Event{}, rawSpan{}, false, nil
	}
	ev, span, err := p.nextEventImpl()
	if err != nil {
		p.streamEndEmitted = true
		return Event{}, rawSpan{}, true, err
	}
	if ev.Kind == EventStreamEnd {
		p.streamEndEmitted = true
	}
	return ev, span, true, nil
}

func (p *parser) nextEventImpl() (Event, rawSpan, *scanError) {
	if p.currentEvent != nil {
		ev := *p.currentEvent
		span := p.currentSpan
		p.currentEvent = nil
		ev, span = p.rememberNonCommentEventEnd(ev, span)
		return ev, span, nil
	}
	ev, span, err := p.parse()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	ev, span = p.rememberNonCommentEventEnd(ev, span)
	return ev, span, nil
}

func (p *parser) applyPendingKeyIndent(ev Event, span rawSpan) (Event, rawSpan) {
	if ev.isNode() && p.hasPendingKeyIndent {
		indent := p.pendingKeyIndent
		p.hasPendingKeyIndent = false
		return ev, span.withIndent(indent, true)
	}
	return ev, span
}

func (p *parser) rememberNonCommentEventEnd(ev Event, span rawSpan) (Event, rawSpan) {
	p.lastNonCommentEventEnd = span.end
	p.hasLastNonCommentEventEnd = true
	return ev, span
}

func (p *parser) peekToken() (*queuedToken, *scanError) {
	if !p.hasToken {
		tok, err := p.scanNextToken()
		if err != nil {
			return nil, err
		}
		p.token = tok
		p.hasToken = true
	}
	return &p.token, nil
}

func (p *parser) scanNextToken() (queuedToken, *scanError) {
	tok, ok, err := p.scanner.nextQueuedToken()
	if err != nil {
		return queuedToken{}, err
	}
	if !ok {
		panic("scanner ended before parser consumed stream-end token")
	}
	return tok, nil
}

func (p *parser) fetchToken() queuedToken {
	if !p.hasToken {
		panic("fetchToken needs to be preceded by peekToken")
	}
	tok := p.token
	p.token = queuedToken{}
	p.hasToken = false
	return tok
}

func (p *parser) skip() {
	p.token = queuedToken{}
	p.hasToken = false
}

func (p *parser) popState() {
	n := len(p.states)
	p.state = p.states[n-1]
	p.states = p.states[:n-1]
}

func (p *parser) pushState(state parserState) {
	p.states = append(p.states, state)
}

func (p *parser) startBlockCollection(mark Marker) *scanError {
	if p.blockLevel >= p.blockNestingLimit {
		return newScanError(mark, scanErrRecursionLimitExceeded)
	}
	p.blockLevel++
	return nil
}

func (p *parser) endBlockCollection() {
	p.blockLevel--
}

func (p *parser) deferParseNode(nodeState, returnState parserState, block, indentlessSequence bool) (Event, rawSpan, *scanError) {
	p.pushState(returnState)
	p.state = nodeState
	return p.parseNode(block, indentlessSequence)
}

func (p *parser) parse() (Event, rawSpan, *scanError) {
	if p.state == stateEnd {
		return Event{Kind: EventStreamEnd}, emptyRawSpan(p.scanner.mark), nil
	}
	ev, span, err := p.stateMachine()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	ev, span = p.applyPendingKeyIndent(ev, span)
	return ev, span, nil
}

func (p *parser) stateMachine() (Event, rawSpan, *scanError) {
	switch p.state {
	case stateStreamStart:
		return p.streamStart()
	case stateImplicitDocumentStart:
		return p.documentStart(true)
	case stateDocumentStart:
		return p.documentStart(false)
	case stateDocumentContent:
		return p.documentContent()
	case stateDocumentEnd:
		return p.documentEnd()
	case stateBlockNode:
		return p.parseNode(true, false)
	case stateBlockNodeOrIndentlessSequence:
		return p.parseNode(true, true)
	case stateFlowNode:
		return p.parseNode(false, false)
	case stateBlockMappingFirstKey:
		return p.blockMappingKey(true)
	case stateBlockMappingKey:
		return p.blockMappingKey(false)
	case stateBlockMappingValue:
		return p.blockMappingValue()
	case stateBlockSequenceFirstEntry:
		return p.blockSequenceEntry(true)
	case stateBlockSequenceEntry:
		return p.blockSequenceEntry(false)
	case stateFlowSequenceFirstEntry:
		return p.flowSequenceEntry(true)
	case stateFlowSequenceEntry:
		return p.flowSequenceEntry(false)
	case stateFlowMappingFirstKey:
		return p.flowMappingKey(true)
	case stateFlowMappingKey:
		return p.flowMappingKey(false)
	case stateFlowMappingValue:
		return p.flowMappingValue(false)
	case stateIndentlessSequenceEntry:
		return p.indentlessSequenceEntry()
	case stateIndentlessSequenceEntryNode:
		return p.indentlessSequenceEntryNode()
	case stateFlowSequenceEntryMappingKey:
		return p.flowSequenceEntryMappingKey()
	case stateFlowSequenceEntryMappingValue:
		return p.flowSequenceEntryMappingValue()
	case stateFlowSequenceEntryMappingEnd:
		return p.flowSequenceEntryMappingEnd()
	case stateFlowMappingEmptyValue:
		return p.flowMappingValue(true)
	default:
		panic("end state is handled before state-machine dispatch")
	}
}

func (p *parser) streamStart() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenStreamStart {
		span := tok.span
		p.state = stateImplicitDocumentStart
		p.skip()
		return Event{Kind: EventStreamStart}, span, nil
	}
	return Event{}, rawSpan{}, newScanError(tok.span.start, scanErrExpectedStreamStart)
}

func (p *parser) documentStart(implicit bool) (Event, rawSpan, *scanError) {
	for {
		tok, err := p.peekToken()
		if err != nil {
			return Event{}, rawSpan{}, err
		}
		if tok.kind != tokenDocumentEnd {
			break
		}
		p.skip()
	}
	clear(p.anchors)

	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch tok.kind {
	case tokenStreamEnd:
		span := tok.span
		p.state = stateEnd
		p.skip()
		return Event{Kind: EventStreamEnd}, span, nil
	case tokenVersionDirective, tokenTagDirective, tokenReservedDirective, tokenDocumentStart:
		return p.explicitDocumentStart()
	default:
		if implicit {
			span := tok.span
			if _, err := p.parserProcessDirectives(nil, false, make(map[string]struct{})); err != nil {
				return Event{}, rawSpan{}, err
			}
			p.pushState(stateDocumentEnd)
			p.state = stateBlockNode
			return Event{Kind: EventDocumentStart, Explicit: false, Version: nil}, span, nil
		}
		return p.explicitDocumentStart()
	}
}

func (p *parser) parserProcessDirectives(
	version *Version,
	continuing bool,
	documentTagHandles map[string]struct{},
) (*Version, *scanError) {
	var tags map[string]string
	if continuing || p.keepTags {
		tags = p.tags
		p.tags = make(map[string]string)
	} else {
		tags = make(map[string]string)
	}

	for {
		tok, err := p.peekToken()
		if err != nil {
			return nil, err
		}
		if tok.kind != tokenVersionDirective && tok.kind != tokenTagDirective && tok.kind != tokenReservedDirective {
			break
		}
		qt := p.fetchToken()
		switch qt.kind {
		case tokenVersionDirective:
			if version != nil {
				return nil, newScanError(qt.span.start, scanErrDuplicateVersionDirective)
			}
			if qt.major != 1 {
				return nil, newScanError(qt.span.start, scanErrUnsupportedYamlMajorVersion)
			}
			v := Version{Major: qt.major, Minor: qt.minor}
			version = &v
		case tokenTagDirective:
			if _, exists := documentTagHandles[qt.text1]; exists {
				return nil, newScanError(qt.span.start, scanErrDuplicateTagDirective)
			}
			if qt.badNamedHandle {
				return nil, newScanError(qt.span.start, scanErrExpectedTagDirectiveBang)
			}
			if qt.prefixGap != nil {
				return nil, newScanError(*qt.prefixGap, scanErrExpectedWhitespace)
			}
			documentTagHandles[qt.text1] = struct{}{}
			tags[qt.text1] = qt.text2
		case tokenReservedDirective:
			// Reserved directives are ignored per YAML 1.2.2.
		}
	}
	p.tags = tags
	return version, nil
}

func (p *parser) explicitDocumentStart() (Event, rawSpan, *scanError) {
	version, err := p.parserProcessDirectives(nil, false, make(map[string]struct{}))
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenDocumentStart {
		mark := tok.span
		p.pushState(stateDocumentEnd)
		p.state = stateDocumentContent
		p.skip()
		return Event{Kind: EventDocumentStart, Explicit: true, Version: version}, mark, nil
	}
	return Event{}, rawSpan{}, newScanError(tok.span.start, scanErrExpectedDocumentStart)
}

func (p *parser) documentContent() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch tok.kind {
	case tokenVersionDirective, tokenTagDirective, tokenReservedDirective,
		tokenDocumentStart, tokenDocumentEnd, tokenStreamEnd:
		p.popState()
		span := emptyRawSpan(tok.span.start)
		if p.hasLastNonCommentEventEnd {
			span = emptyRawSpan(p.lastNonCommentEventEnd)
		}
		return emptyScalar(), span, nil
	default:
		p.state = stateBlockNode
		return p.parseNode(true, false)
	}
}

func (p *parser) documentEnd() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	explicitEnd := false
	var span rawSpan
	if tok.kind == tokenDocumentEnd {
		explicitEnd = true
		span = tok.span
		p.skip()
	} else if p.hasLastNonCommentEventEnd {
		span = emptyRawSpan(p.lastNonCommentEventEnd)
	} else {
		span = emptyRawSpan(tok.span.start)
	}

	if p.keepTags {
		delete(p.tags, "!!")
		delete(p.tags, "!")
	} else {
		clear(p.tags)
	}

	if explicitEnd {
		p.state = stateImplicitDocumentStart
	} else {
		nextTok, err := p.peekToken()
		if err != nil {
			return Event{}, rawSpan{}, err
		}
		if nextTok.kind == tokenVersionDirective || nextTok.kind == tokenTagDirective || nextTok.kind == tokenReservedDirective {
			return Event{}, rawSpan{}, newScanError(nextTok.span.start, scanErrMissingDocumentEndBeforeDirective)
		}
		p.state = stateDocumentStart
	}
	return Event{Kind: EventDocumentEnd}, span, nil
}

func (p *parser) registerAnchor(name string, mark rawSpan) (int, *scanError) {
	newID := p.anchorIDCount
	if p.anchorIDCount == math.MaxInt {
		return 0, newScanError(mark.start, scanErrAnchorCountOverflow)
	}
	p.anchorIDCount++
	p.anchors[name] = newID
	return newID, nil
}

func (p *parser) parseNode(block, indentlessSequence bool) (Event, rawSpan, *scanError) {
	anchorID := 0
	var tag *Tag
	var tagStart *Marker
	var propertyEnd *Marker

	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch {
	case tok.kind == tokenAlias && anchorID == 0 && tag == nil:
		p.popState()
		qt := p.fetchToken()
		id, ok := p.anchors[qt.text1]
		if !ok {
			return Event{}, rawSpan{}, newScanError(qt.span.start, scanErrUnknownAnchor)
		}
		return Event{Kind: EventAlias, AnchorID: id}, qt.span, nil

	case tok.kind == tokenAnchor && anchorID == 0:
		qt := p.fetchToken()
		id, err := p.registerAnchor(qt.text1, qt.span)
		if err != nil {
			return Event{}, rawSpan{}, err
		}
		anchorID = id
		end := qt.span.end
		propertyEnd = &end

		nextTok, err := p.peekToken()
		if err != nil {
			return Event{}, rawSpan{}, err
		}
		if tag == nil && nextTok.kind == tokenTag {
			tagTok := p.fetchToken()
			ts := tagTok.span.start
			tagStart = &ts
			resolved, err := p.resolveTag(tagTok.span, tagTok.text1, tagTok.text2)
			if err != nil {
				return Event{}, rawSpan{}, err
			}
			tag = resolved
			te := tagTok.span.end
			propertyEnd = &te
		}

	case tok.kind == tokenTag && tag == nil:
		tagTok := p.fetchToken()
		ts := tagTok.span.start
		tagStart = &ts
		te := tagTok.span.end
		propertyEnd = &te
		resolved, err := p.resolveTag(tagTok.span, tagTok.text1, tagTok.text2)
		if err != nil {
			return Event{}, rawSpan{}, err
		}
		tag = resolved

		nextTok, err := p.peekToken()
		if err != nil {
			return Event{}, rawSpan{}, err
		}
		if anchorID == 0 && nextTok.kind == tokenAnchor {
			anchTok := p.fetchToken()
			id, err := p.registerAnchor(anchTok.text1, anchTok.span)
			if err != nil {
				return Event{}, rawSpan{}, err
			}
			anchorID = id
			ae := anchTok.span.end
			propertyEnd = &ae
		}
	}

	tok, err = p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch {
	case tok.kind == tokenBlockEntry && indentlessSequence:
		mark := tok.span
		if err := p.startBlockCollection(mark.start); err != nil {
			return Event{}, rawSpan{}, err
		}
		p.skip()
		p.pendingEmptyScalarSpan = mark
		p.hasPendingEmptyScalarSpan = true
		p.state = stateIndentlessSequenceEntryNode
		return Event{
			Kind:           EventSequenceStart,
			StructureStyle: StructureStyleBlock,
			AnchorID:       anchorID,
			Tag:            tag,
		}, mark.withTagStart(tagStart), nil

	case tok.kind == tokenScalar:
		p.popState()
		qt := p.fetchToken()
		return Event{
			Kind:        EventScalar,
			Value:       qt.text1,
			ScalarStyle: qt.style,
			AnchorID:    anchorID,
			Tag:         tag,
		}, qt.span.withTagStart(tagStart), nil

	case tok.kind == tokenFlowSequenceStart:
		mark := tok.span
		p.state = stateFlowSequenceFirstEntry
		p.skip()
		return Event{
			Kind:           EventSequenceStart,
			StructureStyle: StructureStyleFlow,
			AnchorID:       anchorID,
			Tag:            tag,
		}, mark.withTagStart(tagStart), nil

	case tok.kind == tokenFlowMappingStart:
		mark := tok.span
		p.state = stateFlowMappingFirstKey
		p.skip()
		return Event{
			Kind:           EventMappingStart,
			StructureStyle: StructureStyleFlow,
			AnchorID:       anchorID,
			Tag:            tag,
		}, mark.withTagStart(tagStart), nil

	case tok.kind == tokenBlockSequenceStart && block:
		mark := tok.span
		if err := p.startBlockCollection(mark.start); err != nil {
			return Event{}, rawSpan{}, err
		}
		p.state = stateBlockSequenceFirstEntry
		p.skip()
		return Event{
			Kind:           EventSequenceStart,
			StructureStyle: StructureStyleBlock,
			AnchorID:       anchorID,
			Tag:            tag,
		}, mark.withTagStart(tagStart), nil

	case tok.kind == tokenBlockMappingStart && block:
		mark := tok.span
		if err := p.startBlockCollection(mark.start); err != nil {
			return Event{}, rawSpan{}, err
		}
		p.state = stateBlockMappingFirstKey
		p.skip()
		return Event{
			Kind:           EventMappingStart,
			StructureStyle: StructureStyleBlock,
			AnchorID:       anchorID,
			Tag:            tag,
		}, mark.withTagStart(tagStart), nil

	case tag != nil || anchorID > 0:
		p.popState()
		span := emptyRawSpan(tok.span.start)
		if propertyEnd != nil {
			span = emptyRawSpan(*propertyEnd)
		}
		return emptyScalarWithAnchor(anchorID, tag), span.withTagStart(tagStart), nil

	default:
		var kind scanErrKind
		switch p.state {
		case stateFlowSequenceFirstEntry, stateFlowSequenceEntry:
			kind = scanErrUnexpectedEofFlowSequence
		case stateFlowMappingFirstKey, stateFlowMappingKey, stateFlowMappingValue, stateFlowMappingEmptyValue:
			kind = scanErrUnexpectedEofFlowMapping
		case stateFlowSequenceEntryMappingKey, stateFlowSequenceEntryMappingValue, stateFlowSequenceEntryMappingEnd, stateFlowNode:
			kind = scanErrUnexpectedEofImplicitFlowMapping
		case stateBlockSequenceFirstEntry, stateBlockSequenceEntry, stateBlockNode:
			kind = scanErrUnexpectedEofBlockSequence
		case stateBlockMappingFirstKey, stateBlockMappingKey, stateBlockMappingValue, stateBlockNodeOrIndentlessSequence:
			kind = scanErrUnexpectedEofBlockMapping
		default:
			kind = scanErrExpectedNodeContent
		}
		return Event{}, rawSpan{}, newScanError(tok.span.start, kind)
	}
}

func (p *parser) blockMappingKey(_ bool) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch tok.kind {
	case tokenKey:
		p.pendingKeyIndent = tok.span.start.col
		p.hasPendingKeyIndent = true
		p.skip()
		return p.blockMappingKeyNode()
	case tokenValue:
		mark := tok.span
		p.state = stateBlockMappingValue
		return emptyScalar(), emptyRawSpan(mark.start), nil
	case tokenBlockEnd:
		mark := tok.span
		p.endBlockCollection()
		p.popState()
		p.skip()
		return Event{Kind: EventMappingEnd}, mark, nil
	default:
		return Event{}, rawSpan{}, newScanError(tok.span.start, scanErrExpectedBlockMappingKey)
	}
}

func (p *parser) blockMappingKeyNode() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenKey || tok.kind == tokenValue || tok.kind == tokenBlockEnd {
		p.state = stateBlockMappingValue
		return emptyScalar(), emptyRawSpan(tok.span.start), nil
	}
	return p.deferParseNode(stateBlockNodeOrIndentlessSequence, stateBlockMappingValue, true, true)
}

func (p *parser) blockMappingValue() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenValue {
		mark := tok.span
		p.skip()
		return p.blockMappingValueNodeWithEmptySpan(mark)
	}
	p.state = stateBlockMappingKey
	return emptyScalar(), emptyRawSpan(tok.span.start), nil
}

func (p *parser) blockMappingValueNodeWithEmptySpan(mark rawSpan) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenKey || tok.kind == tokenValue || tok.kind == tokenBlockEnd {
		p.state = stateBlockMappingKey
		return emptyScalar(), mark, nil
	}
	return p.deferParseNode(stateBlockNodeOrIndentlessSequence, stateBlockMappingKey, true, true)
}

func (p *parser) flowMappingKey(first bool) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	var span rawSpan
	if tok.kind == tokenFlowMappingEnd {
		span = tok.span
	} else {
		if !first {
			if tok.kind == tokenFlowEntry {
				p.skip()
			} else {
				return Event{}, rawSpan{}, newScanError(tok.span.start, scanErrExpectedFlowMappingSeparator)
			}
		}
		tok, err = p.peekToken()
		if err != nil {
			return Event{}, rawSpan{}, err
		}
		switch tok.kind {
		case tokenKey:
			p.skip()
			return p.flowMappingKeyNode()
		case tokenValue:
			marker := tok.span
			p.state = stateFlowMappingValue
			return emptyScalar(), emptyRawSpan(marker.start), nil
		case tokenFlowMappingEnd:
			span = tok.span
		default:
			return p.deferParseNode(stateFlowNode, stateFlowMappingEmptyValue, false, false)
		}
	}
	p.popState()
	p.skip()
	return Event{Kind: EventMappingEnd}, span, nil
}

func (p *parser) flowMappingKeyNode() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenValue || tok.kind == tokenFlowEntry || tok.kind == tokenFlowMappingEnd {
		p.state = stateFlowMappingValue
		return emptyScalar(), emptyRawSpan(tok.span.start), nil
	}
	return p.deferParseNode(stateFlowNode, stateFlowMappingValue, false, false)
}

func (p *parser) flowMappingValue(empty bool) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if empty {
		p.state = stateFlowMappingKey
		return emptyScalar(), emptyRawSpan(tok.span.start), nil
	}
	if tok.kind == tokenValue {
		span := tok.span
		p.skip()
		return p.flowMappingValueNodeWithEmptySpan(span)
	}
	p.state = stateFlowMappingKey
	return emptyScalar(), emptyRawSpan(tok.span.start), nil
}

func (p *parser) flowMappingValueNodeWithEmptySpan(mark rawSpan) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenFlowEntry || tok.kind == tokenFlowMappingEnd {
		p.state = stateFlowMappingKey
		return emptyScalar(), mark, nil
	}
	return p.deferParseNode(stateFlowNode, stateFlowMappingKey, false, false)
}

func (p *parser) flowSequenceEntry(first bool) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch {
	case tok.kind == tokenFlowSequenceEnd:
		mark := tok.span
		p.popState()
		p.skip()
		return Event{Kind: EventSequenceEnd}, mark, nil
	case tok.kind == tokenFlowEntry && !first:
		p.skip()
	case !first:
		return Event{}, rawSpan{}, newScanError(tok.span.start, scanErrExpectedFlowSequenceSeparator)
	}

	tok, err = p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch tok.kind {
	case tokenFlowSequenceEnd:
		mark := tok.span
		p.popState()
		p.skip()
		return Event{Kind: EventSequenceEnd}, mark, nil
	case tokenKey:
		mark := tok.span
		p.state = stateFlowSequenceEntryMappingKey
		p.skip()
		return Event{
			Kind:           EventMappingStart,
			StructureStyle: StructureStyleFlow,
		}, mark, nil
	default:
		return p.deferParseNode(stateFlowNode, stateFlowSequenceEntry, false, false)
	}
}

func (p *parser) indentlessSequenceEntry() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenBlockEntry {
		mark := tok.span
		p.skip()
		return p.indentlessSequenceEntryNodeWithEmptySpan(mark)
	}
	p.endBlockCollection()
	p.popState()
	return Event{Kind: EventSequenceEnd}, emptyRawSpan(tok.span.start), nil
}

func (p *parser) indentlessSequenceEntryNode() (Event, rawSpan, *scanError) {
	if !p.hasPendingEmptyScalarSpan {
		panic("indentlessSequenceEntryNode called without pendingEmptyScalarSpan")
	}
	mark := p.pendingEmptyScalarSpan
	p.pendingEmptyScalarSpan = rawSpan{}
	p.hasPendingEmptyScalarSpan = false
	return p.indentlessSequenceEntryNodeWithEmptySpan(mark)
}

func (p *parser) indentlessSequenceEntryNodeWithEmptySpan(mark rawSpan) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch tok.kind {
	case tokenBlockEntry, tokenKey, tokenValue, tokenBlockEnd:
		p.state = stateIndentlessSequenceEntry
		return emptyScalar(), mark, nil
	default:
		return p.deferParseNode(stateBlockNode, stateIndentlessSequenceEntry, true, false)
	}
}

func (p *parser) blockSequenceEntry(_ bool) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	switch tok.kind {
	case tokenBlockEnd:
		mark := tok.span
		p.endBlockCollection()
		p.popState()
		p.skip()
		return Event{Kind: EventSequenceEnd}, mark, nil
	case tokenBlockEntry:
		mark := tok.span
		p.skip()
		return p.blockSequenceEntryNodeWithEmptySpan(mark)
	default:
		return Event{}, rawSpan{}, newScanError(tok.span.start, scanErrExpectedBlockSequenceEntry)
	}
}

func (p *parser) blockSequenceEntryNodeWithEmptySpan(mark rawSpan) (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenBlockEntry || tok.kind == tokenBlockEnd {
		p.state = stateBlockSequenceEntry
		return emptyScalar(), mark, nil
	}
	return p.deferParseNode(stateBlockNode, stateBlockSequenceEntry, true, false)
}

func (p *parser) flowSequenceEntryMappingKey() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenFlowEntry || tok.kind == tokenFlowSequenceEnd {
		p.state = stateFlowSequenceEntryMappingValue
		return emptyScalar(), emptyRawSpan(tok.span.start), nil
	}
	return p.deferParseNode(stateFlowNode, stateFlowSequenceEntryMappingValue, false, false)
}

func (p *parser) flowSequenceEntryMappingValue() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenValue {
		p.skip()
		return p.flowSequenceEntryMappingValueNode()
	}
	p.state = stateFlowSequenceEntryMappingEnd
	return emptyScalar(), emptyRawSpan(tok.span.start), nil
}

func (p *parser) flowSequenceEntryMappingValueNode() (Event, rawSpan, *scanError) {
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	if tok.kind == tokenFlowEntry || tok.kind == tokenFlowSequenceEnd {
		p.state = stateFlowSequenceEntryMappingEnd
		return emptyScalar(), emptyRawSpan(tok.span.start), nil
	}
	return p.deferParseNode(stateFlowNode, stateFlowSequenceEntryMappingEnd, false, false)
}

func (p *parser) flowSequenceEntryMappingEnd() (Event, rawSpan, *scanError) {
	p.state = stateFlowSequenceEntry
	tok, err := p.peekToken()
	if err != nil {
		return Event{}, rawSpan{}, err
	}
	return Event{Kind: EventMappingEnd}, emptyRawSpan(tok.span.start), nil
}

func (p *parser) resolveTag(span rawSpan, handle, suffix string) (*Tag, *scanError) {
	originalHandle := handle
	if handle == "!!" {
		prefix, ok := p.tags["!!"]
		if !ok {
			prefix = "tag:yaml.org,2002:"
		}
		return &Tag{
			Handle:         prefix,
			Suffix:         suffix,
			OriginalHandle: originalHandle,
		}, nil
	}
	if handle == "" && suffix == "!" {
		return &Tag{
			Handle:         "",
			Suffix:         suffix,
			OriginalHandle: originalHandle,
		}, nil
	}
	if !validNamedHandleSpelling(handle) {
		return nil, newScanError(span.start, scanErrInvalidTagTerminator)
	}
	if prefix, ok := p.tags[handle]; ok {
		return &Tag{
			Handle:         prefix,
			Suffix:         suffix,
			OriginalHandle: originalHandle,
		}, nil
	}
	if len(handle) >= 2 && handle[0] == '!' && handle[len(handle)-1] == '!' {
		return nil, newScanError(span.start, scanErrUndeclaredTagHandle)
	}
	return &Tag{
		Handle:         handle,
		Suffix:         suffix,
		OriginalHandle: originalHandle,
	}, nil
}

// Engine wraps the YAML 1.2.2 event parser with original-byte coordinate
// translation and the bounded source-validation pass (spec §7.1, §7.2).
type Engine struct {
	parser      *parser
	input       string
	bom         int
	maxDepth    int
	nativeDepth int
	// bomLines holds, for each line of input that starts with a U+FEFF, the
	// column correction for markers after it (see loc).
	bomLines map[int]*bomLine
}

// bomLine records a line of input that starts with one or more U+FEFF.
type bomLine struct {
	start int // byte offset of the line start in input
	after int // byte offset just after the leading U+FEFF run
	delta int // column correction, valid when known
	known bool
}

// findBOMLines returns the lines of input (1-based, LF, CR and CRLF breaks)
// that start with U+FEFF, or nil if there are none.
func findBOMLines(input string) map[int]*bomLine {
	const bomBytes = "\xEF\xBB\xBF"
	if !strings.Contains(input, bomBytes) {
		return nil
	}
	var out map[int]*bomLine
	line, start := 1, 0
	for {
		if strings.HasPrefix(input[start:], bomBytes) {
			after := start
			for strings.HasPrefix(input[after:], bomBytes) {
				after += len(bomBytes)
			}
			if out == nil {
				out = make(map[int]*bomLine)
			}
			out[line] = &bomLine{start: start, after: after}
		}
		i := strings.IndexAny(input[start:], "\r\n")
		if i < 0 {
			return out
		}
		next := start + i + 1
		if input[start+i] == '\r' && next < len(input) && input[next] == '\n' {
			next++
		}
		line, start = line+1, next
	}
}

// New constructs an Engine over a BOM-stripped UTF-8 string and its BOM byte
// length (0 or 3).
func New(input string, bom int, opts Options) *Engine {
	nativeDepth := opts.Limits.MaxDepth + simpleKeyMaxLookahead + 2
	return &Engine{
		parser:      newParser(input, nativeDepth),
		input:       input,
		bom:         bom,
		maxDepth:    opts.Limits.MaxDepth,
		nativeDepth: nativeDepth,
		bomLines:    findBOMLines(input),
	}
}

// SyntaxPass executes the bounded source-validation pass (spec §7.1 phase 4),
// checking combined block and flow collection depth against MaxDepth in
// yielded event/error order before node construction without consuming the
// primary event iterator.
func (e *Engine) SyntaxPass() *Error {
	p := newParser(e.input, e.nativeDepth)
	depth := 0
	for {
		ev, raw, ok, sErr := p.nextEvent()
		if sErr != nil {
			return e.scanErr(sErr)
		}
		if !ok {
			return nil
		}
		switch ev.Kind {
		case EventScalar:
			if err := e.checkTagIdentity(ev.Tag, raw); err != nil {
				return err
			}
		case EventSequenceStart, EventMappingStart:
			depth++
			if depth > e.maxDepth {
				start, err := e.loc(raw.start)
				if err != nil {
					return err
				}
				return newLimitError(LimitMaxDepth, uint64(e.maxDepth), start)
			}
			if err := e.checkTagIdentity(ev.Tag, raw); err != nil {
				return err
			}
		case EventSequenceEnd, EventMappingEnd:
			if depth == 0 {
				return newInternalError("source depth underflow")
			}
			depth--
		case EventDocumentStart, EventDocumentEnd, EventStreamEnd:
			if depth != 0 {
				return newInternalError("unbalanced source document")
			}
		}
	}
}

// InvalidTagIdentityMessage is the diagnostic for a resolved tag identity that
// is neither a local tag nor a global tag URI (spec §4.4, §7.1).
const InvalidTagIdentityMessage = "syntax error: resolved tag is neither a local tag nor a global tag URI"

// validNamedHandleSpelling reports whether a tag handle is primary "!",
// secondary "!!", or a named handle "!" + [0-9A-Za-z-]+ + "!" (YAML 1.2.2
// productions [38], [92]). The scanner's word class also admits '_', which
// is not an ns-word-char.
func validNamedHandleSpelling(handle string) bool {
	if handle == "!" || handle == "!!" || len(handle) < 3 || handle[0] != '!' || handle[len(handle)-1] != '!' {
		return true
	}
	for i := 1; i < len(handle)-1; i++ {
		c := handle[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-') {
			return false
		}
	}
	return true
}

// ValidResolvedTagIdentity reports whether a resolved, percent-decoded tag
// identity other than the non-specific "!" is a local tag ("!" plus at least
// one character) or starts with an RFC 3986 §3.1 scheme followed by ':'
// (YAML 1.2.2 §6.9.1). Core Schema URIs satisfy the scheme rule.
func ValidResolvedTagIdentity(uri string) bool {
	if strings.HasPrefix(uri, "!") {
		return len(uri) >= 2
	}
	idx := strings.IndexByte(uri, ':')
	if idx <= 0 {
		return false
	}
	c0 := uri[0]
	if !((c0 >= 'A' && c0 <= 'Z') || (c0 >= 'a' && c0 <= 'z')) {
		return false
	}
	for i := 1; i < idx; i++ {
		b := uri[i]
		if !((b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '+' || b == '-' || b == '.') {
			return false
		}
	}
	return true
}

// checkTagIdentity applies the §7.1 resolved-tag identity check to a node
// event's tag. The non-specific "!" keeps its own resolution path.
func (e *Engine) checkTagIdentity(t *Tag, raw rawSpan) *Error {
	if t == nil {
		return nil
	}
	at := raw.start
	if raw.tagStart != nil {
		at = *raw.tagStart
	}
	if t.Handle == "" && t.Suffix == "!" {
		// Only the bare "!" token is non-specific; a verbatim "!<!>" is a
		// specific tag whose identity is "!" alone (YAML 1.2.2 Example 6.25).
		if !strings.HasPrefix(e.input[at.byteOffset:], "!<") {
			return nil
		}
	} else if ValidResolvedTagIdentity(t.String()) {
		return nil
	}
	loc, err := e.loc(at)
	if err != nil {
		return err
	}
	out := newSourceError(ErrorKindSyntax, loc, InvalidTagIdentityMessage)
	out.Syntax = SyntaxInvalidGlobalTagCharacter
	return out
}

// Next yields the next parser Event and translated EventSpan. When the stream
// is exhausted, ok is false and err is nil.
func (e *Engine) Next() (Event, EventSpan, bool, *Error) {
	ev, raw, ok, sErr := e.parser.nextEvent()
	if sErr != nil {
		return Event{}, EventSpan{}, false, e.scanErr(sErr)
	}
	if !ok {
		return Event{}, EventSpan{}, false, nil
	}
	span, err := e.span(raw)
	if err != nil {
		return Event{}, EventSpan{}, false, err
	}
	if ev.Kind == EventScalar && (ev.ScalarStyle == ScalarStyleLiteral || ev.ScalarStyle == ScalarStyleFolded) &&
		blockScalarEOFLineFeed(e.input, raw, ev.Value) {
		ev.Value = ev.Value[:len(ev.Value)-1]
	}
	return ev, span, true, nil
}

// blockScalarEOFLineFeed reports whether the scanner appended a line feed
// that is not in the source to a block scalar ending at end of input. The
// engine adds one when the scalar's last content line ends at end of input,
// and for a keep scalar with no content lines whose only line break is the
// header's, followed by blanks. YAML 1.2.2 production [165] matches end of
// input without a line break, so spec §7.2 adds none at end of input.
func blockScalarEOFLineFeed(input string, raw rawSpan, value string) bool {
	if len(input) == 0 || len(value) == 0 || value[len(value)-1] != '\n' {
		return false
	}
	if !raw.end.hasByteOffset || raw.end.byteOffset != len(input) || !raw.start.hasByteOffset {
		return false
	}
	last := input[len(input)-1]
	if last == '\n' || last == '\r' {
		return false
	}
	lineStart := strings.LastIndexAny(input, "\r\n") + 1
	for i := lineStart; i < len(input); i++ {
		if input[i] != ' ' && input[i] != '\t' {
			// The last line has content, so the scalar's last content line
			// ends at end of input.
			return true
		}
	}
	// A blanks-only last line. The keep scalar with no content lines, whose
	// only break is the header's, gets a line feed.
	breaks := 0
	for i := raw.start.byteOffset; i < len(input); i++ {
		switch input[i] {
		case '\n':
			breaks++
		case '\r':
			breaks++
			if i+1 < len(input) && input[i+1] == '\n' {
				i++
			}
		}
	}
	if breaks == 1 && value == "\n" {
		return true
	}
	// Otherwise the last line is a content line, and gets a line feed, when it
	// is longer than the content indentation n (YAML 1.2.2 [171]). The scalar's
	// span starts on its first content line, which the value holds after one
	// line feed per leading empty line; n is that line's leading spaces minus
	// the value's leading spaces there.
	rest := strings.TrimLeft(value, "\n")
	if rest == "" {
		return false
	}
	first := strings.LastIndexAny(input[:raw.start.byteOffset], "\r\n") + 1
	lead := func(s string) int {
		i := 0
		for i < len(s) && s[i] == ' ' {
			i++
		}
		return i
	}
	n := lead(input[first:]) - lead(rest)
	if n < 0 {
		return false
	}
	return len(input)-lineStart > n
}

func (e *Engine) loc(m Marker) (Location, *Error) {
	if !m.hasByteOffset {
		return Location{}, newInternalError("parser emitted a marker without a byte offset on slice input")
	}
	column := m.col + 1
	// Spec §7.2 counts columns in Unicode scalar values from the line start;
	// only the stripped initial BOM is not a column. The scanner skips a
	// document-prefix U+FEFF at the start of a line without counting it, so
	// a marker after such a run is corrected by the run's skipped length,
	// measured once per line.
	if bl := e.bomLines[m.line]; bl != nil && m.byteOffset >= bl.after {
		if !bl.known {
			bl.delta = utf8.RuneCountInString(e.input[bl.start:m.byteOffset]) + 1 - column
			bl.known = true
		}
		column += bl.delta
	}
	return Location{
		ByteOffset: m.byteOffset + e.bom,
		Line:       m.line,
		Column:     column,
	}, nil
}

func (e *Engine) span(s rawSpan) (EventSpan, *Error) {
	start, err := e.loc(s.start)
	if err != nil {
		return EventSpan{}, err
	}
	end, err := e.loc(s.end)
	if err != nil {
		return EventSpan{}, err
	}
	var tagStart *Location
	if s.tagStart != nil {
		ts, err := e.loc(*s.tagStart)
		if err != nil {
			return EventSpan{}, err
		}
		tagStart = &ts
	}
	return EventSpan{
		Span:      Span{Start: start, End: end},
		TagStart:  tagStart,
		Indent:    s.indent,
		HasIndent: s.hasIndent,
	}, nil
}

func (e *Engine) scanErr(err *scanError) *Error {
	loc, locErr := e.loc(err.mark)
	if locErr != nil {
		return locErr
	}
	detail := err.info()
	syntax := func(sk SyntaxKind) *Error {
		out := newSourceError(ErrorKindSyntax, loc, fmt.Sprintf("syntax error: %s", detail))
		out.Syntax = sk
		out.EngineDetail = detail
		return out
	}

	switch err.kind {
	case scanErrUnknownAnchor:
		out := newSourceError(ErrorKindUnknownAnchor, loc, "unknown anchor")
		out.EngineDetail = detail
		return out
	case scanErrUnsupportedYamlMajorVersion:
		out := newSourceError(ErrorKindUnsupportedYamlVersion, loc, "unsupported YAML version")
		out.EngineDetail = detail
		return out
	case scanErrRecursionLimitExceeded:
		out := newLimitError(LimitMaxDepth, uint64(e.maxDepth), loc)
		out.EngineDetail = detail
		return out
	case scanErrInputOffsetsWithoutSlice:
		return newInternalError("parser input offsets had no backing slice")

	case scanErrUnexpectedEofFlowSequence:
		return syntax(SyntaxUnexpectedEofFlowSequence)
	case scanErrUnexpectedEofFlowMapping:
		return syntax(SyntaxUnexpectedEofFlowMapping)
	case scanErrUnexpectedEofImplicitFlowMapping:
		return syntax(SyntaxUnexpectedEofImplicitFlowMapping)
	case scanErrUnexpectedEofBlockSequence:
		return syntax(SyntaxUnexpectedEofBlockSequence)
	case scanErrUnexpectedEofBlockMapping:
		return syntax(SyntaxUnexpectedEofBlockMapping)
	case scanErrUnexpectedEof:
		return syntax(SyntaxUnexpectedEof)
	case scanErrExpectedStreamStart:
		return syntax(SyntaxExpectedStreamStart)
	case scanErrDuplicateVersionDirective:
		return syntax(SyntaxDuplicateVersionDirective)
	case scanErrDuplicateTagDirective:
		return syntax(SyntaxDuplicateTagDirective)
	case scanErrExpectedDocumentStart:
		return syntax(SyntaxExpectedDocumentStart)
	case scanErrMissingDocumentEndBeforeDirective:
		return syntax(SyntaxMissingDocumentEndBeforeDirective)
	case scanErrAnchorCountOverflow:
		return syntax(SyntaxAnchorCountOverflow)
	case scanErrExpectedNodeContent:
		return syntax(SyntaxExpectedNodeContent)
	case scanErrExpectedBlockMappingKey:
		return syntax(SyntaxExpectedBlockMappingKey)
	case scanErrExpectedFlowMappingSeparator:
		return syntax(SyntaxExpectedFlowMappingSeparator)
	case scanErrExpectedFlowSequenceSeparator:
		return syntax(SyntaxExpectedFlowSequenceSeparator)
	case scanErrExpectedBlockSequenceEntry:
		return syntax(SyntaxExpectedBlockSequenceEntry)
	case scanErrUndeclaredTagHandle:
		return syntax(SyntaxUndeclaredTagHandle)
	case scanErrExpectedTagBang:
		return syntax(SyntaxExpectedTagBang)
	case scanErrExpectedTagDirectiveBang:
		return syntax(SyntaxExpectedTagDirectiveBang)
	case scanErrInvalidGlobalTagCharacter:
		return syntax(SyntaxInvalidGlobalTagCharacter)
	case scanErrSimpleKeyExpected:
		return syntax(SyntaxSimpleKeyExpected)
	case scanErrInvalidSimpleKey:
		return syntax(SyntaxInvalidSimpleKey)
	case scanErrInvalidDocumentEnd:
		return syntax(SyntaxInvalidDocumentEnd)
	case scanErrInvalidIndentation:
		return syntax(SyntaxInvalidIndentation)
	case scanErrBomInsideDocument:
		return syntax(SyntaxBomInsideDocument)
	case scanErrUnexpectedCharacter:
		return syntax(SyntaxUnexpectedCharacter)
	case scanErrTabNotAllowed:
		return syntax(SyntaxTabNotAllowed)
	case scanErrTabInBlockIndentation:
		return syntax(SyntaxTabInBlockIndentation)
	case scanErrCommentInterceptedScalar:
		return syntax(SyntaxCommentInterceptedScalar)
	case scanErrExpectedWhitespace:
		return syntax(SyntaxExpectedWhitespace)
	case scanErrCommentNotSeparated:
		return syntax(SyntaxCommentNotSeparated)
	case scanErrInvalidDirectiveTerminator:
		return syntax(SyntaxInvalidDirectiveTerminator)
	case scanErrMissingYamlVersionSeparator:
		return syntax(SyntaxMissingYamlVersionSeparator)
	case scanErrMissingDirectiveName:
		return syntax(SyntaxMissingDirectiveName)
	case scanErrInvalidDirectiveName:
		return syntax(SyntaxInvalidDirectiveName)
	case scanErrDirectiveByteLimitExceeded:
		return syntax(SyntaxDirectiveByteLimitExceeded)
	case scanErrTooManyReservedDirectiveParams:
		return syntax(SyntaxTooManyReservedDirectiveParams)
	case scanErrYamlVersionTooLong:
		return syntax(SyntaxYamlVersionTooLong)
	case scanErrMissingYamlVersion:
		return syntax(SyntaxMissingYamlVersion)
	case scanErrInvalidTagDirectiveTerminator:
		return syntax(SyntaxInvalidTagDirectiveTerminator)
	case scanErrInvalidTagTerminator:
		return syntax(SyntaxInvalidTagTerminator)
	case scanErrMissingTagUri:
		return syntax(SyntaxMissingTagUri)
	case scanErrUnclosedVerbatimTag:
		return syntax(SyntaxUnclosedVerbatimTag)
	case scanErrInvalidTagEscape:
		return syntax(SyntaxInvalidTagEscape)
	case scanErrInvalidTagUtf8LeadingByte:
		return syntax(SyntaxInvalidTagUtf8LeadingByte)
	case scanErrInvalidTagUtf8TrailingByte:
		return syntax(SyntaxInvalidTagUtf8TrailingByte)
	case scanErrInvalidTagUtf8:
		return syntax(SyntaxInvalidTagUtf8)
	case scanErrMissingAnchorOrAliasName:
		return syntax(SyntaxMissingAnchorOrAliasName)
	case scanErrMisplacedFlowCollectionEnd:
		return syntax(SyntaxMisplacedFlowCollectionEnd)
	case scanErrMismatchedFlowCollectionEnd:
		return syntax(SyntaxMismatchedFlowCollectionEnd)
	case scanErrUnclosedFlowCollection:
		return syntax(SyntaxUnclosedFlowCollection)
	case scanErrBlockEntryInFlowCollection:
		return syntax(SyntaxBlockEntryInFlowCollection)
	case scanErrBlockSequenceEntryNotAllowed:
		return syntax(SyntaxBlockSequenceEntryNotAllowed)
	case scanErrInvalidBlockEntryWhitespace:
		return syntax(SyntaxInvalidBlockEntryWhitespace)
	case scanErrZeroBlockScalarIndent:
		return syntax(SyntaxZeroBlockScalarIndent)
	case scanErrInvalidBlockScalarHeader:
		return syntax(SyntaxInvalidBlockScalarHeader)
	case scanErrTabAtBlockScalarStart:
		return syntax(SyntaxTabAtBlockScalarStart)
	case scanErrInvalidBlockScalarIndent:
		return syntax(SyntaxInvalidBlockScalarIndent)
	case scanErrDocumentIndicatorInQuotedScalar:
		return syntax(SyntaxDocumentIndicatorInQuotedScalar)
	case scanErrUnclosedQuotedScalar:
		return syntax(SyntaxUnclosedQuotedScalar)
	case scanErrTabInIndentation:
		return syntax(SyntaxTabInIndentation)
	case scanErrInvalidQuotedScalarIndent:
		return syntax(SyntaxInvalidQuotedScalarIndent)
	case scanErrInvalidTrailingSingleQuotedScalar:
		return syntax(SyntaxInvalidTrailingSingleQuotedScalar)
	case scanErrInvalidTrailingDoubleQuotedScalar:
		return syntax(SyntaxInvalidTrailingDoubleQuotedScalar)
	case scanErrUnknownQuotedScalarEscape:
		return syntax(SyntaxUnknownQuotedScalarEscape)
	case scanErrInvalidQuotedScalarHexEscape:
		return syntax(SyntaxInvalidQuotedScalarHexEscape)
	case scanErrInvalidLowSurrogateHexEscape:
		return syntax(SyntaxInvalidLowSurrogateHexEscape)
	case scanErrInvalidLowSurrogate:
		return syntax(SyntaxInvalidLowSurrogate)
	case scanErrMissingLowSurrogate:
		return syntax(SyntaxMissingLowSurrogate)
	case scanErrUnpairedLowSurrogate:
		return syntax(SyntaxUnpairedLowSurrogate)
	case scanErrInvalidUnicodeEscape:
		return syntax(SyntaxInvalidUnicodeEscape)
	case scanErrInvalidFlowScalarIndent:
		return syntax(SyntaxInvalidFlowScalarIndent)
	case scanErrPlainScalarStartsWithDashFlowIndicator:
		return syntax(SyntaxPlainScalarStartsWithDashFlowIndicator)
	case scanErrTabInPlainScalar:
		return syntax(SyntaxTabInPlainScalar)
	case scanErrUnexpectedEndOfPlainScalar:
		return syntax(SyntaxUnexpectedEndOfPlainScalar)
	case scanErrMappingKeyNotAllowed:
		return syntax(SyntaxMappingKeyNotAllowed)
	case scanErrFlowMappingValueAdjacentCollection:
		return syntax(SyntaxFlowMappingValueAdjacentCollection)
	case scanErrInvalidMappingValueWhitespace:
		return syntax(SyntaxInvalidMappingValueWhitespace)
	case scanErrInvalidColonPlacement:
		return syntax(SyntaxInvalidColonPlacement)
	case scanErrMappingValueNotAllowed:
		return syntax(SyntaxMappingValueNotAllowed)
	default:
		return newInternalError("unclassified parser error kind")
	}
}
