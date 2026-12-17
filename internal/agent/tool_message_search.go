package agent

import (
	"context"
	"errors"
	"strings"

	"vista/internal/provider"
	"vista/internal/store"
)

var searchMessagesSchema = map[string]any{"type": "function", "function": map[string]any{
	"name":        "search_messages",
	"description": "Find saved messages and published task reports by a case-insensitive literal keyword or phrase, including short Chinese terms. Searches this workspace, including closed conversations; set sessionId to narrow it. Results follow visible history versions and include a short untrusted excerpt and a readRef to pass unchanged to read_session. Copy nextCursor unchanged with the same query to continue, even if the current page found nothing. Does not search attachments or unsaved streaming output.",
	"parameters": map[string]any{"type": "object", "properties": map[string]any{
		"query": map[string]any{"type": "string"}, "sessionId": map[string]any{"type": "string"}, "limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 20},
		"cursor": map[string]any{"type": "object", "properties": map[string]any{"row": map[string]any{"type": "integer", "minimum": 1}, "offset": map[string]any{"type": "integer", "minimum": 0}, "messageId": map[string]any{"type": "string"}, "reportOrigin": map[string]any{"type": "string"}}, "required": []string{"row"}},
	}, "required": []string{"query"}},
}}

func (r *toolRuntime) searchMessages(ctx context.Context, call provider.ToolCall) (string, error) {
	var input struct {
		Query, SessionID string
		Limit            int
		Cursor           store.MessageSearchCursor
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	if id := input.SessionID; id != "" && id != r.parent.SessionID && !canonicalSessionID(id) {
		return "", errors.New("invalid session ID")
	}
	if input.Limit == 0 {
		input.Limit = 8
	}
	if strings.TrimSpace(input.Query) == "" {
		return "", errors.New("query is required")
	}
	db, err := openSessionStore(ctx)
	if err != nil {
		return "", err
	}
	defer db.Close()
	page, err := db.SearchMessages(ctx, store.MessageSearchQuery{Query: input.Query, Session: input.SessionID, Current: r.parent.SessionID, CurrentBefore: r.parent.MessageSequence, Limit: input.Limit, Cursor: input.Cursor})
	if err != nil {
		return "", err
	}
	type match struct {
		store.MessageSearchHit
		ReadRef string `json:"readRef"`
	}
	matches := make([]match, 0, len(page.Matches))
	for _, hit := range page.Matches {
		ref := messageReadRef(hit.SessionID, hit.Sequence)
		if hit.Report != nil {
			ref = reportReadRef(hit.SessionID, hit.Report)
		}
		matches = append(matches, match{hit, ref})
	}
	return marshalResult(struct {
		Matches []match                    `json:"matches"`
		Next    *store.MessageSearchCursor `json:"nextCursor,omitempty"`
	}{matches, page.Next})
}
