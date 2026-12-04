package store

import (
	"context"
	"encoding/json"
	"slices"
)

const (
	openingEventBudget = 100
	openingByteBudget  = 48 << 10
)

// ConversationOpeningRun is presentation data for a complete, bounded run.
// It is not a replay page and does not advance the conversation cursor.
// Its events include the text/turn boundaries, but not full tool outputs.
type ConversationOpeningRun struct {
	RunID  string  `json:"runId"`
	Events []Event `json:"events"`
}

func (s *Store) openingRuns(ctx context.Context, id string, messages []Message) ([]ConversationOpeningRun, error) {
	if len(messages) == 0 || messages[len(messages)-1].Role != "assistant" {
		return nil, nil
	}
	// The cheap path is an intact run in the live interval. A run inherited
	// from a branch, or cut by a history rewrite, uses ordinary history reads.
	var liveStart int64
	if err := s.orm.WithContext(ctx).Raw(`SELECT COALESCE((SELECT from_sequence FROM live_history_starts WHERE session_id=?),1)`, id).Row().Scan(&liveStart); err != nil {
		return nil, err
	}
	var runs []ConversationOpeningRun
	usedEvents, usedBytes := 0, 0
	for i := len(messages) - 1; i >= 0 && len(runs) < 2 && usedEvents < openingEventBudget; i-- {
		run := messages[i].RunID
		if run == "" {
			break
		}
		if slices.ContainsFunc(runs, func(covered ConversationOpeningRun) bool { return covered.RunID == run }) {
			continue
		}
		// Stop at a gap instead of fetching through arbitrarily long, active or
		// interleaved executions just to prepare the initial layout.
		rows, err := s.orm.WithContext(ctx).Raw(`SELECT sequence,kind,
 COALESCE(CASE WHEN length(data) <= ? THEN CAST(data AS BLOB) END, X''),created_at
 FROM events WHERE session_id=? AND json_extract(data,'$.runId')=?
 ORDER BY sequence DESC LIMIT ?`, openingByteBudget, id, run, openingEventBudget-usedEvents+1).Rows()
		if err != nil {
			return nil, err
		}
		var events []Event
		complete := false
		count, size := 0, 0
		var newest, oldest int64
		for rows.Next() {
			var event Event
			if err = rows.Scan(&event.Sequence, &event.Kind, &event.Data, &event.CreatedAt); err != nil {
				break
			}
			count++
			if count+usedEvents > openingEventBudget || len(event.Data) == 0 {
				complete = false
				break
			}
			if count == 1 {
				newest = event.Sequence
			}
			oldest = event.Sequence
			if event.Kind == "run_finished" {
				complete = true
			}
			event, keep := openingEvent(event)
			if !keep {
				continue
			}
			size += len(event.Data) + len(event.Kind) + len(event.CreatedAt) + 64
			if size+usedBytes > openingByteBudget {
				complete = false
				break
			}
			events = append(events, event)
		}
		if err == nil {
			err = rows.Err()
		}
		rows.Close()
		if err != nil {
			return nil, err
		}
		// A concurrent run's events can split text spans even if they are outside
		// this run's index. Only a continuous run can use the complete opening seed.
		if !complete || len(events) == 0 || oldest < liveStart || newest-oldest+1 != int64(count) {
			break
		}
		slices.Reverse(events)
		runs = append(runs, ConversationOpeningRun{RunID: run, Events: events})
		usedBytes += size
		usedEvents += count
	}
	return runs, nil
}

func openingEvent(event Event) (Event, bool) {
	switch event.Kind {
	case "tool":
		event = CompactToolEvent(event)
		return event, event.Kind != "internal"
	case "message", "run_finished":
		var data map[string]json.RawMessage
		if json.Unmarshal(event.Data, &data) == nil {
			if event.Kind == "message" {
				data = map[string]json.RawMessage{"runId": data["runId"]}
			} else {
				delete(data, "message")
			}
			event.Data, _ = json.Marshal(data)
		}
		return event, true
	case "run_started", "model_request", "model_result", "model_retry", "model_delta", "model_reasoning_delta", "source", "agent_task", "runtime_event", "artifact", "job":
		return event, true
	default:
		return Event{}, false
	}
}
