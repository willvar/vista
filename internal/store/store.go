package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"vista/internal/question"
	"vista/internal/resources"
	"vista/internal/sqliteconn"

	gosqlite "gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type Session struct {
	ID                   string        `json:"id"`
	Title                string        `json:"title"`
	ModelKey             string        `json:"modelKey"`
	Pending              *PendingReply `json:"pendingReply,omitempty"`
	Open                 bool          `json:"open"`
	Pinned               bool          `json:"pinned"`
	Running              bool          `json:"running"`
	Executing            bool          `json:"executing"`
	WaitingForBackground bool          `json:"waitingForBackground,omitempty"` // List projection; does not end the run.
	CreatedAt            string        `json:"createdAt"`
	UpdatedAt            string        `json:"updatedAt,omitempty"`

	ModelOverrideKey      string `json:"modelOverrideKey,omitempty"`
	ModelOverrideRevision int64  `json:"modelOverrideRevision,omitempty"`
	ManualModelKey        string `json:"manualModelKey"`
	ManualReasoningEffort string `json:"manualReasoningEffort"`
	ProcessingTier        string `json:"processingTier,omitempty"`

	InputQueuePaused    bool   `json:"inputQueuePaused"`
	ReadSequence        int64  `json:"readSequence"`
	LatestReplySequence int64  `json:"latestReplySequence"`
	LatestRunStatus     string `json:"latestRunStatus"`
	PendingInputCount   int    `json:"pendingInputCount"`

	// A title belongs to the root, even when this row describes a branch.
	TitleThroughSequence int64  `json:"titleThroughSequence"`
	TitleCreatedAt       string `json:"titleCreatedAt,omitempty"` // Root creation time for a branch's localized default title.

	BranchRootID string              `json:"branchRootId,omitempty"`
	BranchGroup  *SessionBranchGroup `json:"branchGroup,omitempty"` // List rows only.
}

type PendingReply struct {
	CallID    string              `json:"callId"`
	RunID     string              `json:"runId"`
	Kind      string              `json:"kind"`
	Content   string              `json:"content"`
	Questions []question.Question `json:"questions,omitempty"`
}

type Message struct {
	Failure        bool   `json:"failure,omitempty"`
	ContextSummary bool   `json:"contextSummary,omitempty"` // Display projection of a committed compaction event, not additional model history.
	ID             string `json:"id"`
	SessionID      string `json:"sessionId"`
	RunID          string `json:"runId"`
	Provider       string `json:"provider,omitempty"`
	ModelID        string `json:"modelId,omitempty"`
	ModelKey       string `json:"modelKey,omitempty"`
	OutputTurn     int32  `json:"outputTurn,omitempty"`
	OutputBytes    int    `json:"outputBytes,omitempty"`
	ResultsAfter   int64  `json:"resultsAfter,omitempty"`
	RunDurationMS  *int64 `json:"runDurationMs,omitempty"`
	Sequence       int64  `json:"sequence"`
	Role           string `json:"role"`
	Content        string `json:"content"`
	QuestionCallID string `json:"questionCallId,omitempty"` // Persisted in the message event; display role stays user.
	ImageCount     int    `json:"imageCount,omitempty"`
	ImageBytes     int    `json:"-"`
	CreatedAt      string `json:"createdAt"`
}

type Image struct {
	MessageText   bool
	ReferenceOnly bool
	Hash          string
	Name          string
	Bytes         int64
	MediaType     string
	Data          []byte
}

type Event struct {
	SessionID string          `json:"sessionId"`
	Sequence  int64           `json:"sequence"`
	Kind      string          `json:"kind"`
	Data      json.RawMessage `json:"data"`
	CreatedAt string          `json:"createdAt"`
}

type QueuedInput struct {
	MessageText     bool   `json:"messageText,omitempty"`
	Debug           bool   `json:"debug,omitempty"`
	ID              string `json:"id"`
	SessionID       string `json:"sessionId"`
	RunID           string `json:"runId"`
	ModelKey        string `json:"modelKey"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`

	Status     string `json:"status"`
	Content    string `json:"content"`
	ImageCount int    `json:"imageCount,omitempty"`
	CreatedAt  string `json:"createdAt"`
}

type Store struct {
	snapshotObserver *snapshotObserver
	library          resources.Library
	db               *sql.DB // Connection ownership and SQLite setup only.
	orm              *gorm.DB
}

