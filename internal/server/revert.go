package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"
	"vista/internal/resources"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func (a *App) lockSessionMutation(id string) func() {
	value, _ := a.sessionMutations.LoadOrStore(id, &sync.Mutex{})
	mu := value.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

type revertedImage = resources.Ref
type revertedConversation struct {
	Message    store.Message         `json:"message"`
	Images     []revertedImage       `json:"images"`
	Session    *store.Session        `json:"session,omitempty"`
	JobsToStop []store.WithdrawalJob `json:"jobsToStop,omitempty"`
	store.HistoryChange
}

func (a *App) messageDraft(ctx context.Context, sessionID, messageID string) (revertedConversation, error) {
	message, images, change, err := a.store.HistoryDraft(ctx, sessionID, messageID)
	return revertedConversation{Message: message, Images: append([]revertedImage{}, images...), HistoryChange: change, JobsToStop: change.JobsToStop}, err
}

func (a *App) revertConversation(ctx context.Context, sessionID, messageID string, change store.HistoryChange, retain ...resources.Ref) (revertedConversation, error) {
	// Replacements pass only the attachments the user kept. Do not load the
	// old (possibly large) message or infer a withdrawal from an empty list.
	var result revertedConversation
	if !change.WantsBranch() {
		return result, a.withdrawInPlace(ctx, sessionID, messageID, change)
	}
	branch, err := a.store.ForkForChange(ctx, sessionID, uuid.NewString(), messageID, change, retain...)
	if err != nil {
		return result, err
	}
	item, err := a.store.Get(ctx, branch.ID)
	if err != nil {
		return result, err
	}
	result.Session = &item
	a.notifySession(sessionID, "sessions")
	if branch.RootID != sessionID {
		a.notifySession(branch.RootID)
	}
	if item.Open {
		_ = a.startWorker(branch.ID)
	}
	return result, nil
}

// The session mutation lock keeps input admission serialized with withdrawal.
// Worker result commits and wakeups do not take that lock.
func (a *App) withdrawInPlace(ctx context.Context, sessionID, messageID string, change store.HistoryChange) error {
	for {
		_, stops, err := a.store.WithdrawInPlace(ctx, sessionID, messageID, change)
		if err != nil {
			return err
		}
		switch {
		case stops.RunID != "":
			// Stop the reply first: while it runs it can still start more jobs.
			err = a.stopWithdrawalReply(ctx, sessionID, stops.RunID)
		case len(stops.Jobs) != 0:
			err = a.stopWithdrawalJobs(ctx, sessionID, stops.Jobs)
		default:
			a.notifySession(sessionID, "sessions")
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func (a *App) stopWithdrawalReply(ctx context.Context, sessionID, runID string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	wake, unwatch := a.hub.watchRun(sessionID)
	defer unwatch()
	sendErr := a.cancelRun(ctx, sessionID, runID)
	for {
		active, err := a.store.RunningRunID(ctx, sessionID)
		if errors.Is(err, store.ErrNotFound) || err == nil && active != runID {
			return nil
		}
		if err != nil {
			return err
		}
		if sendErr != nil {
			return fmt.Errorf("could not stop the reply: %w", sendErr)
		}
		select {
		case <-wake:
		case <-ctx.Done():
			return fmt.Errorf("waiting for the reply to stop: %w", ctx.Err())
		case <-a.ctx.Done():
			return a.ctx.Err()
		}
	}
}

type withdrawalJobStopError struct {
	jobID string
	cause error
}

func (e *withdrawalJobStopError) Error() string {
	return fmt.Sprintf("could not stop background job %s: %v", e.jobID, e.cause)
}

func (e *withdrawalJobStopError) Unwrap() error { return e.cause }

func (a *App) stopWithdrawalJobs(ctx context.Context, sessionID string, jobs []store.WithdrawalJob) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	wake, unwatch := a.hub.watchRun(sessionID)
	defer unwatch()
	for _, job := range jobs {
		if err := ctx.Err(); err != nil {
			return &withdrawalJobStopError{job.ID, err}
		}
		if err := a.sendWorker(sessionID, workerproto.Command{Action: "stop_job_for_withdrawal", RunID: job.RunID, JobID: job.ID}); err != nil {
			// The worker or job might have exited since the plan was read.
			stored, readErr := a.store.GetJob(ctx, sessionID, job.ID)
			if readErr != nil || stored.Status == "starting" || stored.Status == "running" {
				return &withdrawalJobStopError{job.ID, err}
			}
		}
	}
	for _, job := range jobs {
		for {
			stored, err := a.store.GetJob(ctx, sessionID, job.ID)
			if err != nil {
				return &withdrawalJobStopError{job.ID, err}
			}
			if stored.Status != "starting" && stored.Status != "running" {
				break
			}
			select {
			case <-wake:
			case <-ctx.Done():
				return &withdrawalJobStopError{job.ID, ctx.Err()}
			case <-a.ctx.Done():
				return a.ctx.Err()
			}
		}
	}
	return nil
}

func revertHTTPError(w http.ResponseWriter, err error) {
	var jobFailure *withdrawalJobStopError
	switch {
	case errors.As(err, &jobFailure):
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		jsonOut(w, map[string]any{"code": "withdrawal_job_stop_failed", "message": "Could not stop a background job. The message was not withdrawn.", "details": map[string]string{"jobId": jobFailure.jobID}})
	case errors.Is(err, store.ErrWithdrawalJobsChanged):
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		jsonOut(w, map[string]string{"code": "withdrawal_jobs_changed", "message": err.Error()})
	case errors.Is(err, store.ErrBusy), errors.Is(err, store.ErrBranchRunning), errors.Is(err, store.ErrClosed), errors.Is(err, store.ErrHistoryChanged), errors.Is(err, store.ErrHistoryBusy):
		http.Error(w, err.Error(), http.StatusConflict)
	case errors.Is(err, store.ErrNotFound):
		http.Error(w, "history no longer exists", http.StatusNotFound)
	default:
		http.Error(w, "Could not change conversation history: "+err.Error(), http.StatusInternalServerError)
	}
}

func (a *App) revertMessage(w http.ResponseWriter, r *http.Request, sessionID, messageID string) {
	var change store.HistoryChange
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	// An empty legacy request still means fork, not a replacement of history.
	if err := decoder.Decode(&change); err != io.EOF && (err != nil || decoder.Decode(new(any)) != io.EOF) {
		http.Error(w, "invalid history change", http.StatusBadRequest)
		return
	}
	draft, err := a.messageDraft(r.Context(), sessionID, messageID)
	if err != nil {
		revertHTTPError(w, err)
		return
	}
	// A reference-only attachment need not have any bytes on the client.
	// Transfer only the target's ordinary references, validated by the fork
	// transaction. Legacy inline images are restored from their bytes as before.
	var retain []resources.Ref
	for _, ref := range draft.Images {
		if ref.ReferenceOnly {
			retain = append(retain, ref)
		}
	}
	result, err := a.revertConversation(r.Context(), sessionID, messageID, change, retain...)
	if err != nil {
		revertHTTPError(w, err)
		return
	}
	draft.Session = result.Session
	draft.JobsToStop = nil
	jsonOut(w, draft)
}

func (a *App) historyVersions(w http.ResponseWriter, r *http.Request, sessionID string, tail []string) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodGet && len(tail) == 0 {
		var before int64
		if cursor := r.URL.Query().Get("before"); cursor != "" {
			var err error
			before, err = strconv.ParseInt(cursor, 10, 64)
			if err != nil || before < 1 {
				http.Error(w, "invalid history cursor", 400)
				return
			}
		}
		page, err := a.store.HistoryVersions(r.Context(), sessionID, before)
		if err != nil {
			revertHTTPError(w, err)
			return
		}
		jsonOut(w, page)
		return
	}
	if len(tail) != 1 {
		http.NotFound(w, r)
		return
	}
	version, err := strconv.ParseInt(tail[0], 10, 64)
	if err != nil || version < 1 {
		http.NotFound(w, r)
		return
	}
	switch r.Method {
	case http.MethodGet:
		preview, err := a.store.PreviewHistoryVersion(r.Context(), sessionID, version)
		if err != nil {
			revertHTTPError(w, err)
			return
		}
		jsonOut(w, preview)
	case http.MethodPost:
		var input struct {
			ThroughSequence *int64 `json:"throughSequence"`
		}
		if !decodeSelectionBody(w, r, &input) {
			return
		}
		if _, err := a.store.RestoreHistoryVersion(r.Context(), sessionID, version, input.ThroughSequence); err != nil {
			revertHTTPError(w, err)
			return
		}
		a.notifySession(sessionID, "sessions")
		w.WriteHeader(http.StatusNoContent)
	default:
		w.Header().Set("Allow", "GET, POST")
		http.Error(w, "method", http.StatusMethodNotAllowed)
	}
}
