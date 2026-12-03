package store

import (
	"context"
	"time"
)

// The admission timestamp is written when a run starts, not when input is queued.
// Only the last actual reply gets the duration of the full run.
const replyClocksSQL = `SELECT r.id AS run_id,r.created_at AS started_at,COALESCE(r.finished_at,'') AS finished_at,
 COALESCE((SELECT MAX(m.sequence) FROM messages m WHERE m.session_id=r.session_id AND m.run_id=r.id AND m.role='assistant'),0) AS reply_sequence
 FROM runs r`

type replyClock struct {
	RunID, StartedAt, FinishedAt string
	ReplySequence                int64
}

type replyTiming struct {
	Sequence   int64 `json:"sequence"`
	DurationMS int64 `json:"durationMs"`
}

func (clock replyClock) timing() *replyTiming {
	if clock.ReplySequence <= 0 {
		return nil
	}
	start, startErr := time.Parse(time.RFC3339Nano, clock.StartedAt)
	end, endErr := time.Parse(time.RFC3339Nano, clock.FinishedAt)
	if startErr != nil || endErr != nil || end.Before(start) {
		return nil
	}
	return &replyTiming{Sequence: clock.ReplySequence, DurationMS: end.Sub(start).Milliseconds()}
}

func (s *Store) populateReplyDurations(ctx context.Context, sessionID string, messages []Message) error {
	var runs []string
	indices := make(map[int64]int)
	for i, message := range messages {
		if message.Role == "assistant" && !message.ContextSummary && message.RunID != "" {
			runs = append(runs, message.RunID)
			indices[message.Sequence] = i
		}
	}
	if len(runs) == 0 {
		return nil
	}
	var clocks []replyClock
	// Recovery and branch cutoffs can record synthetic interruptions. Require
	// the original terminal outcome to be visible in this history window's branch.
	err := s.orm.WithContext(ctx).Raw(replyClocksSQL+`
 WHERE r.id IN ? AND r.finished_at IS NOT NULL AND EXISTS (
 SELECT 1 FROM history_events e WHERE e.session_id=? AND e.kind='run_finished'
 AND json_extract(e.data,'$.runId')=+r.id AND json_extract(e.data,'$.status')=r.status
 AND (r.status IN ('succeeded','failed') OR json_type(e.data,'$.replyTiming.durationMs')='integer'))`, runs, sessionID).Scan(&clocks).Error
	if err != nil {
		return err
	}
	for _, clock := range clocks {
		if i, ok := indices[clock.ReplySequence]; ok && messages[i].RunID == clock.RunID {
			if timing := clock.timing(); timing != nil {
				messages[i].RunDurationMS = &timing.DurationMS
			}
		}
	}
	return nil
}
