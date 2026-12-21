package store

import (
	"context"
	"errors"
	"math"
	"strings"
	"unicode/utf8"
)

// ConversationAnchor is a lightweight index entry for one visible user message.
// Clients use it to navigate directly to any turn without loading intervening
// history pages or execution traces.
type ConversationAnchor struct {
	ID        string `json:"id"`
	Sequence  int64  `json:"sequence"`
	Preview   string `json:"preview"`
	CreatedAt string `json:"createdAt"`
}

// ConversationMessageWindow is a contiguous display slice with exact boundaries
// at one history revision. It does not advance the durable event stream.
type ConversationMessageWindow struct {
	Messages         []Message         `json:"messages"`
	HasOlder         bool              `json:"hasOlder"`
	HasNewer         bool              `json:"hasNewer"`
	RevertedSequence int64             `json:"revertedSequence"`
	Results          []Event           `json:"-"`
	Boundaries       map[string]int64  `json:"-"`
	Efforts          map[string]string `json:"-"`
}

const maxAnchorPreviewRunes = 120

// UserMessageAnchors returns the visible user-message anchor index in ascending
// sequence order, honoring branches, frozen history ranges, and rollbacks.
func (s *Store) UserMessageAnchors(ctx context.Context, sessionID string) ([]ConversationAnchor, error) {
	rows, err := s.orm.WithContext(ctx).Raw(`SELECT id, sequence, substr(content, 1, 2048) AS content, created_at
 FROM history_messages
 WHERE session_id = ? AND role = 'user'
 ORDER BY sequence ASC`, sessionID).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	anchors := make([]ConversationAnchor, 0)
	for rows.Next() {
		var item ConversationAnchor
		var raw string
		if err := rows.Scan(&item.ID, &item.Sequence, &raw, &item.CreatedAt); err != nil {
			return nil, err
		}
		item.Preview = anchorPreview(raw)
		anchors = append(anchors, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return anchors, nil
}

// DisplayMessagesAround returns a bounded contiguous display-message window
// anchored near sequence, keeping the requested turn near the top of the window
// while filling the budget from the opposite side when near either edge.
func (s *Store) DisplayMessagesAround(ctx context.Context, sessionID string, around int64, limit int) (ConversationMessageWindow, error) {
	return s.DisplayMessageWindow(ctx, sessionID, "around", around, limit)
}

// DisplayMessageWindow reads page rows, flags and reply metadata together. The
// directed pages are exclusive at the cursor and need only one lookahead row.
func (s *Store) DisplayMessageWindow(ctx context.Context, sessionID, direction string, cursor int64, limit int) (ConversationMessageWindow, error) {
	var window ConversationMessageWindow
	if limit < 1 || limit > MaxConversationSnapshotLimit {
		return window, errors.New("invalid message window limit")
	}
	if direction == "latest" && cursor != 0 || direction == "after" && cursor < 0 || (direction == "around" || direction == "before") && cursor <= 0 {
		return window, errors.New("invalid message window cursor")
	}
	err := s.readView(ctx, func(view *Store) (err error) {
		if _, err := view.Get(ctx, sessionID); err != nil {
			return err
		}
		switch direction {
		case "around":
			window, err = view.displayMessagesAround(ctx, sessionID, cursor, limit)
		case "latest", "before", "after":
			window, err = view.displayMessageNeighbors(ctx, sessionID, cursor, limit, direction == "after")
		default:
			return errors.New("invalid message window direction")
		}
		if err != nil {
			return err
		}
		if err = view.orm.WithContext(ctx).Raw(`SELECT COALESCE(MAX(sequence),0) FROM events WHERE session_id=? AND kind='conversation_reverted'`, sessionID).Scan(&window.RevertedSequence).Error; err != nil {
			return err
		}
		window.Results, window.Boundaries, window.Efforts, err = view.MessagePageResults(ctx, sessionID, window.Messages)
		return err
	})
	return window, err
}

func (s *Store) displayMessageNeighbors(ctx context.Context, id string, cursor int64, limit int, forward bool) (ConversationMessageWindow, error) {
	var window ConversationMessageWindow
	if forward {
		rows, err := s.DisplayMessagesAfter(ctx, id, cursor, limit+1)
		if err != nil {
			return window, err
		}
		window.HasNewer = len(rows) > limit
		if window.HasNewer {
			rows = rows[:limit]
		}
		// Probe strictly before the page, or at/before the cursor if empty.
		before := int64(0)
		if len(rows) > 0 {
			before = rows[0].Sequence
		} else if cursor < math.MaxInt64 {
			before = cursor + 1
		}
		older, err := s.DisplayMessagesBefore(ctx, id, before, 1)
		window.Messages, window.HasOlder = rows, len(older) != 0
		return window, err
	}
	rows, err := s.DisplayMessagesBefore(ctx, id, cursor, limit+1)
	if err != nil {
		return window, err
	}
	window.HasOlder = len(rows) > limit
	if window.HasOlder {
		rows = rows[1:]
	}
	window.Messages = rows
	if cursor > 0 {
		after := cursor - 1
		if len(rows) > 0 {
			after = rows[len(rows)-1].Sequence
		}
		newer, err := s.DisplayMessagesAfter(ctx, id, after, 1)
		window.HasNewer = len(newer) != 0
		return window, err
	}
	return window, nil
}

func (s *Store) displayMessagesAround(ctx context.Context, sessionID string, around int64, limit int) (ConversationMessageWindow, error) {
	beforeCap := limit / 4
	if limit >= 4 && beforeCap < 2 {
		beforeCap = 2
	}
	var beforeRows []Message
	var hasOlder bool
	if beforeCap > 0 {
		rows, err := s.DisplayMessagesBefore(ctx, sessionID, around, beforeCap+1)
		if err != nil {
			return ConversationMessageWindow{}, err
		}
		hasOlder = len(rows) > beforeCap
		if hasOlder {
			rows = rows[1:]
		}
		beforeRows = rows
	} else {
		rows, err := s.DisplayMessagesBefore(ctx, sessionID, around, 1)
		if err != nil {
			return ConversationMessageWindow{}, err
		}
		hasOlder = len(rows) > 0
	}
	afterCap := limit - len(beforeRows)
	if afterCap < 1 {
		afterCap = 1
	}
	afterRows, err := s.DisplayMessagesAfter(ctx, sessionID, around-1, afterCap+1)
	if err != nil {
		return ConversationMessageWindow{}, err
	}
	hasNewer := len(afterRows) > afterCap
	if hasNewer {
		afterRows = afterRows[:afterCap]
	}
	if !hasNewer && hasOlder && len(beforeRows)+len(afterRows) < limit {
		refill := limit - len(afterRows)
		rows, err := s.DisplayMessagesBefore(ctx, sessionID, around, refill+1)
		if err != nil {
			return ConversationMessageWindow{}, err
		}
		hasOlder = len(rows) > refill
		if hasOlder {
			rows = rows[1:]
		}
		beforeRows = rows
	}
	combined := make([]Message, 0, len(beforeRows)+len(afterRows))
	combined = append(combined, beforeRows...)
	combined = append(combined, afterRows...)
	return ConversationMessageWindow{Messages: combined, HasOlder: hasOlder, HasNewer: hasNewer}, nil
}

func anchorPreview(content string) string {
	body := stripLeadingQuoteBlocks(content)
	collapsed := strings.Join(strings.Fields(body), " ")
	if collapsed == "" {
		collapsed = strings.Join(strings.Fields(content), " ")
	}
	if utf8.RuneCountInString(collapsed) <= maxAnchorPreviewRunes {
		return collapsed
	}
	runes := []rune(collapsed)
	return string(runes[:maxAnchorPreviewRunes]) + "…"
}

func stripLeadingQuoteBlocks(content string) string {
	normalized := strings.ReplaceAll(strings.ReplaceAll(content, "\r\n", "\n"), "\r", "\n")
	body := normalized
	stripped := false
	for body != "" {
		end := strings.Index(body, "\n\n")
		if end < 0 {
			break
		}
		block := body[:end]
		lines := strings.Split(block, "\n")
		if len(lines) == 0 {
			break
		}
		header := lines[0]
		quoted := lines
		if !strings.HasPrefix(header, "> ") {
			if len(lines) < 2 || !isQuoteBlockHeader(header) {
				break
			}
			quoted = lines[1:]
		}
		allQuoted := len(quoted) > 0
		for _, line := range quoted {
			if !strings.HasPrefix(line, "> ") {
				allQuoted = false
				break
			}
		}
		if !allQuoted {
			break
		}
		body = body[end+2:]
		stripped = true
	}
	if stripped {
		return body
	}
	return content
}

func isQuoteBlockHeader(header string) bool {
	for _, prefix := range []string{"引用", "Quote ", "Zitat ", "Cita ", "Citation ", "인용 ", "Citação ", "Цитата "} {
		if strings.HasPrefix(header, prefix) {
			rest := header[len(prefix):]
			if len(rest) > 0 && rest[0] >= '1' && rest[0] <= '9' {
				digits := true
				for i := 0; i < len(rest); i++ {
					if rest[i] < '0' || rest[i] > '9' {
						digits = false
						break
					}
				}
				if digits {
					return true
				}
			}
		}
	}
	return strings.Contains(header, " · #")
}