type sessionRow struct {
	ID             string `gorm:"column:id;primaryKey"`
	Title          string `gorm:"column:title"`
	ModelKey       string `gorm:"column:model_key"`
	IsOpen         int    `gorm:"column:is_open"`
	Pinned         bool   `gorm:"column:pinned;not null;default:false"`
	PendingKind    string `gorm:"column:pending_kind"`
	PendingContent string `gorm:"column:pending_content"`
	PendingRunID   string `gorm:"column:pending_run_id"`
	CreatedAt      string `gorm:"column:created_at"`

	ModelOverrideKey        string `gorm:"not null;default:''"`
	ModelOverrideRevision   int64  `gorm:"not null;default:0"`
	ModelOverrideConnection string `gorm:"not null;default:''"`
	ManualModelConnection   string `gorm:"not null;default:''"`
	ManualModelKey          string `gorm:"column:manual_model_key;not null;default:''"`
	ManualReasoningEffort   string `gorm:"column:manual_reasoning_effort;not null;default:''"`
	ProcessingTier          string `gorm:"not null;default:''"`

	InputQueuePaused bool  `gorm:"column:input_queue_paused;not null;default:false"`
	ReadSequence     int64 `gorm:"column:read_sequence;not null;default:0"`
	OpenRevision     int64 `gorm:"column:open_revision;not null;default:0"`
}

func (sessionRow) TableName() string { return "sessions" }

func sessionFromRow(row sessionRow) Session {
	item := Session{ID: row.ID, Title: row.Title, ModelKey: row.ModelKey, Open: row.IsOpen == 1, Pinned: row.Pinned, CreatedAt: row.CreatedAt}
	item.ModelOverrideKey, item.ModelOverrideRevision = row.ModelOverrideKey, row.ModelOverrideRevision
	item.ManualModelKey, item.ManualReasoningEffort = row.ManualModelKey, row.ManualReasoningEffort
	item.ProcessingTier, item.InputQueuePaused = row.ProcessingTier, row.InputQueuePaused
	item.ReadSequence = row.ReadSequence
	if item.ManualModelKey == "" && item.ModelOverrideRevision == 0 {
		item.ManualModelKey = item.ModelKey
	}
	if row.PendingKind != "" {
		item.Pending = pendingFromStorage(row.PendingKind, row.PendingRunID, row.PendingContent)
	}
	return item
}

