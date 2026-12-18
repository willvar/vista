package store

import (
	"context"
	"encoding/json"
	"errors"
	"sort"

	"gorm.io/gorm"
)

// SyncCheckpoint describes committed state at one event boundary. It is not an
// event and must never advance a client's successfully applied event cursor.
type SyncCheckpoint struct {
	ThroughSequence    int64   `json:"throughSequence"`
	RevertedSequence   int64   `json:"revertedSequence"`
	HasHistoryVersions bool    `json:"hasHistoryVersions"`
	Session            Session `json:"session"`
}

type ConversationSnapshot struct {
	SyncCheckpoint
	Messages       []Message                `json:"messages"`
	Anchors        []ConversationAnchor     `json:"anchors"`
	Events         []Event                  `json:"events"`
	QueuedInputs   []PendingInput           `json:"queuedInputs"`
	HasOlder       bool                     `json:"hasOlder"`
	HasOlderEvents bool                     `json:"hasOlderEvents"`
	EventsBefore   int64                    `json:"eventsBefore"`
	Results        []Event                  `json:"-"`
	Boundaries     map[string]int64         `json:"-"`
	Efforts        map[string]string        `json:"-"`
	CurrentRun     *RunClock                `json:"currentRun,omitempty"`
	OpeningRuns    []ConversationOpeningRun `json:"openingRuns,omitempty"`
}

// RunClock is bounded state for the composer, independent of history paging.
type RunClock struct {
	ID             string `json:"id"`
	StartedAt      string `json:"startedAt"`
	LastActivityAt string `json:"lastActivityAt,omitempty"`
}

// Scope run discovery before resolving inherited finish events. The generic
// history view can expand the inherited history for each candidate run.
const snapshotRunSources = `WITH target(session_id) AS (VALUES (?)), live AS (
 SELECT r.id,r.created_at,r.status,r.rowid AS run_order FROM target t JOIN runs r USING(session_id)
 LEFT JOIN live_history_starts l ON l.session_id=r.session_id
 WHERE ` + liveRunVisible + `
), frozen AS (
 SELECT r.id,r.created_at,r.rowid AS run_order FROM target t
 JOIN frozen_history_ranges b ON b.branch_id=t.session_id JOIN runs r ON r.session_id=b.source_id
 WHERE ` + frozenRunVisible + `
 GROUP BY r.id
)`

const snapshotLatestRunStatus = snapshotRunSources + `, finishes AS MATERIALIZED (
 SELECT json_extract(data,'$.runId') AS run_id, json_extract(data,'$.status') AS status,
 ROW_NUMBER() OVER(PARTITION BY json_extract(data,'$.runId') ORDER BY sequence DESC) AS recency
 FROM history_events WHERE session_id=(SELECT session_id FROM target) AND kind='run_finished'
), ordered AS (
 SELECT id,status,created_at FROM live UNION ALL
 SELECT f.id,COALESCE(e.status,'interrupted'),f.created_at FROM frozen f
 LEFT JOIN finishes e ON e.run_id=+f.id AND e.recency=1
) SELECT status FROM ordered ORDER BY created_at DESC,id DESC LIMIT 1`

const snapshotLatestConversationRun = snapshotRunSources + `, visible AS MATERIALIZED (
 SELECT run_id FROM history_messages WHERE session_id=(SELECT session_id FROM target) AND role='user'
 UNION SELECT json_extract(data,'$.runId') FROM history_events WHERE session_id=(SELECT session_id FROM target) AND kind='run_started'
), ids AS (SELECT id,run_order FROM live UNION ALL SELECT id,run_order FROM frozen)
 SELECT r.id FROM ids r JOIN visible v ON v.run_id=+r.id ORDER BY r.run_order DESC LIMIT 1`

