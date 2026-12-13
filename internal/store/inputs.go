package store

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"vista/internal/resources"
	"vista/internal/workerproto"
)

var ErrEmptyInput = errors.New("input must have text or an attachment")
var ErrNotRunning = errors.New("session has no running execution")
var ErrInputConsumed = errors.New("input has already been delivered or removed")

func (s *Store) QueueInput(ctx context.Context, sessionID, inputID, content string, modelKey ...string) (QueuedInput, Event, error) {
	return s.QueueInputWithImages(ctx, sessionID, inputID, content, nil, modelKey...)
}

func (s *Store) QueueInputWithImages(ctx context.Context, sessionID, inputID, content string, images []Image, modelKey ...string) (QueuedInput, Event, error) {
	return s.QueueInputWithDiagnostics(ctx, sessionID, inputID, content, images, false, modelKey...)
}

func (s *Store) QueueInputWithDiagnostics(ctx context.Context, sessionID, inputID, content string, images []Image, debug bool, modelKey ...string) (QueuedInput, Event, error) {
	return s.QueueDraftInput(ctx, sessionID, inputID, content, images, debug, nil, modelKey...)
}

func (s *Store) QueueDraftInput(ctx context.Context, sessionID, inputID, content string, images []Image, debug bool, draft *DraftVersion, modelKey ...string) (QueuedInput, Event, error) {
	content, images, unlock, err := s.prepareMessage(ctx, content, images)
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	defer unlock()
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	defer tx.Rollback()
	var open int
	if err := tx.WithContext(ctx).Raw("SELECT is_open FROM sessions WHERE id=?", sessionID).Row().Scan(&open); err != nil {
		return QueuedInput{}, Event{}, err
	}
	if open == 0 {
		return QueuedInput{}, Event{}, ErrClosed
	}
	var runID string
	if err := tx.WithContext(ctx).Raw("SELECT id FROM runs WHERE session_id=? AND status='running'", sessionID).Row().Scan(&runID); errors.Is(err, ErrNotFound) {
		return QueuedInput{}, Event{}, ErrNotRunning
	} else if err != nil {
		return QueuedInput{}, Event{}, err
	}
	var compacting bool
	if err := tx.WithContext(ctx).Raw(`SELECT EXISTS(SELECT 1 FROM events e JOIN runs r ON r.id=json_extract(e.data,'$.runId') WHERE e.session_id=? AND e.kind='context_status' AND r.id=? AND r.status='running' AND json_extract(e.data,'$.manual')=1)`, sessionID, runID).Row().Scan(&compacting); err != nil {
		return QueuedInput{}, Event{}, err
	}
	if compacting {
		return QueuedInput{}, Event{}, ErrBusy
	}
	input := QueuedInput{MessageText: len(images) > 0 && images[len(images)-1].MessageText, Debug: debug, ID: inputID, SessionID: sessionID, RunID: runID, Status: "queued", Content: content, ImageCount: len(images), CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	if len(modelKey) > 0 {
		input.ModelKey = modelKey[0]
	}
	if len(modelKey) > 1 {
		input.ReasoningEffort = modelKey[1]
	}
	// Keep writing the retired column for compatibility with existing databases.
	if _, err := execSQL(ctx, tx, "INSERT INTO queued_inputs(id,session_id,run_id,model_key,reasoning_effort,mode,status,content,image_count,created_at,debug) VALUES(?,?,?,?,?,'now',?,?,?,?,?)", input.ID, input.SessionID, input.RunID, input.ModelKey, input.ReasoningEffort, input.Status, input.Content, input.ImageCount, input.CreatedAt, input.Debug); err != nil {
		return QueuedInput{}, Event{}, err
	}
	if err := s.writeImages(ctx, tx, sessionID, "queued_input_resources", "input_id", input.ID, images, draftKey(draft)); err != nil {
		return QueuedInput{}, Event{}, err
	}
	event, err := appendEvent(ctx, tx, sessionID, "input_queued", input)
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	if err := consumeDraft(ctx, tx, draft); err != nil {
		return QueuedInput{}, Event{}, err
	}
	if err := tx.Commit().Error; err != nil {
		return QueuedInput{}, Event{}, err
	}
	return input, event, nil
}

type CompletedReply struct {
	ID      string
	Content string
	Output  ModelOutputRef
}

func (s *Store) DeliverInput(ctx context.Context, sessionID, runID, inputID, messageID string, replies ...CompletedReply) (*Message, error) {
	if len(replies) > 1 {
		return nil, errors.New("invalid completed reply count")
	}
	if len(replies) == 1 {
		reply := replies[0]
		if reply.ID == "" || strings.TrimSpace(reply.Content) == "" || len(reply.Content) > 8192 || !utf8.ValidString(reply.Content) || reply.Output.Turn <= 0 || reply.Output.Bytes <= 0 {
			return nil, errors.New("invalid completed reply")
		}
	}
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var input QueuedInput
	err = tx.WithContext(ctx).Raw("SELECT id,session_id,run_id,model_key,reasoning_effort,status,content,image_count,created_at,debug FROM queued_inputs WHERE id=? AND session_id=?", inputID, sessionID).Row().Scan(&input.ID, &input.SessionID, &input.RunID, &input.ModelKey, &input.ReasoningEffort, &input.Status, &input.Content, &input.ImageCount, &input.CreatedAt, &input.Debug)
	if errors.Is(err, ErrNotFound) || (err == nil && (input.RunID != runID || input.Status != "queued")) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var active int
	if err := tx.WithContext(ctx).Raw("SELECT COUNT(*) FROM runs WHERE id=? AND session_id=? AND status='running'", runID, sessionID).Row().Scan(&active); err != nil {
		return nil, err
	}
	if active == 0 {
		return nil, nil
	}
	// The previous answer and its follow-up are one durable boundary. A
	// concurrent withdrawal cannot leave a spurious reply or reorder them.
	if len(replies) == 1 {
		if err := appendCompletedReply(ctx, tx, sessionID, runID, replies[0]); err != nil {
			return nil, err
		}
	}
	var sequence int64
	if err := nextEventSequence(ctx, tx, sessionID, &sequence); err != nil {
		return nil, err
	}
	message := Message{ID: messageID, SessionID: sessionID, RunID: runID, Sequence: sequence, Role: "user", Content: input.Content, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	if _, err := execSQL(ctx, tx, "INSERT INTO messages(id,session_id,run_id,sequence,role,content,created_at) VALUES(?,?,?,?,?,?,?)", message.ID, message.SessionID, message.RunID, message.Sequence, message.Role, message.Content, message.CreatedAt); err != nil {
		return nil, err
	}
	if _, err := execSQL(ctx, tx, "INSERT INTO message_resources(message_id,position,hash,name,reference_only,message_text) SELECT ?,position,hash,name,reference_only,message_text FROM queued_input_resources WHERE input_id=?", message.ID, input.ID); err != nil {
		return nil, err
	}
	if err := tx.WithContext(ctx).Raw("SELECT COUNT(*),COALESCE(SUM(r.bytes),0) FROM message_resources JOIN resources r USING(hash) WHERE message_id=?", message.ID).Row().Scan(&message.ImageCount, &message.ImageBytes); err != nil {
		return nil, err
	}
	if _, err := execSQL(ctx, tx, "DELETE FROM queued_input_resources WHERE input_id=?", input.ID); err != nil {
		return nil, err
	}
	if _, err := execSQL(ctx, tx, "UPDATE queued_inputs SET status='delivered' WHERE id=?", inputID); err != nil {
		return nil, err
	}
	if _, err := appendEvent(ctx, tx, sessionID, "message", message); err != nil {
		return nil, err
	}
	if _, err := appendEvent(ctx, tx, sessionID, "input_delivered", map[string]string{"id": inputID, "runId": runID}); err != nil {
		return nil, err
	}
	if err := tx.Commit().Error; err != nil {
		return nil, err
	}
	return &message, nil
}

func appendCompletedReply(ctx context.Context, tx *gorm.DB, sessionID, runID string, reply CompletedReply) error {
	var persisted int
	if err := tx.WithContext(ctx).Raw("SELECT COALESCE(MAX(offset+length),0) FROM model_output_chunks WHERE session_id=? AND run_id=? AND turn=?", sessionID, runID, reply.Output.Turn).Row().Scan(&persisted); err != nil {
		return err
	}
	if persisted != reply.Output.Bytes {
		return errors.New("full model output is incomplete")
	}
	var exists bool
	if err := tx.WithContext(ctx).Raw("SELECT EXISTS(SELECT 1 FROM messages WHERE session_id=? AND run_id=? AND role='assistant' AND output_turn=?)", sessionID, runID, reply.Output.Turn).Row().Scan(&exists); err != nil {
		return err
	}
	if exists {
		return nil
	}
	message := Message{ID: reply.ID, SessionID: sessionID, RunID: runID, Role: "assistant", Content: reply.Content,
		OutputTurn: reply.Output.Turn, OutputBytes: reply.Output.Bytes, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	if err := nextEventSequence(ctx, tx, sessionID, &message.Sequence); err != nil {
		return err
	}
	if err := tx.WithContext(ctx).Raw("SELECT COALESCE(MAX(sequence),0) FROM messages WHERE session_id=? AND run_id=? AND role='assistant'", sessionID, runID).Row().Scan(&message.ResultsAfter); err != nil {
		return err
	}
	if err := tx.WithContext(ctx).Raw("SELECT provider_id,model_id,model_key FROM runs WHERE id=? AND session_id=?", runID, sessionID).Row().Scan(&message.Provider, &message.ModelID, &message.ModelKey); err != nil {
		return err
	}
	if _, err := execSQL(ctx, tx, "INSERT INTO messages(id,session_id,run_id,sequence,role,content,created_at,provider_id,model_id,model_key,output_turn,output_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", message.ID, message.SessionID, message.RunID, message.Sequence, message.Role, message.Content, message.CreatedAt, message.Provider, message.ModelID, message.ModelKey, message.OutputTurn, message.OutputBytes); err != nil {
		return err
	}
	_, err := appendEvent(ctx, tx, sessionID, "message", message)
	return err
}

func (s *Store) NextQueuedInput(ctx context.Context, sessionID string) (*QueuedInput, error) {
	var input QueuedInput
	err := s.orm.WithContext(ctx).Raw("SELECT q.id,q.session_id,q.run_id,q.model_key,q.reasoning_effort,q.status,q.content,q.image_count,q.created_at,q.debug FROM queued_inputs q JOIN sessions s ON s.id=q.session_id WHERE q.session_id=? AND q.status='queued' AND s.pending_kind<>'question' ORDER BY q.created_at,q.id LIMIT 1", sessionID).Row().Scan(&input.ID, &input.SessionID, &input.RunID, &input.ModelKey, &input.ReasoningEffort, &input.Status, &input.Content, &input.ImageCount, &input.CreatedAt, &input.Debug)
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &input, nil
}

func (s *Store) BeginQueuedRun(ctx context.Context, sessionID, inputID, runID, messageID string, selectedModelKey ...string) (*Message, error) {
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var input QueuedInput
	err = tx.WithContext(ctx).Raw("SELECT id,session_id,run_id,model_key,reasoning_effort,status,content,image_count,created_at,debug FROM queued_inputs WHERE id=? AND session_id=?", inputID, sessionID).Row().Scan(&input.ID, &input.SessionID, &input.RunID, &input.ModelKey, &input.ReasoningEffort, &input.Status, &input.Content, &input.ImageCount, &input.CreatedAt, &input.Debug)
	if err != nil {
		return nil, err
	}
	if input.Status != "queued" {
		return nil, ErrBusy
	}
	if len(selectedModelKey) > 0 {
		input.ModelKey = selectedModelKey[0]
	}
	var open, running int
	var pendingKind string
	if err := tx.WithContext(ctx).Raw("SELECT is_open,pending_kind FROM sessions WHERE id=?", sessionID).Row().Scan(&open, &pendingKind); err != nil {
		return nil, err
	}
	if open == 0 {
		return nil, ErrClosed
	}
	if pendingKind == "question" {
		return nil, ErrBusy
	}
	if err := tx.WithContext(ctx).Raw("SELECT COUNT(*) FROM runs WHERE session_id=? AND status='running'", sessionID).Row().Scan(&running); err != nil {
		return nil, err
	}
	if running != 0 {
		return nil, ErrBusy
	}
	if _, err := execSQL(ctx, tx, "UPDATE sessions SET pending_kind='',pending_content='',pending_run_id='' WHERE id=?", sessionID); err != nil {
		return nil, err
	}
	if input.ModelKey != "" {
		if _, err := execSQL(ctx, tx, "UPDATE sessions SET model_key=? WHERE id=?", input.ModelKey, sessionID); err != nil {
			return nil, err
		}
	}
	at := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := execSQL(ctx, tx, "INSERT INTO runs(id,session_id,status,created_at) VALUES(?,?,'running',?)", runID, sessionID, at); err != nil {
		return nil, err
	}
	var sequence int64
	if err := nextEventSequence(ctx, tx, sessionID, &sequence); err != nil {
		return nil, err
	}
	message := Message{ID: messageID, SessionID: sessionID, RunID: runID, Sequence: sequence, Role: "user", Content: input.Content, CreatedAt: at}
	if _, err := execSQL(ctx, tx, "INSERT INTO messages(id,session_id,run_id,sequence,role,content,created_at) VALUES(?,?,?,?,?,?,?)", message.ID, message.SessionID, message.RunID, message.Sequence, message.Role, message.Content, message.CreatedAt); err != nil {
		return nil, err
	}
	if _, err := execSQL(ctx, tx, "INSERT INTO message_resources(message_id,position,hash,name,reference_only,message_text) SELECT ?,position,hash,name,reference_only,message_text FROM queued_input_resources WHERE input_id=?", message.ID, input.ID); err != nil {
		return nil, err
	}
	if err := tx.WithContext(ctx).Raw("SELECT COUNT(*),COALESCE(SUM(r.bytes),0) FROM message_resources JOIN resources r USING(hash) WHERE message_id=?", message.ID).Row().Scan(&message.ImageCount, &message.ImageBytes); err != nil {
		return nil, err
	}
	if _, err := execSQL(ctx, tx, "DELETE FROM queued_input_resources WHERE input_id=?", input.ID); err != nil {
		return nil, err
	}
	if _, err := execSQL(ctx, tx, "UPDATE queued_inputs SET status='delivered',run_id=? WHERE id=?", runID, inputID); err != nil {
		return nil, err
	}
	if _, err := execSQL(ctx, tx, "UPDATE queued_inputs SET run_id=? WHERE session_id=? AND status='queued'", runID, sessionID); err != nil {
		return nil, err
	}
	if _, err := appendEvent(ctx, tx, sessionID, "message", message); err != nil {
		return nil, err
	}
	if _, err := appendEvent(ctx, tx, sessionID, "input_delivered", map[string]string{"id": inputID, "runId": runID}); err != nil {
		return nil, err
	}
	if err := tx.Commit().Error; err != nil {
		return nil, err
	}
	return &message, nil
}

func (s *Store) MarkQueuedInputs(ctx context.Context, sessionID, runID, status string) error {
	if status != "interrupted" && status != "capacity_rejected" {
		return errors.New("invalid queued input status")
	}
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := markQueuedInTx(ctx, tx, sessionID, runID, status); err != nil {
		return err
	}
	return tx.Commit().Error
}

func markQueuedInTx(ctx context.Context, tx *gorm.DB, sessionID, runID, status string) error {
	// Pause only the inputs already waiting at this boundary. New submissions
	// remain deliverable; text and attachments stay available for resumption.
	if status == "interrupted" || status == "capacity_rejected" {
		status = "paused"
	}
	query := "SELECT id FROM queued_inputs WHERE session_id=? AND status='queued'"
	args := []any{sessionID}
	rows, err := tx.WithContext(ctx).Raw(query, args...).Rows()
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, id := range ids {
		if _, err := execSQL(ctx, tx, "UPDATE queued_inputs SET status=? WHERE id=?", status, id); err != nil {
			return err
		}
		if _, err := appendEvent(ctx, tx, sessionID, "input_status", map[string]string{"id": id, "status": status}); err != nil {
			return err
		}
	}
	return syncInputQueueState(ctx, tx, sessionID)
}

// The session flag summarizes pending inputs for the UI; individual statuses
// decide delivery. An empty queue must not leave future submissions paused.
func syncInputQueueState(ctx context.Context, tx *gorm.DB, sessionID string) error {
	var paused bool
	if err := tx.WithContext(ctx).Raw("SELECT EXISTS(SELECT 1 FROM queued_inputs WHERE session_id=? AND status='paused')", sessionID).Row().Scan(&paused); err != nil {
		return err
	}
	result, err := execSQL(ctx, tx, "UPDATE sessions SET input_queue_paused=? WHERE id=? AND input_queue_paused<>?", paused, sessionID, paused)
	if err != nil {
		return err
	}
	changed, err := result.RowsAffected()
	if err != nil || changed == 0 {
		return err
	}
	_, err = appendEvent(ctx, tx, sessionID, "input_queue_state", map[string]bool{"paused": paused})
	return err
}

// PendingInput is the current composer's projection, not delivery configuration
// or retained input history. Read it on the transaction-local snapshot Store.
type PendingInput struct {
	MessageText bool   `json:"messageText,omitempty"`
	ID          string `json:"id"`
	Status      string `json:"status"`
	Content     string `json:"content"`
	ImageCount  int    `json:"imageCount,omitempty"`
}

func (s *Store) PendingInputs(ctx context.Context, sessionID string) ([]PendingInput, error) {
	out := []PendingInput{}
	err := s.orm.WithContext(ctx).Table("queued_inputs").Select("id,status,content,image_count,"+queuedTextExists+" AS message_text").
		Where("session_id = ? AND status IN ?", sessionID, []string{"queued", "paused"}).
		Order("created_at,id").Find(&out).Error
	return out, err
}

const queuedTextExists = `EXISTS(SELECT 1 FROM queued_input_resources WHERE input_id=queued_inputs.id AND message_text=1)`

func (s *Store) RecentInputs(ctx context.Context, sessionID string) ([]QueuedInput, error) {
	rows, err := s.orm.WithContext(ctx).Raw("SELECT id,session_id,run_id,model_key,reasoning_effort,status,content,image_count,created_at,debug,"+queuedTextExists+" FROM queued_inputs WHERE session_id=? AND (status IN ('queued','paused') OR id IN (SELECT id FROM queued_inputs WHERE session_id=? AND status NOT IN ('queued','paused') ORDER BY created_at DESC,id DESC LIMIT 20)) ORDER BY created_at,id", sessionID, sessionID).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []QueuedInput{}
	for rows.Next() {
		var input QueuedInput
		if err := rows.Scan(&input.ID, &input.SessionID, &input.RunID, &input.ModelKey, &input.ReasoningEffort, &input.Status, &input.Content, &input.ImageCount, &input.CreatedAt, &input.Debug, &input.MessageText); err != nil {
			return nil, err
		}
		out = append(out, input)
	}
	return out, rows.Err()
}

func (s *Store) NextInterjection(ctx context.Context, sessionID, runID string) (*QueuedInput, error) {
	var input QueuedInput
	err := s.orm.WithContext(ctx).Raw(`SELECT q.id,q.session_id,q.run_id,q.model_key,q.reasoning_effort,q.status,q.content,q.image_count,q.created_at,q.debug
 FROM queued_inputs q JOIN runs r ON r.id=q.run_id
 WHERE q.session_id=? AND q.run_id=? AND q.status='queued' AND r.status='running'
 ORDER BY q.created_at,q.id LIMIT 1`, sessionID, runID).Row().Scan(&input.ID, &input.SessionID, &input.RunID, &input.ModelKey, &input.ReasoningEffort, &input.Status, &input.Content, &input.ImageCount, &input.CreatedAt, &input.Debug)
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	return &input, err
}

func (s *Store) queuedInputRefs(ctx context.Context, sessionID, inputID string) ([]resources.Ref, error) {
	rows, err := s.orm.WithContext(ctx).Raw(`SELECT r.hash,r.media_type,r.bytes,i.name,i.reference_only,i.message_text FROM queued_input_resources i JOIN resources r ON r.hash=i.hash JOIN queued_inputs q ON q.id=i.input_id WHERE q.session_id=? AND q.id=? ORDER BY i.position`, sessionID, inputID).Rows()
	if err != nil {
		return nil, err
	}
	return readResourceRows(rows, true)
}

func (s *Store) QueuedInputImages(ctx context.Context, sessionID, inputID string) ([]Image, error) {
	refs, err := s.queuedInputRefs(ctx, sessionID, inputID)
	if err != nil {
		return nil, err
	}
	return s.ResolveImages(ctx, refs)
}

// InputDraft is the editor's explicit read, not the lightweight queue snapshot.
func (s *Store) InputDraft(ctx context.Context, sessionID, inputID string) (QueuedInput, []resources.Ref, error) {
	var input QueuedInput
	var refs []resources.Ref
	err := s.readView(ctx, func(view *Store) error {
		var err error
		input, err = readInput(ctx, view.orm, sessionID, inputID)
		if err != nil {
			return err
		}
		if input.Status != "queued" && input.Status != "paused" {
			return ErrInputConsumed
		}
		refs, err = view.queuedInputRefs(ctx, sessionID, inputID)
		return err
	})
	if err == nil {
		input.Content, refs, err = s.editableText(ctx, input.Content, refs)
		input.ImageCount = len(refs)
	}
	return input, refs, err
}

// UpdateInput and delivery each own a database transaction, so an acknowledged
// edit or withdrawal cannot race a Worker into executing an older copy.
func (s *Store) UpdateInput(ctx context.Context, sessionID, inputID, content string) (QueuedInput, Event, error) {
	empty := strings.TrimSpace(content) == ""
	// Check before publishing, then recheck after publication in the edit
	// transaction. Invalid or already-consumed inputs must not create files.
	if len(content) > workerproto.MaxInlineUserBytes {
		input, err := readInput(ctx, s.orm, sessionID, inputID)
		if err != nil {
			return QueuedInput{}, Event{}, err
		}
		if input.Status != "queued" && input.Status != "paused" {
			return QueuedInput{}, Event{}, ErrInputConsumed
		}
	}
	content, text, unlock, err := s.prepareMessage(ctx, content, nil)
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	defer unlock()
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	defer tx.Rollback()
	input, err := readInput(ctx, tx, sessionID, inputID)
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	if input.Status != "queued" && input.Status != "paused" {
		return QueuedInput{}, Event{}, ErrInputConsumed
	}
	input.Content = content
	result, err := execSQL(ctx, tx, `DELETE FROM queued_input_resources WHERE input_id=? AND message_text=1`, input.ID)
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	removed, err := result.RowsAffected()
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	input.ImageCount -= int(removed)
	if empty && input.ImageCount == 0 {
		return QueuedInput{}, Event{}, ErrEmptyInput
	}
	input.MessageText = len(text) != 0
	if input.MessageText {
		if err := s.writeImagesAt(ctx, tx, sessionID, "queued_input_resources", "input_id", input.ID, input.ImageCount, text); err != nil {
			return QueuedInput{}, Event{}, err
		}
		input.ImageCount++
	}
	var running string
	err = tx.WithContext(ctx).Raw("SELECT id FROM runs WHERE session_id=? AND status='running'", sessionID).Row().Scan(&running)
	if err == nil {
		input.RunID = running
	} else if !errors.Is(err, ErrNotFound) {
		return QueuedInput{}, Event{}, err
	}
	if _, err := execSQL(ctx, tx, "UPDATE queued_inputs SET content=?,run_id=?,image_count=? WHERE id=?", input.Content, input.RunID, input.ImageCount, input.ID); err != nil {
		return QueuedInput{}, Event{}, err
	}
	// Updates merge into the previous queue item. Explicitly clear both
	// fields when an edit moves the message back inline.
	update := struct {
		QueuedInput
		MessageText bool `json:"messageText"`
		ImageCount  int  `json:"imageCount"`
	}{input, input.MessageText, input.ImageCount}
	event, err := appendEvent(ctx, tx, sessionID, "input_updated", update)
	if err != nil {
		return QueuedInput{}, Event{}, err
	}
	return input, event, tx.Commit().Error
}

func readInput(ctx context.Context, tx *gorm.DB, sessionID, inputID string) (QueuedInput, error) {
	var input QueuedInput
	err := tx.WithContext(ctx).Raw("SELECT id,session_id,run_id,model_key,reasoning_effort,status,content,image_count,created_at,debug FROM queued_inputs WHERE id=? AND session_id=?", inputID, sessionID).Row().Scan(&input.ID, &input.SessionID, &input.RunID, &input.ModelKey, &input.ReasoningEffort, &input.Status, &input.Content, &input.ImageCount, &input.CreatedAt, &input.Debug)
	return input, err
}

func (s *Store) RemoveInput(ctx context.Context, sessionID, inputID string, withdraw bool) (QueuedInput, []Image, Event, error) {
	var textHash, original string
	if withdraw {
		refs, err := s.queuedInputRefs(ctx, sessionID, inputID)
		if err != nil {
			return QueuedInput{}, nil, Event{}, err
		}
		for _, ref := range refs {
			if ref.MessageText {
				textHash = ref.Hash
				original, _, err = s.editableText(ctx, "", refs)
				if err != nil {
					return QueuedInput{}, nil, Event{}, err
				}
				break
			}
		}
	}
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return QueuedInput{}, nil, Event{}, err
	}
	defer tx.Rollback()
	input, err := readInput(ctx, tx, sessionID, inputID)
	if err != nil {
		return QueuedInput{}, nil, Event{}, err
	}
	if input.Status != "queued" && input.Status != "paused" {
		return QueuedInput{}, nil, Event{}, ErrInputConsumed
	}
	images := []Image{}
	if withdraw {
		rows, err := tx.WithContext(ctx).Raw(`SELECT r.hash,r.media_type,r.bytes,i.name,i.reference_only,i.message_text FROM queued_input_resources i JOIN resources r ON r.hash=i.hash WHERE input_id=? ORDER BY position`, input.ID).Rows()
		if err != nil {
			return QueuedInput{}, nil, Event{}, err
		}
		refs, err := readResourceRows(rows, true)
		if err != nil {
			return QueuedInput{}, nil, Event{}, err
		}
		for _, ref := range refs {
			if ref.MessageText {
				if ref.Hash != textHash {
					return QueuedInput{}, nil, Event{}, ErrDraftConflict
				}
				input.Content = original
				continue
			}
			images = append(images, Image{Hash: ref.Hash, Name: ref.Name, Bytes: ref.Bytes, MediaType: ref.MediaType, ReferenceOnly: ref.ReferenceOnly})
		}
		input.ImageCount = len(images)
	}
	input.Status = "deleted"
	if withdraw {
		input.Status = "withdrawn"
	}
	if _, err := execSQL(ctx, tx, "UPDATE queued_inputs SET status=? WHERE id=?", input.Status, input.ID); err != nil {
		return QueuedInput{}, nil, Event{}, err
	}
	if _, err := execSQL(ctx, tx, "DELETE FROM queued_input_resources WHERE input_id=?", input.ID); err != nil {
		return QueuedInput{}, nil, Event{}, err
	}
	event, err := appendEvent(ctx, tx, sessionID, "input_status", map[string]string{"id": input.ID, "status": input.Status})
	if err != nil {
		return QueuedInput{}, nil, Event{}, err
	}
	if err := syncInputQueueState(ctx, tx, sessionID); err != nil {
		return QueuedInput{}, nil, Event{}, err
	}
	return input, images, event, tx.Commit().Error
}

func (s *Store) ResumeInputs(ctx context.Context, sessionID string) (Event, error) {
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return Event{}, err
	}
	defer tx.Rollback()
	var open int
	if err := tx.WithContext(ctx).Raw("SELECT is_open FROM sessions WHERE id=?", sessionID).Row().Scan(&open); err != nil {
		return Event{}, err
	}
	if open == 0 {
		return Event{}, ErrClosed
	}
	if _, err := execSQL(ctx, tx, "UPDATE sessions SET input_queue_paused=0 WHERE id=?", sessionID); err != nil {
		return Event{}, err
	}
	if _, err := execSQL(ctx, tx, "UPDATE queued_inputs SET status='queued' WHERE session_id=? AND status='paused'", sessionID); err != nil {
		return Event{}, err
	}
	// Rebind interjections when a resumed queue joins an execution started later.
	if _, err := execSQL(ctx, tx, "UPDATE queued_inputs SET run_id=(SELECT id FROM runs WHERE session_id=? AND status='running') WHERE session_id=? AND status='queued' AND EXISTS(SELECT 1 FROM runs WHERE session_id=? AND status='running')", sessionID, sessionID, sessionID); err != nil {
		return Event{}, err
	}
	event, err := appendEvent(ctx, tx, sessionID, "input_queue_state", map[string]bool{"paused": false})
	if err != nil {
		return Event{}, err
	}
	return event, tx.Commit().Error
}
