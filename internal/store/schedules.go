package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"vista/internal/schedule"
)

var ErrScheduleChanged = errors.New("schedule changed; reopen it before editing")
var ErrScheduleBusy = errors.New("this schedule already has an unfinished execution")
var ErrSchedulePast = errors.New("choose a future time")

type Schedule struct {
	ID       string        `json:"id"`
	Name     string        `json:"name"`
	Prompt   string        `json:"prompt,omitempty"`
	ModelKey string        `json:"modelKey"`
	RuleJSON string        `json:"-" gorm:"column:rule"`
	Rule     schedule.Rule `json:"rule" gorm:"-"`
	Enabled  bool          `json:"enabled"`
	Blocked  string        `json:"blocked,omitempty"`
	Revision int64         `json:"revision"`
	NextAt   int64         `json:"nextAt"`
	AnchorAt int64         `json:"-"`
	Latest   *ScheduleRun  `json:"latest,omitempty" gorm:"-"`
}

const scheduleColumns = "id,name,model_key,rule,enabled,blocked,revision,next_at,anchor_at"
const scheduleActive = "state IN ('queued','running')"

type ScheduleRun struct {
	ID         string `json:"id"`
	ScheduleID string `json:"-"`
	SessionID  string `json:"sessionId,omitempty"`
	RunID      string `json:"-"`
	Slot       string `json:"-"`
	Manual     bool   `json:"manual"`
	DueAt      int64  `json:"dueAt"`
	StartedAt  int64  `json:"startedAt,omitempty"`
	FinishedAt int64  `json:"finishedAt,omitempty"`
	State      string `json:"state"`
	Reason     string `json:"reason,omitempty"`
	Sequence   int64  `json:"-" gorm:"column:rowid;->"`
}

const scheduleRunColumns = "id,schedule_id,session_id,run_id,slot,manual,due_at,started_at,finished_at,state,reason"

func (s *Store) ScheduleList(ctx context.Context) ([]Schedule, error) {
	items := []Schedule{}
	err := s.readView(ctx, func(view *Store) error {
		db := view.orm.WithContext(ctx)
		if err := db.Table("schedules").Select(scheduleColumns).Order("name,id").Find(&items).Error; err != nil {
			return err
		}
		var latest []ScheduleRun
		// The active occurrence takes precedence over a newer skipped slot.
		if err := db.Raw(`SELECT r.* FROM schedules s JOIN schedule_runs r ON r.rowid=COALESCE(
            (SELECT rowid FROM schedule_runs WHERE schedule_id=s.id AND ` + scheduleActive + ` LIMIT 1),
            (SELECT rowid FROM schedule_runs WHERE schedule_id=s.id ORDER BY rowid DESC LIMIT 1))`).Scan(&latest).Error; err != nil {
			return err
		}
		byID := make(map[string]*ScheduleRun, len(latest))
		for i := range latest {
			byID[latest[i].ScheduleID] = &latest[i]
		}
		for i := range items {
			if err := json.Unmarshal([]byte(items[i].RuleJSON), &items[i].Rule); err != nil {
				return err
			}
			items[i].Latest = byID[items[i].ID]
		}
		return nil
	})
	return items, err
}

func readSchedule(db *gorm.DB, id string, withPrompt bool) (Schedule, error) {
	var item Schedule
	cols := scheduleColumns
	if withPrompt {
		cols += ",prompt"
	}
	err := db.Table("schedules").Select(cols).Where("id=?", id).Take(&item).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return item, ErrNotFound
	}
	if err != nil {
		return item, err
	}
	return item, json.Unmarshal([]byte(item.RuleJSON), &item.Rule)
}

func (s *Store) Schedule(ctx context.Context, id string) (Schedule, error) {
	return readSchedule(s.orm.WithContext(ctx), id, true)
}