func (s *Store) checkpoint(ctx context.Context, id string) (SyncCheckpoint, error) {
	session, err := s.Get(ctx, id)
	if err != nil {
		return SyncCheckpoint{}, err
	}
	var state struct {
		ThroughSequence     int64
		RevertedSequence    int64
		HasHistoryVersions  bool
		LatestReplySequence int64
		LatestRunStatus     string
		PendingInputCount   int
		Executing           bool
		Background          bool
	}
	err = s.orm.WithContext(ctx).Raw(`SELECT
 COALESCE((SELECT MAX(sequence) FROM events WHERE session_id=?),0) AS through_sequence,
 COALESCE((SELECT MAX(sequence) FROM events WHERE session_id=? AND kind='conversation_reverted'),0) AS reverted_sequence,
 EXISTS(SELECT 1 FROM conversation_history_versions WHERE session_id=?) AS has_history_versions,
 COALESCE((SELECT sequence FROM history_messages WHERE session_id=? AND role='assistant' ORDER BY sequence DESC LIMIT 1),0) AS latest_reply_sequence,
 COALESCE((`+snapshotLatestRunStatus+`),'') AS latest_run_status,
 (SELECT COUNT(*) FROM queued_inputs WHERE session_id=? AND status IN ('queued','paused')) AS pending_input_count,
 EXISTS(SELECT 1 FROM runs WHERE session_id=? AND status='running') AS executing,
 (EXISTS(SELECT 1 FROM jobs WHERE session_id=? AND status IN ('starting','running')) OR
 EXISTS(SELECT 1 FROM agent_tasks WHERE session_id=? AND status='started')) AS background`, id, id, id, id, id, id, id, id, id).Scan(&state).Error
	session.LatestReplySequence, session.LatestRunStatus = state.LatestReplySequence, state.LatestRunStatus
	session.PendingInputCount, session.Executing = state.PendingInputCount, state.Executing
	session.Running = state.Executing || state.Background
	return SyncCheckpoint{ThroughSequence: state.ThroughSequence, RevertedSequence: state.RevertedSequence, HasHistoryVersions: state.HasHistoryVersions, Session: session}, err
}

func (s *Store) readView(ctx context.Context, fn func(*Store) error) error {
	return s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		view := &Store{orm: tx, library: s.library}
		return fn(view)
	})
}

func (s *Store) Checkpoint(ctx context.Context, id string) (SyncCheckpoint, error) {
	var point SyncCheckpoint
	err := s.readView(ctx, func(view *Store) (err error) {
		point, err = view.checkpoint(ctx, id)
		return err
	})
	return point, err
}

// MaxConversationSnapshotLimit is also the default when no limit is requested.
const MaxConversationSnapshotLimit = 100

// ConversationSnapshot keeps the core view and its replay boundary in the same
// SQLite read transaction. Auxiliary UI reads cannot block its establishment.
func (s *Store) ConversationSnapshot(ctx context.Context, id string, limit int) (ConversationSnapshot, error) {
	return s.conversationSnapshot(ctx, id, limit, false)
}

// ConversationOpeningSnapshot includes a compact display seed when the recent
// saved history can supply it within the opening budget.
func (s *Store) ConversationOpeningSnapshot(ctx context.Context, id string, limit int) (ConversationSnapshot, error) {
	return s.conversationSnapshot(ctx, id, limit, true)
}