func sessionRowsAffected(result *gorm.DB) error {
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

func openORM(db *sql.DB) (*gorm.DB, error) {
	return gorm.Open(gosqlite.Dialector{DriverName: sqliteconn.Name, Conn: db}, &gorm.Config{
		SkipDefaultTransaction: true, DisableAutomaticPing: true,
		Logger: logger.New(log.New(os.Stderr, "", log.LstdFlags), logger.Config{
			SlowThreshold: 200 * time.Millisecond, LogLevel: logger.Warn,
			IgnoreRecordNotFoundError: true, ParameterizedQueries: true,
		}),
	})
}

type Counts struct {
	Total   int
	Open    int
	Running int
	Jobs    int
}

const activeSessionWork = `EXISTS(SELECT 1 FROM runs r WHERE r.session_id=s.id AND r.status='running')
  OR EXISTS(SELECT 1 FROM jobs j WHERE j.session_id=s.id AND j.status IN ('starting','running'))
  OR EXISTS(SELECT 1 FROM agent_tasks t WHERE t.session_id=s.id AND t.status='started')`

func (s *Store) HasSessionActivity(ctx context.Context) (bool, error) {
	var active bool
	err := s.orm.WithContext(ctx).Raw(`SELECT EXISTS(SELECT 1 FROM sessions s WHERE ` + activeSessionWork + `)`).Row().Scan(&active)
	return active, err
}

func (s *Store) SessionCounts(ctx context.Context) (Counts, error) {
	var c Counts
	// Multiple physical histories are still one conversation for capacity.
	err := s.orm.WithContext(ctx).Raw(`WITH conversations AS (
 SELECT COALESCE(b.root_id,s.id) AS root, MAX(s.is_open) AS open,
 MAX(`+activeSessionWork+`) AS running
 FROM sessions s LEFT JOIN conversation_branches b ON b.branch_id=s.id
 GROUP BY COALESCE(b.root_id,s.id)
 ) SELECT COUNT(*),COALESCE(SUM(open),0),COALESCE(SUM(running),0) FROM conversations`).
		Row().Scan(&c.Total, &c.Open, &c.Running)
	if err == nil {
		err = s.orm.WithContext(ctx).Raw("SELECT COUNT(*) FROM jobs WHERE status IN ('starting','running')").Row().Scan(&c.Jobs)
	}
	return c, err
}

func Open(path string) (*Store, error) {
	dsn, err := sqliteDSN(path, url.Values{"_pragma": {"busy_timeout=5000", "foreign_keys=ON"}})
	if err != nil {
		return nil, err
	}
	db, err := sqliteconn.Open(dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("PRAGMA journal_mode=WAL"); err != nil {
		db.Close()
		return nil, fmt.Errorf("initialize database: %w", err)
	}
	orm, err := openORM(db)
	if err != nil {
		db.Close()
		return nil, err
	}
	result := &Store{db: db, orm: orm, library: resources.Library{StateDir: filepath.Dir(path)}}
	if err := result.initializeSchema(); err != nil {
		db.Close()
		return nil, err
	}
	if err := result.recoverStartupState(context.Background()); err != nil {
		db.Close()
		return nil, fmt.Errorf("recover database startup state: %w", err)
	}
	result.snapshotObserver = newSnapshotObserver(path)
	return result, nil
}

// Connection-local settings belong to the DSN so database/sql also applies
// them when cancellation or an invalid connection causes a replacement.
func sqliteDSN(path string, query url.Values) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	absolute = filepath.ToSlash(absolute)
	if !strings.HasPrefix(absolute, "/") {
		absolute = "/" + absolute
	}
	return (&url.URL{Scheme: "file", Path: absolute, RawQuery: query.Encode()}).String(), nil
}

// OpenReadOnly is for Worker history and output reads. Only the Server owns
// schema initialization and writes; a missing database must not be created.
func OpenReadOnly(path string) (*Store, error) {
	dsn, err := sqliteDSN(path, url.Values{"mode": {"ro"}, "_pragma": {"busy_timeout=5000", "cache_size=-512", "query_only=ON"}})
	if err != nil {
		return nil, err
	}
	db, err := sqliteconn.Open(dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, fmt.Errorf("open read-only database: %w", err)
	}
	orm, err := openORM(db)
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db: db, orm: orm, library: resources.Library{StateDir: filepath.Dir(path)}}, nil
}
func (s *Store) Close() error { return errors.Join(s.snapshotObserver.close(), s.db.Close()) }
func (s *Store) Create(ctx context.Context, id, title string) (Session, error) {
	item := Session{ID: id, Title: title, Open: true, CreatedAt: time.Now().UTC().Format(time.RFC3339)}
	err := s.orm.WithContext(ctx).Create(&sessionRow{ID: id, Title: title, IsOpen: 1, CreatedAt: item.CreatedAt}).Error
	return item, err
}

// List optionally scopes summaries to open or closed conversations before the
// limit is applied. An omitted filter preserves the administrative API's list.
func (s *Store) List(ctx context.Context, open ...bool) ([]Session, error) {
	var items []Session
	err := s.readView(ctx, func(view *Store) (err error) {
		items, err = view.list(ctx, open...)
		return err
	})
	return items, err
}

func (s *Store) list(ctx context.Context, open ...bool) ([]Session, error) {
	db := s.orm.WithContext(ctx)
	return readSessionGroups(db, sessionGroupQuery(db, open), 1000, 0, SessionSearch{Sort: SessionCreatedNewest})
}

func (s *Store) RuntimeSessions(ctx context.Context) ([]Session, error) {
	db := s.orm.WithContext(ctx)
	return readSessions(db, db.Table("sessions").Where("sessions.is_open=1"), -1, 0, SessionSearch{Sort: SessionCreatedNewest}, latestVisibleEventTime("sessions.id"))
}

// Apply only to the currently active run (r). Ended or reverted runs cannot
// leave a stale waiting badge. The lookup is bounded by the partial event index.
const runBackgroundWait = `COALESCE((SELECT json_extract(e.data,'$.status') FROM events e
 WHERE e.session_id=r.session_id AND json_extract(e.data,'$.runId')=r.id AND e.kind='run_background_wait'
 ORDER BY e.sequence DESC LIMIT 1),'')='waiting'`