func (s *Store) SaveSchedule(ctx context.Context, item Schedule, now int64) (Schedule, error) {
	cal, err := item.Rule.Parse()
	if err != nil {
		return item, err
	}
	rule, err := json.Marshal(item.Rule)
	if err != nil {
		return item, err
	}
	create := item.ID == ""
	err = s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if create {
			item.ID, item.AnchorAt, item.Enabled, item.Revision = uuid.NewString(), now, true, 1
			item.NextAt = cal.Next(now, item.AnchorAt)
		} else {
			old, err := readSchedule(tx, item.ID, false)
			if err != nil {
				return err
			}
			if old.Revision != item.Revision {
				return ErrScheduleChanged
			}
			item.Enabled, item.Blocked, item.Revision = old.Enabled, old.Blocked, old.Revision+1
			item.AnchorAt, item.NextAt = old.AnchorAt, old.NextAt
			if old.RuleJSON != string(rule) {
				item.AnchorAt = now
				item.NextAt = cal.Next(now, item.AnchorAt)
				if item.NextAt == 0 {
					return ErrSchedulePast
				}
				if err := tx.Table("schedule_runs").Where("schedule_id=? AND state='queued' AND manual=0", item.ID).
					Updates(map[string]any{"state": "cancelled", "reason": "edited", "finished_at": now}).Error; err != nil {
					return err
				}
			}
		}
		if create && item.NextAt == 0 {
			return ErrSchedulePast
		}
		item.RuleJSON = string(rule)
		if create {
			return tx.Create(&item).Error
		}
		return tx.Table("schedules").Where("id=?", item.ID).Updates(map[string]any{
			"name": item.Name, "prompt": item.Prompt, "model_key": item.ModelKey, "rule": item.RuleJSON,
			"revision": item.Revision, "anchor_at": item.AnchorAt, "next_at": item.NextAt,
		}).Error
	})
	return item, err
}

func (s *Store) SetScheduleEnabled(ctx context.Context, id string, revision int64, enabled bool, now int64) error {
	return s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		item, err := readSchedule(tx, id, false)
		if err != nil {
			return err
		}
		if item.Revision != revision {
			return ErrScheduleChanged
		}
		if enabled {
			if _, err := findActiveScheduleRun(tx, id); err == nil {
				return ErrScheduleBusy
			} else if !errors.Is(err, ErrNotFound) {
				return err
			}
			cal, err := item.Rule.Parse()
			if err != nil {
				return err
			}
			// A consumed one-shot does not acquire a second automatic run.
			if item.Rule.Kind != "once" || item.NextAt != 0 {
				if next := cal.Next(now, item.AnchorAt); next != 0 {
					item.NextAt = next
				}
			}
		} else if err := tx.Table("schedule_runs").Where("schedule_id=? AND state='queued' AND manual=0", id).
			Updates(map[string]any{"state": "cancelled", "reason": "paused", "finished_at": now}).Error; err != nil {
			return err
		}
		return tx.Table("schedules").Where("id=?", id).Updates(map[string]any{
			"enabled": enabled, "blocked": "", "next_at": item.NextAt, "revision": item.Revision + 1,
		}).Error
	})
}

func findActiveScheduleRun(db *gorm.DB, id string) (ScheduleRun, error) {
	var run ScheduleRun
	err := db.Where("schedule_id=? AND "+scheduleActive, id).Take(&run).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		err = ErrNotFound
	}
	return run, err
}

