package provider

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// Chat-compatible gateways can send visible or opaque reasoning details.
// Preserve and merge supported wire objects for tool continuation. Their size
// is governed by the conversation Worker, not a separate replay byte ceiling.

type chatReasoningDetails struct {
	items     []map[string]json.RawMessage
	sizes     []int
	bytes     int
	fragments int
}

func chatMessagesWithReasoningDetails(messages []ChatMessage, providerID string) ([]map[string]any, error) {
	out := make([]map[string]any, 0, len(messages))
	for _, message := range messages {
		item := map[string]any{"role": message.Role, "content": message.Content}
		images, err := imagePayloads(message)
		if err != nil {
			return nil, err
		}
		if len(images) > 0 {
			parts := []any{}
			if message.Content != "" {
				parts = append(parts, map[string]any{"type": "text", "text": message.Content})
			}
			for _, url := range images {
				parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]any{"url": url}})
			}
			item["content"] = parts
		}
		if message.Role == "assistant" && len(message.ToolCalls) > 0 && message.Content == "" {
			item["content"] = nil
		}
		if message.ToolCallID != "" {
			item["tool_call_id"] = message.ToolCallID
		}
		if len(message.ToolCalls) > 0 {
			item["tool_calls"] = message.ToolCalls
		}
		if len(message.ReasoningDetails) > 0 {
			if message.Role != "assistant" {
				return nil, errors.New("reasoning_details require an assistant message")
			}
			var details chatReasoningDetails
			for _, raw := range message.ReasoningDetails {
				wrapped := append(append([]byte{'['}, raw...), ']')
				if _, err := details.add(wrapped); err != nil {
					return nil, err
				}
			}
			item["reasoning_details"] = message.ReasoningDetails
		}
		if message.ReasoningText != "" {
			if message.Role != "assistant" {
				return nil, errors.New("reasoning replay text requires an assistant message")
			}
			field, err := chatReasoningReplayField(providerID, message)
			if err != nil {
				return nil, err
			}
			if field != "" {
				item[field] = message.ReasoningText
			}
		}
		out = append(out, item)
	}
	return out, nil
}

func chatReasoningReplayField(providerID string, message ChatMessage) (string, error) {
	switch message.ReasoningField {
	case "", "reasoning_content", "reasoning", "reasoning_text":
	default:
		return "", errors.New("unsupported model reasoning replay field")
	}
	if moonshotProvider(providerID) || alibabaProvider(providerID) {
		return "reasoning_content", nil
	}
	if message.ReasoningField != "" {
		return message.ReasoningField, nil
	}
	if hasKimiReasoningDetail(message.ReasoningDetails) {
		return "reasoning_content", nil
	}
	if openRouterStyleProvider(providerID) {
		return "reasoning", nil
	}
	if len(message.ReasoningDetails) == 0 {
		return "reasoning_content", nil
	}
	return "", nil
}

func alibabaProvider(id string) bool {
	switch id {
	case "alibaba", "alibaba-cn", "alibaba-coding-plan", "alibaba-coding-plan-cn", "alibaba-token-plan", "alibaba-token-plan-cn":
		return true
	}
	return false
}

func openRouterStyleProvider(id string) bool {
	return id == "openrouter" || id == "standardcompute"
}

func moonshotProvider(id string) bool {
	switch id {
	case "moonshotai", "moonshotai-cn", "kimi-for-coding", "kimi-code-plan-cn", "kimi-code-plan-global":
		return true
	}
	return false
}

func hasKimiReasoningDetail(items []json.RawMessage) bool {
	for _, raw := range items {
		var item struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &item) == nil && (item.Type == "summary" || item.Type == "encrypted") {
			return true
		}
	}
	return false
}

type chatReasoningDetailDelta struct {
	text    string
	summary string
}

// chatReasoningStream reconciles plain-text reasoning fields and structured
// reasoning_details across a streamed chat turn. Full wire details are always
// retained separately for replay; this selector only decides what visible
// reasoning text should be emitted.
type chatReasoningStream struct {
	plain, detail chatReasoningCursor
	plainSeen     bool
	detailSeen    bool
	plainAhead    string
}