func (s *Store) conversationSnapshot(ctx context.Context, id string, limit int, opening bool) (ConversationSnapshot, error) {
	var snapshot ConversationSnapshot
	if limit < 1 || limit > MaxConversationSnapshotLimit {
		return snapshot, errors.New("invalid conversation snapshot limit")
	}
	err := s.readView(ctx, func(view *Store) (err error) {
		if snapshot.SyncCheckpoint, err = view.checkpoint(ctx, id); err != nil {
			return err
		}
		if snapshot.QueuedInputs, err = view.PendingInputs(ctx, id); err != nil {
			return err
		}
		if snapshot.Messages, err = view.DisplayMessagesBefore(ctx, id, 0, limit+1); err != nil {
			return err
		}
		if snapshot.Anchors, err = view.UserMessageAnchors(ctx, id); err != nil {
			return err
		}
		if snapshot.Events, err = view.EventsBefore(ctx, id, 0, limit+1); err != nil {
			return err
		}
		snapshot.HasOlder, snapshot.HasOlderEvents = len(snapshot.Messages) > limit, len(snapshot.Events) > limit
		if snapshot.HasOlder {
			snapshot.Messages = snapshot.Messages[1:]
		}
		if snapshot.HasOlderEvents {
			snapshot.Events = snapshot.Events[1:]
		}
		if len(snapshot.Events) > 0 {
			snapshot.EventsBefore = snapshot.Events[0].Sequence
		}
		var activeRun string
		for _, message := range snapshot.Messages {
			if message.Role == "user" {
				activeRun = message.RunID
			}
		}
		// Runtime continuations have no user row. Derive the latest conversational
		// execution from its durable start instead of reusing the previous user run.
		var latest struct{ ID string }
		if err = view.orm.Raw(snapshotLatestConversationRun, id).Scan(&latest).Error; err != nil {
			return err
		}
		if latest.ID != "" {
			activeRun = latest.ID
		}
		// Background work and queued inputs don't invalidate a saved run.
		// openingRuns checks that each candidate is complete and bounded.
		if opening {
			if snapshot.OpeningRuns, err = view.openingRuns(ctx, id, snapshot.Messages); err != nil {
				return err
			}
		}
		if snapshot.Results, snapshot.Boundaries, snapshot.Efforts, err = view.MessagePageResults(ctx, id, snapshot.Messages); err != nil {
			return err
		}
		// Child traffic can push the latest root progress off the recent page.
		// Keep its model identity, latest progress without a full run overview.
		if activeRun != "" {
			var clock RunClock
			if err = view.orm.Raw(`SELECT id,created_at AS started_at,
 COALESCE((SELECT created_at FROM history_events WHERE session_id=? AND json_extract(data,'$.runId')=?
 AND COALESCE(json_extract(data,'$.purpose'),'')=''
 AND kind IN ('tool','agent_task','model_request','model_retry','model_result','model_delta','model_reasoning_delta','run_finished')
 ORDER BY sequence DESC LIMIT 1),'') AS last_activity_at FROM history_runs WHERE session_id=? AND id=?`, id, activeRun, id, activeRun).Scan(&clock).Error; err != nil {
				return err
			}
			if clock.ID != "" {
				snapshot.CurrentRun = &clock
			}
			var root []struct {
				Sequence  int64
				Kind      string
				Data      json.RawMessage
				CreatedAt string
			}
			if err = view.orm.Raw(`WITH root AS MATERIALIZED (
 SELECT sequence,kind FROM history_events WHERE session_id=? AND json_extract(data,'$.runId')=?
 AND COALESCE(json_extract(data,'$.depth'),0)=0 AND COALESCE(json_extract(data,'$.taskId'),'main') IN ('','main')
 AND COALESCE(json_extract(data,'$.purpose'),'')=''
 AND kind IN ('model_request','model_retry','model_delta','model_reasoning_delta','model_result','tool','run_background_wait','run_finished')
 ) SELECT sequence,kind,CAST(data AS BLOB) AS data,created_at FROM history_events WHERE session_id=? AND sequence IN (
  (SELECT MAX(sequence) FROM root WHERE kind='model_request'),
  (SELECT MAX(sequence) FROM root WHERE kind<>'model_request')
 ) ORDER BY sequence`, id, activeRun, id).Scan(&root).Error; err != nil {
				return err
			}
			var prefix []Event
			for _, r := range root {
				if len(snapshot.Events) == 0 || r.Sequence < snapshot.Events[0].Sequence {
					prefix = append(prefix, Event{SessionID: id, Sequence: r.Sequence, Kind: r.Kind, Data: r.Data, CreatedAt: r.CreatedAt})
				}
			}
			snapshot.Events = append(prefix, snapshot.Events...)
		}
		// Media cards belong to the visible sent messages, not to the short
		// recent event tail. Restore their latest lifecycle state without
		// extending that tail or replaying the intervening execution history.
		var sourceSequences []int64
		for _, message := range snapshot.Messages {
			if message.Role == "user" {
				sourceSequences = append(sourceSequences, message.Sequence)
			}
		}
		if snapshot.HasOlderEvents && len(sourceSequences) > 0 {
			var media []Event
			if err = view.orm.Raw(`WITH latest_media AS (
 SELECT MAX(sequence) AS sequence FROM history_events WHERE session_id=? AND kind='tool'
 AND json_extract(data,'$.tool.name') IN ('generate_image','generate_video')
 AND json_extract(data,'$.tool.sourceSequence') IN ?
 GROUP BY json_extract(data,'$.runId'), json_extract(data,'$.tool.callId')
) SELECT session_id,sequence,kind,CAST(data AS BLOB) AS data,created_at FROM history_events
 WHERE session_id=? AND sequence IN (SELECT sequence FROM latest_media WHERE sequence < ?)`, id, sourceSequences, id, snapshot.EventsBefore).Scan(&media).Error; err != nil {
				return err
			}
			existing := make(map[int64]bool, len(snapshot.Events))
			for _, event := range snapshot.Events {
				existing[event.Sequence] = true
			}
			for _, event := range media {
				if !existing[event.Sequence] {
					snapshot.Events = append(snapshot.Events, event)
				}
			}
			sort.Slice(snapshot.Events, func(i, j int) bool { return snapshot.Events[i].Sequence < snapshot.Events[j].Sequence })
		}
		return nil
	})
	return snapshot, err
}