// QueueScheduleNow makes a command retry idempotent without changing the calendar.
func (s *Store) QueueScheduleNow(ctx context.Context, id, requestID string, now int64) error {
	return s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		item, err := readSchedule(tx, id, false)
		if err != nil {
			return err
		}
		var count int64
		if err := tx.Model(&ScheduleRun{}).Where("schedule_id=? AND slot=?", id, "manual/"+requestID).Count(&count).Error; err != nil || count != 0 {
			return err
		}
		if _, err := findActiveScheduleRun(tx, id); err == nil {
			return ErrScheduleBusy
		} else if !errors.Is(err, ErrNotFound) {
			return err
		}
		if item.Enabled && item.NextAt > 0 && item.NextAt <= now {
			cal, err := item.Rule.Parse()
			if err != nil {
				return err
			}
			_, _, expired := cal.Due(item.NextAt, item.AnchorAt, now)
			if !expired {
				return ErrScheduleBusy
			}
		}
		return tx.Create(&ScheduleRun{ID: uuid.NewString(), ScheduleID: id, Slot: "manual/" + requestID, Manual: true, DueAt: now, State: "queued"}).Error
	})
}

// StageSchedule atomically advances the calendar and records the latest due
// slot. One row per wall-clock slot also fences retries and clock rollbacks.
func (s *Store) StageSchedule(ctx context.Context, id string, now int64) (bool, error) {
	changed := false
	err := s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		item, err := readSchedule(tx, id, false)
		if err != nil || !item.Enabled || item.NextAt == 0 || item.NextAt > now {
			return err
		}
		cal, err := item.Rule.Parse()
		if err != nil {
			return err
		}
		slot, next, expired := cal.Due(item.NextAt, item.AnchorAt, now)
		active, err := findActiveScheduleRun(tx, id)
		if err != nil && !errors.Is(err, ErrNotFound) {
			return err
		}
		if active.ID != "" && !active.Manual && active.State != "queued" {
			return nil
		}
		state, why, finished := "queued", "", int64(0)
		if expired {
			state, why, finished = "missed", "expired", now
		}
		if active.Manual {
			state, why, finished = "missed", "busy", now
		}
		if active.ID == "" && state == "queued" {
			// A fast manual completion can occur between the timer wake and
			// this transaction. Do not dispatch its overlapping natural slot.
			var covered int64
			if err := tx.Model(&ScheduleRun{}).Where("schedule_id=? AND manual=1 AND due_at<=? AND finished_at>=? AND started_at>0", id, slot, slot).Count(&covered).Error; err != nil {
				return err
			}
			if covered != 0 {
				state, why, finished = "missed", "busy", now
			}
		}
		if active.ID != "" && !active.Manual && active.State == "queued" && state == "queued" && active.Slot != cal.Slot(slot) {
			if err := tx.Model(&ScheduleRun{}).Where("id=?", active.ID).Updates(map[string]any{"state": "missed", "reason": "superseded", "finished_at": now}).Error; err != nil {
				return err
			}
		}
		if _, err := execSQL(ctx, tx, `INSERT INTO schedule_runs(id,schedule_id,slot,due_at,state,reason,finished_at)
		 VALUES(?,?,?,?,?,?,?) ON CONFLICT(schedule_id,slot) DO NOTHING`, uuid.NewString(), id, cal.Slot(slot), slot, state, why, finished); err != nil {
			return err
		}
		changed = true
		return tx.Table("schedules").Where("id=?", id).Update("next_at", next).Error
	})
	return changed && err == nil, err
}

func (s *Store) ScheduleWork(ctx context.Context, now int64) (due []string, runs []ScheduleRun, next int64, err error) {
	db := s.orm.WithContext(ctx)
	available := `enabled=1 AND next_at>0 AND NOT EXISTS(SELECT 1 FROM schedule_runs r
	 WHERE r.schedule_id=schedules.id AND r.manual=0 AND r.state='running')`
	if err = db.Table("schedules").Where(available+" AND next_at<=?", now).Order("next_at,id").Limit(32).Pluck("id", &due).Error; err != nil {
		return
	}
	if err = db.Table("schedules").Where(available).Select("COALESCE(MIN(next_at),0)").Row().Scan(&next); err != nil {
		return
	}
	err = db.Where("state='queued'").Order("due_at,id").Limit(32).Find(&runs).Error
	return
}