func (s *chatReasoningStream) next(emitted, plain string, details chatReasoningDetailDelta, replyStarted bool) string {
	// Structured reasoning.text takes precedence over same-chunk plain reasoning
	// mirrors (for example OpenRouter sending both delta.reasoning and
	// reasoning_details[].text). Once reply text has started, late
	// reasoning_details stay replay-only instead of rendering below the reply.
	if !replyStarted && details.text != "" {
		s.detailSeen = true
		visible := s.detail.advance(emitted, details.text)
		if plain != "" || s.plainAhead != "" {
			s.syncSimultaneousPlain(emitted, visible, plain)
		}
		return visible
	}
	if plain != "" {
		s.plainSeen = true
		s.plainAhead = ""
		return s.plain.advance(emitted, plain)
	}
	// Summary entries (reasoning.summary / summary) are fallback-only: suppress
	// them once primary reasoning (plain text or reasoning.text) was emitted or
	// after reply text has started.
	if !replyStarted && details.summary != "" && !s.plainSeen && !s.detailSeen {
		return details.summary
	}
	return ""
}

// Account for a simultaneous plain mirror without emitting it. Keep its own
// offset (and any buffered lead when plain splits ahead of detail) so later
// switches do not duplicate or swallow legitimate repeats.
func (s *chatReasoningStream) syncSimultaneousPlain(emitted, visible, plain string) {
	head := emitted[s.plain.pos:]
	match := func(candidate string) bool {
		if hasPrefixConcat(head, visible, candidate) {
			s.plain.reset(s.plain.pos + len(candidate))
			s.plainAhead = ""
			return true
		}
		if rest, ok := cutPrefixConcat(candidate, head, visible); ok {
			s.plain.reset(len(emitted) + len(visible))
			s.plainAhead = rest
			return true
		}
		return false
	}
	if s.plainAhead != "" {
		if match(s.plainAhead + plain) {
			return
		}
		s.plainAhead = ""
	}
	if plain != "" {
		match(plain)
	}
}

// A channel compares new text only with visible bytes it has not yet accounted
// for. A possible mirror can span chunks; its matched prefix is retained as
// offsets until the complete overlap is confirmed or the text diverges.
type chatReasoningCursor struct {
	start, pos, end int
}

func (c *chatReasoningCursor) reset(pos int) {
	*c = chatReasoningCursor{start: pos, pos: pos, end: pos}
}

func (c *chatReasoningCursor) advance(emitted, incoming string) string {
	for incoming != "" {
		if c.pos == c.end {
			c.end = len(emitted)
		}
		remaining := emitted[c.pos:c.end]
		if rest, ok := strings.CutPrefix(incoming, remaining); ok {
			c.reset(c.end)
			incoming = rest
			if c.pos < len(emitted) {
				// The other channel emitted more while this mirror was pending.
				continue
			}
		} else if strings.HasPrefix(remaining, incoming) {
			c.pos += len(incoming)
			return ""
		} else {
			// A shared prefix alone was not proof of a duplicate.
			incoming = emitted[c.start:c.pos] + incoming
		}
		c.reset(len(emitted) + len(incoming))
		return incoming
	}
	return ""
}

func hasPrefixConcat(head, tail, prefix string) bool {
	if len(prefix) <= len(head) {
		return strings.HasPrefix(head, prefix)
	}
	return strings.HasPrefix(prefix, head) && strings.HasPrefix(tail, prefix[len(head):])
}

func cutPrefixConcat(s, head, tail string) (string, bool) {
	rest, ok := strings.CutPrefix(s, head)
	if !ok {
		return "", false
	}
	return strings.CutPrefix(rest, tail)
}