func readSessions(db, query *gorm.DB, limit, offset int, search SessionSearch, eventTimeSQL string) ([]Session, error) {
	var rows []struct {
		View                titledSessionRow `gorm:"embedded"`
		UpdatedAt           string
		LatestReplySequence int64
		LatestRunStatus     string
		PendingInputCount   int
	}
	columns := titledSessionColumns + `,
  COALESCE((SELECT sequence FROM history_messages WHERE session_id=sessions.id AND role='assistant' ORDER BY sequence DESC LIMIT 1),0) AS latest_reply_sequence,
  COALESCE((SELECT status FROM history_runs WHERE session_id=sessions.id ORDER BY created_at DESC,id DESC LIMIT 1),'') AS latest_run_status,
  (SELECT COUNT(*) FROM queued_inputs WHERE session_id=sessions.id AND status IN ('queued','paused')) AS pending_input_count`
	if search.Sort.byUpdate() {
		// Read markers, pins and open/closed state do not append content events.
		columns += `, COALESCE(` + eventTimeSQL + `,sessions.created_at) AS updated_at`
	}
	if err := withSessionTitle(query).Select(columns).
		Order(search.order()).Limit(limit).Offset(offset).Find(&rows).Error; err != nil {
		return nil, err
	}
	result := make([]Session, 0, len(rows))
	if len(rows) == 0 {
		return result, nil
	}
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.View.Session.ID)
	}
	var runningRuns []struct {
		SessionID            string
		WaitingForBackground bool
	}
	var runningJobs, runningTasks []string
	if err := db.Raw(`SELECT r.session_id, (`+runBackgroundWait+`) AS waiting_for_background
 FROM runs r WHERE r.session_id IN ? AND r.status='running'`, ids).Scan(&runningRuns).Error; err != nil {
		return nil, err
	}
	if err := db.Table("jobs").Distinct("session_id").Where("session_id IN ? AND status IN ?", ids, []string{"starting", "running"}).Pluck("session_id", &runningJobs).Error; err != nil {
		return nil, err
	}
	if err := db.Table("agent_tasks").Distinct("session_id").Where("session_id IN ? AND status = ?", ids, "started").Pluck("session_id", &runningTasks).Error; err != nil {
		return nil, err
	}
	executing := make(map[string]bool, len(runningRuns)) // Value indicates waiting, presence indicates executing.
	running := make(map[string]bool, len(runningRuns)+len(runningJobs))
	for _, run := range runningRuns {
		executing[run.SessionID], running[run.SessionID] = run.WaitingForBackground, true
	}
	for _, id := range append(runningJobs, runningTasks...) {
		running[id] = true
	}
	for _, row := range rows {
		item := row.View.session()
		item.UpdatedAt = row.UpdatedAt
		item.Running = running[item.ID]
		item.WaitingForBackground, item.Executing = executing[item.ID]
		item.LatestReplySequence, item.LatestRunStatus, item.PendingInputCount = row.LatestReplySequence, row.LatestRunStatus, row.PendingInputCount
		result = append(result, item)
	}
	return result, nil
}
func (s *Store) SetOpen(ctx context.Context, id string, open bool) error {
	return s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error { return setSessionOpen(tx, id, open) })
}

func setSessionOpen(tx *gorm.DB, id string, open bool) error {
	value := 0
	if open {
		value = 1
	}
	if err := sessionRowsAffected(tx.Model(&sessionRow{}).Where("id = ?", id).Updates(map[string]any{
		"is_open": value, "open_revision": gorm.Expr("open_revision + CASE WHEN is_open<>? THEN 1 ELSE 0 END", value),
	})); err != nil {
		return err
	}
	if !open {
		return tx.Exec(`UPDATE runtime_events SET status='suppressed' WHERE session_id=? AND status IN ('pending','restart')`, id).Error
	}
	return nil
}
func (s *Store) SetPinned(ctx context.Context, id string, pinned bool) error {
	return sessionRowsAffected(s.orm.WithContext(ctx).Model(&sessionRow{}).Where("id = ?", id).Update("pinned", pinned))
}
func (s *Store) Delete(ctx context.Context, id string) error {
	return s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error { return deleteSessionRows(tx, id) })
}

func deleteSessionRows(tx *gorm.DB, id string) error {
	var count int64
	if err := tx.Table("conversation_branches").Where("root_id = ? OR parent_id = ?", id, id).Count(&count).Error; err != nil {
		return err
	}
	if count > 0 {
		return ErrBranchHasChildren
	}
	if err := sessionRowsAffected(tx.Where("id=?", id).Delete(&sessionRow{})); err != nil {
		return err
	}
	return nil
}
func (s *Store) Get(ctx context.Context, id string) (Session, error) {
	var row titledSessionRow
	err := withSessionTitle(s.orm.WithContext(ctx).Table("sessions")).Select(titledSessionColumns).
		Where("sessions.id = ?", id).Take(&row).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return Session{}, ErrNotFound
		}
		return Session{}, err
	}
	return row.session(), nil
}

// Keep driver absence compatible while exposing a storage-level identity to
// consumers. GORM's ErrRecordNotFound is converted at single-record reads.
var ErrNotFound = sql.ErrNoRows