// ProbeScheduleWork does not migrate or reconcile unopened Profile databases.
func (s *Store) HasScheduleWork(ctx context.Context) (bool, error) {
	var exists bool
	db := s.orm.WithContext(ctx)
	if !db.Migrator().HasTable("schedules") {
		return false, ctx.Err()
	}
	err := db.Raw("SELECT EXISTS(SELECT 1 FROM schedules WHERE enabled=1 AND next_at>0) OR EXISTS(SELECT 1 FROM schedule_runs WHERE " + scheduleActive + ")").Row().Scan(&exists)
	return exists, err
}

func (s *Store) ScheduleHistory(ctx context.Context, id string, before int64) ([]ScheduleRun, int64, error) {
	items := []ScheduleRun{}
	err := s.readView(ctx, func(view *Store) error {
		db := view.orm.WithContext(ctx)
		if _, err := readSchedule(db, id, false); err != nil {
			return err
		}
		page := db.Model(&ScheduleRun{}).Select("rowid,"+scheduleRunColumns).Where("schedule_id=?", id)
		if before > 0 {
			page = page.Where("rowid<?", before)
		}
		return page.Order("rowid DESC").Limit(21).Find(&items).Error
	})
	var next int64
	if len(items) > 20 {
		items = items[:20]
		next = items[19].Sequence
	}
	return items, next, err
}

type ScheduleRunReply struct {
	ID          string `json:"id"`
	RunID       string `json:"runId"`
	Sequence    int64  `json:"sequence"`
	Content     string `json:"content"`
	OutputTurn  int32  `json:"outputTurn,omitempty"`
	OutputBytes int    `json:"outputBytes,omitempty"`
}

type ScheduleRunResult struct {
	Run       ScheduleRun        `json:"run"`
	Replies   []ScheduleRunReply `json:"replies"`
	NextAfter int64              `json:"nextAfter"`
}

func (s *Store) ScheduleResult(ctx context.Context, scheduleID, occurrenceID string, after int64) (ScheduleRunResult, error) {
	const pageSize = 8
	result := ScheduleRunResult{Replies: []ScheduleRunReply{}}
	err := s.readView(ctx, func(view *Store) error {
		db := view.orm.WithContext(ctx)
		err := db.Select(scheduleRunColumns).Where("id=? AND schedule_id=?", occurrenceID, scheduleID).Take(&result.Run).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrNotFound
		}
		if err != nil || result.Run.SessionID == "" {
			return err
		}
		var exists bool
		if err := db.Raw("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?)", result.Run.SessionID).Row().Scan(&exists); err != nil {
			return err
		}
		if !exists {
			result.Run.SessionID = ""
			return nil
		}
		if result.Run.RunID == "" {
			return nil
		}
		// Use the visible lineage and the original execution, not the session's
		// latest reply. Server-generated failure notices are not model replies.
		return db.Table("history_messages AS m").Select("m.id,m.run_id,m.sequence,m.content,m.output_turn,m.output_bytes").
			Where("m.session_id=? AND m.run_id=? AND m.role='assistant' AND m.sequence>?", result.Run.SessionID, result.Run.RunID, after).
			Where(`NOT EXISTS(SELECT 1 FROM history_events e WHERE e.session_id=m.session_id AND e.sequence=m.sequence
				AND e.kind='run_finished' AND json_extract(e.data,'$.status')='failed')`).
			Order("m.sequence").Limit(pageSize + 1).Find(&result.Replies).Error
	})
	if len(result.Replies) > pageSize {
		result.Replies = result.Replies[:pageSize]
		result.NextAfter = result.Replies[pageSize-1].Sequence
	}
	return result, err
}