func (d *chatReasoningDetails) add(raw json.RawMessage) (chatReasoningDetailDelta, error) {
	var incoming []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &incoming); err != nil || incoming == nil {
		return chatReasoningDetailDelta{}, errors.New("invalid model reasoning_details")
	}
	var visible chatReasoningDetailDelta
	for _, item := range incoming {
		d.fragments++
		if item == nil {
			return chatReasoningDetailDelta{}, errors.New("invalid model reasoning detail")
		}
		var kind string
		if json.Unmarshal(item["type"], &kind) != nil {
			return chatReasoningDetailDelta{}, errors.New("model reasoning detail lacks a type")
		}
		var field string
		switch kind {
		case "reasoning.text":
			field = "text"
		case "reasoning.summary", "summary":
			field = "summary"
		case "reasoning.encrypted":
			field = "data"
		case "encrypted":
			field = "encrypted"
		default:
			return chatReasoningDetailDelta{}, fmt.Errorf("unsupported model reasoning detail %q", kind)
		}
		var content string
		if value, present := item[field]; present {
			if json.Unmarshal(value, &content) != nil {
				return chatReasoningDetailDelta{}, errors.New("invalid model reasoning detail content")
			}
		} else if kind == "reasoning.encrypted" || kind == "encrypted" {
			return chatReasoningDetailDelta{}, errors.New("invalid model reasoning detail content")
		}
		switch kind {
		case "reasoning.text":
			visible.text += content
		case "reasoning.summary", "summary":
			visible.summary += content
		}
		// A streamed delta is not an independent reasoning block. Merge before
		// retaining history, without mutating accepted state on an encoding error.
		target := d.mergeTarget(item)
		candidate := item
		oldBytes := 0
		if target >= 0 {
			candidate = make(map[string]json.RawMessage, len(d.items[target]))
			for key, value := range d.items[target] {
				candidate[key] = value
			}
			mergeChatReasoningDetail(candidate, item)
			oldBytes = d.sizes[target]
		}
		encoded, err := json.Marshal(candidate)
		if err != nil {
			return chatReasoningDetailDelta{}, errors.New("invalid model reasoning detail")
		}
		d.bytes += len(encoded) - oldBytes
		if target >= 0 {
			d.items[target], d.sizes[target] = candidate, len(encoded)
		} else {
			d.items = append(d.items, candidate)
			d.sizes = append(d.sizes, len(encoded))
		}
	}
	return visible, nil
}

func (d *chatReasoningDetails) replay() ([]json.RawMessage, error) {
	out := make([]json.RawMessage, 0, len(d.items))
	for _, item := range d.items {
		copy := make(map[string]json.RawMessage, len(item))
		for key, value := range item {
			if key == "index" {
				var kind string
				_ = json.Unmarshal(item["type"], &kind)
				if kind == "summary" || kind == "encrypted" {
					continue // Kimi's index is a streaming position, not replay content.
				}
			}
			copy[key] = value
		}
		encoded, err := json.Marshal(copy)
		if err != nil {
			return nil, err
		}
		out = append(out, encoded)
	}
	return out, nil
}

func (d *chatReasoningDetails) mergeTarget(current map[string]json.RawMessage) int {
	for i := len(d.items) - 1; i >= 0; i-- {
		previous := d.items[i]
		// Nonadjacent fragments require an explicit shared identity. Anonymous
		// blocks can only continue their immediate predecessor.
		if i != len(d.items)-1 {
			identified := false
			for _, key := range []string{"id", "index"} {
				value := string(current[key])
				if value != "" && value != "null" && value != `""` && value == string(previous[key]) {
					identified = true
				}
			}
			if !identified {
				continue
			}
		}
		if compatibleChatReasoningDetail(previous, current) {
			return i
		}
	}
	return -1
}

func mergeChatReasoningDetail(previous, current map[string]json.RawMessage) bool {
	if !compatibleChatReasoningDetail(previous, current) {
		return false
	}
	var kind string
	_ = json.Unmarshal(current["type"], &kind)
	field := "text"
	if kind != "reasoning.text" {
		field = "summary"
	}
	var old, next string
	_ = json.Unmarshal(previous[field], &old)
	_ = json.Unmarshal(current[field], &next)
	combined, _ := json.Marshal(old + next)
	for key, value := range current {
		if key != field && len(value) > 0 && string(value) != "null" && string(value) != `""` {
			previous[key] = value
		}
	}
	previous[field] = combined
	return true
}

func compatibleChatReasoningDetail(previous, current map[string]json.RawMessage) bool {
	var kind string
	_ = json.Unmarshal(current["type"], &kind)
	if kind != "reasoning.text" && kind != "reasoning.summary" && kind != "summary" || string(previous["type"]) != string(current["type"]) {
		return false
	}
	for _, field := range []string{"id", "index", "format", "signature"} {
		old, next := string(previous[field]), string(current[field])
		if old != "" && old != "null" && next != "" && next != "null" && old != next {
			return false
		}
	}
	return true
}