// BeginScheduledRun reuses exactly the ordinary user-message transaction.
// The durable binding must commit before any Worker can receive the command.
func (s *Store) BeginScheduledRun(ctx context.Context, item Schedule, occurrence ScheduleRun, sessionID, runID, messageID, modelKey string, now int64) (Message, error) {
	content, images, unlock, err := s.prepareMessage(ctx, item.Prompt, nil)
	if err != nil {
		return Message{}, err
	}
	defer unlock()
	var message Message
	err = s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		current, err := readSchedule(tx, item.ID, true)
		if err != nil {
			return err
		}
		if current.Revision != item.Revision || current.Prompt != item.Prompt || !current.Enabled && !occurrence.Manual || occurrence.DueAt+schedule.Grace.Milliseconds() < now {
			return ErrScheduleChanged
		}
		updated := tx.Model(&ScheduleRun{}).Where("id=? AND schedule_id=? AND state='queued'", occurrence.ID, item.ID).Updates(map[string]any{
			"state": "running", "session_id": sessionID, "run_id": runID, "started_at": now,
		})
		if updated.Error != nil {
			return updated.Error
		}
		if updated.RowsAffected != 1 {
			return ErrScheduleChanged
		}
		if err := tx.Create(&sessionRow{ID: sessionID, Title: current.Name, IsOpen: 1, CreatedAt: time.UnixMilli(now).UTC().Format(time.RFC3339), ManualModelKey: modelKey}).Error; err != nil {
			return err
		}
		message, _, err = s.beginRunInTx(ctx, tx, sessionID, runID, messageID, content, images, nil, nil, modelKey)
		return err
	})
	return message, err
}

func (s *Store) ExpireScheduleQueue(ctx context.Context, id, reason string, now int64) error {
	return s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var run ScheduleRun
		if err := tx.Where("id=? AND state='queued'", id).Take(&run).Error; errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		} else if err != nil {
			return err
		}
		state := "missed"
		if reason == "model" {
			state = "failed"
			if err := blockSchedule(tx, run.ScheduleID, reason); err != nil {
				return err
			}
		}
		return tx.Model(&run).Updates(map[string]any{"state": state, "reason": reason, "finished_at": now}).Error
	})
}

func blockSchedule(tx *gorm.DB, id, reason string) error {
	return tx.Table("schedules").Where("id=?", id).Updates(map[string]any{
		"enabled": false, "blocked": reason, "revision": gorm.Expr("revision+1"),
	}).Error
}

// CancelQueuedScheduleRun only controls the trigger. After it sends a message,
// cancellation belongs to the conversation's ordinary Stop action.
func (s *Store) CancelQueuedScheduleRun(ctx context.Context, id, occurrenceID string, now int64) error {
	result := s.orm.WithContext(ctx).Model(&ScheduleRun{}).Where("id=? AND schedule_id=? AND state='queued'", occurrenceID, id).
		Updates(map[string]any{"state": "cancelled", "finished_at": now})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return ErrScheduleChanged
	}
	return nil
}

// Record the initial ordinary Run's outcome in the trigger history. An answer
// or other follow-up never becomes part of this occurrence.
func recordScheduledRunEnd(ctx context.Context, tx *gorm.DB, runID, status string, now int64) error {
	_, err := execSQL(ctx, tx, "UPDATE schedule_runs SET state=?,finished_at=? WHERE run_id=? AND state='running'", status, now, runID)
	return err
}

// Older builds delegated pending answers and closing to the scheduler. Retire
// those markers without reopening sessions, changing prompts or enabling plans.
func retireLegacyScheduleState(ctx context.Context, tx *gorm.DB) error {
	_, err := execSQL(ctx, tx, `UPDATE schedule_runs SET
	 finished_at=CASE WHEN state='waiting_reply' THEN COALESCE((SELECT CAST(unixepoch(r.finished_at,'subsec')*1000 AS INTEGER) FROM runs r WHERE r.id=run_id), started_at) ELSE finished_at END,
	 state=CASE WHEN state='waiting_reply' THEN 'succeeded' ELSE state END, close_pending=0
	 WHERE state='waiting_reply' OR close_pending=1`)
	return err
}
