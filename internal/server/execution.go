package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	modelcfg "vista/internal/model"
	"vista/internal/modeltrace"
	"vista/internal/network"
	"vista/internal/platform"
	"vista/internal/provider"
	"vista/internal/question"
	"vista/internal/replylanguage"
	"vista/internal/resources"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func supportsImageInput(protocol string) bool {
	return provider.SupportsImageInput(protocol)
}

func workerImages(images []store.Image) []workerproto.Image {
	result := make([]workerproto.Image, 0, len(images))
	for _, image := range images {
		result = append(result, image.Ref())
	}
	return result
}

// Transport safety bound on the entire encoded request, not the inline
// message threshold. Larger documents can use attachment upload instead.
const maxUserRequestBytes = 32 << 20

func decodeUserRequest(w http.ResponseWriter, r *http.Request, value any, strict bool) bool {
	const tooLarge = "message request exceeds 32 MiB; attach larger documents as files"
	if r.ContentLength > maxUserRequestBytes {
		http.Error(w, tooLarge, http.StatusRequestEntityTooLarge)
		return false
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxUserRequestBytes))
	if strict {
		decoder.DisallowUnknownFields()
	}
	err := decoder.Decode(value)
	if err == nil {
		err = decoder.Decode(new(any))
		if err == io.EOF {
			return true
		}
	}
	var size *http.MaxBytesError
	if errors.As(err, &size) {
		http.Error(w, tooLarge, http.StatusRequestEntityTooLarge)
	} else {
		http.Error(w, "invalid message request", http.StatusBadRequest)
	}
	return false
}

func (a *App) submitMessage(w http.ResponseWriter, r *http.Request, sessionID string) {
	debug := requestDebugMode(r)
	var input struct {
		HistoryChange     store.HistoryChange `json:"historyChange"`
		ReplacesMessageID string              `json:"replacesMessageId"`
		Content           string              `json:"content"`
		Mode              string              `json:"mode"` // Legacy immediate sends remain accepted.
		ModelKey          string              `json:"modelKey"`
		ReasoningEffort   *string             `json:"reasoningEffort"`
		ProcessingTier    *string             `json:"processingTier"`

		Draft         *store.DraftVersion `json:"draft,omitempty"`
		QuestionReply *question.Reply     `json:"questionReply,omitempty"`
		Images        []resources.Ref     `json:"images"`
		Paths         []string            `json:"attachmentPaths"`
	}
	// Preserve compatibility with older clients sending retired selection fields.
	if !decodeUserRequest(w, r, &input, false) {
		return
	}
	if !resources.ValidAttachmentPaths(input.Paths) || len(input.Paths) > 0 && input.QuestionReply != nil {
		http.Error(w, "invalid attachment paths", 400)
		return
	}
	if len(input.Paths) > 0 {
		paths, _ := json.Marshal(input.Paths)
		if input.Content != "" {
			input.Content += "\n\n"
		}
		input.Content += "Local file attachments (read with tools if needed): " + string(paths)
	}
	if input.QuestionReply == nil && strings.TrimSpace(input.Content) == "" && len(input.Images) == 0 {
		http.Error(w, "message must have text or an attachment", 400)
		return
	}
	if d := input.Draft; d != nil && (d.Revision < 1 || d.Key != sessionID && d.Key != store.HomeDraft || input.QuestionReply != nil || input.ReplacesMessageID != "") {
		http.Error(w, "invalid sent draft", 400)
		return
	}
	if len(input.Content) > workerproto.MaxInlineUserBytes {
		if err := a.admitStorageWrite(r.Context()); err != nil {
			writeStorageError(w, err)
			return
		}
	}
	images := make([]store.Image, 0, len(input.Images))
	for _, image := range input.Images {
		if image.MessageText {
			http.Error(w, "send message text as content, not as an attachment", 400)
			return
		}
		images = append(images, store.Image{Hash: image.Hash, MediaType: image.MediaType, Bytes: image.Bytes, Name: image.Name, ReferenceOnly: image.ReferenceOnly})
	}
	if slices.ContainsFunc(images, func(i store.Image) bool { return !i.ReferenceOnly }) {
		if err := a.admitHeavy(); err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
	}
	if err := store.ValidateImages(images); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	for _, image := range images {
		ref, err := a.store.SessionResource(r.Context(), sessionID, image.Hash)
		allowed := err == nil && ref.MediaType == image.MediaType && ref.Bytes == image.Bytes
		if !allowed && input.Draft != nil {
			allowed, _ = a.store.CanSendDraftImage(r.Context(), sessionID, input.Draft.Key, image.Ref())
		}
		if !allowed {
			http.Error(w, "image resource is unavailable or metadata does not match this Session", 400)
			return
		}
	}

	if input.Mode != "" && input.Mode != "now" {
		http.Error(w, "deferred sending is not supported", http.StatusBadRequest)
		return
	}
	item, err := a.store.Get(r.Context(), sessionID)
	if err != nil {
		http.Error(w, "could not read input queue state", 500)
		return
	}
	if !item.Open {
		http.Error(w, store.ErrClosed.Error(), http.StatusConflict)
		return
	}
	if input.QuestionReply != nil {
		if input.ReplacesMessageID != "" {
			http.Error(w, "a question reply cannot replace a message", 400)
			return
		}
		if input.Content != "" || len(input.Images) != 0 {
			http.Error(w, "submit a question reply without additional content or images", http.StatusBadRequest)
			return
		}
		if item.Pending == nil || item.Pending.Kind != "question" || input.QuestionReply.RunID == "" || item.Pending.RunID != input.QuestionReply.RunID ||
			!question.MatchesCall(item.Pending.Questions, item.Pending.CallID, input.QuestionReply.CallID) {
			http.Error(w, store.ErrNoPendingQuestion.Error(), http.StatusConflict)
			return
		}
		if _, err = question.FormatAnswers(item.Pending.Questions, input.QuestionReply.Answers); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
	}
	catalog := a.modelsSnapshot()
	var forked *store.Session
	var replacement string
	if input.ReplacesMessageID != "" {
		// Reject malformed model/image choices before discarding usable history.
		{
			key := sessionModelKey(item, input.ModelKey)
			model, resolved, resolveErr := catalog.ResolveEnabled(key)
			if resolveErr != nil {
				http.Error(w, resolveErr.Error(), 400)
				return
			}
			model.Key = resolved
			if input.ProcessingTier != nil && *input.ProcessingTier != "" || item.ManualModelKey == resolved && item.ProcessingTier != "" {
				model = a.processingTierMetadata(r.Context(), model)
			}
			if _, err := applyManualSelection(&model, item, selectionInput{ReasoningEffort: input.ReasoningEffort, ProcessingTier: input.ProcessingTier}, store.Preferences{}); err != nil {
				http.Error(w, err.Error(), 400)
				return
			}
			imageAllowed := !slices.ContainsFunc(images, func(i store.Image) bool { return !i.ReferenceOnly })
			for _, entry := range catalog.Models {
				if entry.Key == resolved && slices.Contains(entry.EffectiveInputModalities(), "image") && supportsImageInput(model.Provider) {
					imageAllowed = true
					break
				}
			}
			if !imageAllowed {
				http.Error(w, "selected model does not support image input", 400)
				return
			}
		}
		messageID, parseErr := uuid.Parse(input.ReplacesMessageID)
		if parseErr != nil {
			http.Error(w, "invalid replaced message", 400)
			return
		}
		if _, err := a.store.RunningRunID(r.Context(), sessionID); err == nil {
			revertHTTPError(w, store.ErrBranchRunning)
			return
		}
		if input.HistoryChange.WantsBranch() {
			result, err := a.revertConversation(r.Context(), sessionID, messageID.String(), input.HistoryChange, input.Images...)
			if err != nil {
				revertHTTPError(w, err)
				return
			}
			forked = result.Session
			item = *forked
			sessionID = item.ID
			w.Header().Set("X-Vista-Forked-Session", sessionID)
		} else {
			replacement = messageID.String()
		}
	}
	_, runningErr := a.store.RunningRunID(r.Context(), sessionID)
	if runningErr != nil && !errors.Is(runningErr, store.ErrNotFound) {
		http.Error(w, "could not check active execution", 500)
		return
	}
	if input.QuestionReply != nil && runningErr == nil {
		http.Error(w, store.ErrNoPendingQuestion.Error(), http.StatusConflict)
		return
	}
	var replacementLanguage string
	if replacement == "" {
		if !a.saveReplyLanguage(w, r, sessionID) {
			return
		}
	} else {
		replacementLanguage = r.Header.Get("X-Vista-Language")
		if replacementLanguage != "" && replylanguage.Name(replacementLanguage) == "" {
			http.Error(w, "unsupported reply language", http.StatusBadRequest)
			return
		}
	}
	messageID := uuid.NewString()
	if input.QuestionReply == nil && runningErr == nil {
		// Queue acceptance does not mutate an
		// active execution. Model preferences apply when a new run starts.
		key, effort := sessionModelKey(item, input.ModelKey), ""
		if input.ReasoningEffort != nil {
			effort = *input.ReasoningEffort
		} else if key == item.ManualModelKey {
			effort = item.ManualReasoningEffort
		}
		if slices.ContainsFunc(images, func(i store.Image) bool { return !i.ReferenceOnly }) {
			allowed := false
			for _, entry := range catalog.Models {
				if entry.Key == item.ModelKey && slices.Contains(entry.EffectiveInputModalities(), "image") && supportsImageInput(entry.Provider) {
					allowed = true
					break
				}
			}
			if !allowed {
				http.Error(w, "selected model does not support image input", 400)
				return
			}
		}
		queued, event, queueErr := a.store.QueueDraftInput(r.Context(), sessionID, messageID, input.Content, images, debug, input.Draft, key, effort)
		if queueErr == nil {
			if input.Draft != nil {
				a.updates.notify("drafts")
			}
			a.notifySession(sessionID, "sessions")
			_ = a.sendWorker(sessionID, workerproto.Command{Action: "wake", RunID: queued.RunID})
			w.WriteHeader(202)
			jsonOut(w, map[string]any{"input": queued, "event": event})
			return
		}
		if !errors.Is(queueErr, store.ErrNotRunning) {
			inputHTTPError(w, queueErr)
			return
		}
		// The last decision boundary passed during acceptance. Start a new run.
	}
	a.mu.Lock()
	workerReady := workerCanReceive(a.workers[sessionID])
	a.mu.Unlock()
	if !workerReady {
		http.Error(w, "Worker is unavailable", 503)
		return
	}
	model, modelKey, err := a.resolveSelection(r.Context(), sessionID, selectionInput{
		ModelKey: input.ModelKey, ReasoningEffort: input.ReasoningEffort,
		ProcessingTier: input.ProcessingTier,
	})
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	model.Key = modelKey
	if slices.ContainsFunc(images, func(i store.Image) bool { return !i.ReferenceOnly }) {
		allowed := false
		for _, entry := range catalog.Models {
			if entry.Key == modelKey && slices.Contains(entry.EffectiveInputModalities(), "image") {
				allowed = true
				break
			}
		}
		if !allowed || !supportsImageInput(model.Provider) {
			http.Error(w, "selected model does not support image input", 400)
			return
		}
	}
	runID := uuid.NewString()
	a.admissionLock().Lock()
	available, err := platform.AvailableMemory()
	if err != nil {
		a.admissionLock().Unlock()
		http.Error(w, "memory admission unavailable", 503)
		return
	}
	counts, err := a.store.SessionCounts(r.Context())
	if err != nil {
		a.admissionLock().Unlock()
		http.Error(w, "could not check execution capacity", 500)
		return
	}
	if err := a.admitWorkspaceRun(r.Context(), available, counts.Running); err != nil {
		a.admissionLock().Unlock()
		http.Error(w, err.Error(), 503)
		return
	}
	var message store.Message
	var event store.Event
	if input.QuestionReply != nil {
		message, event, err = a.store.BeginQuestionRun(r.Context(), sessionID, runID, messageID, *input.QuestionReply, modelKey)
	} else if replacement != "" {
		message, event, err = a.store.BeginReplacementRun(r.Context(), sessionID, runID, messageID, replacement, input.Content, images, input.HistoryChange, modelKey, replacementLanguage)
	} else {
		message, event, err = a.store.BeginDraftRun(r.Context(), sessionID, runID, messageID, input.Content, images, input.Draft, modelKey)
	}
	a.admissionLock().Unlock()
	if capacityError(err) {
		a.storagePressure(r.Context(), err)
		writeStorageError(w, err)
		return
	}
	if err != nil && replacement != "" {
		revertHTTPError(w, err)
		return
	}
	if errors.Is(err, store.ErrBranchRunning) {
		revertHTTPError(w, err)
		return
	}
	if err == nil && input.Draft != nil {
		a.updates.notify("drafts")
	}
	if errors.Is(err, store.ErrNoPendingQuestion) {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	if errors.Is(err, store.ErrInvalidQuestionReply) {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if errors.Is(err, store.ErrBusy) {
		http.Error(w, "session already has a running execution", 409)
		return
	}
	if errors.Is(err, store.ErrClosed) {
		http.Error(w, "session is closed", 409)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	a.notifySession(sessionID)
	a.background.Go(func() {
		a.generateSessionTitle(sessionID, message.ID, model, modeltrace.Scope{Enabled: debug, SessionID: sessionID, RunID: runID, Purpose: "title"})
	})
	// The message is durable. Discarding its HTTP response must not cancel dispatch.
	if err := a.dispatchRun(a.ctx, sessionID, runID, message, model, debug); err != nil {
		http.Error(w, err.Error(), 503)
		return
	}
	w.WriteHeader(202)
	jsonOut(w, map[string]any{"runId": runID, "message": message, "event": event, "session": forked})
}

func (a *App) dispatchRun(ctx context.Context, sessionID, runID string, message store.Message, model modelcfg.Model, debug ...bool) (dispatchErr error) {
	failureReason := ""
	defer func() {
		if dispatchErr == nil {
			return
		}
		completed, err := a.store.FinishRun(context.Background(), sessionID, runID, "", "interrupted", failureReason)
		if err != nil {
			log.Printf("session %s dispatch interruption: %v", sessionID, err)
		}
		if completed != nil {
			a.notifySession(sessionID)
			a.scheduleSessionChanged(sessionID)
		}
	}()
	model.SessionID = sessionID
	language, err := a.store.ReplyLanguage(ctx, sessionID)
	if err != nil {
		failureReason = "Could not load reply language"
		return err
	}
	currentImages, err := a.store.MessageResources(ctx, sessionID, message.ID)
	if err != nil {
		failureReason = "Could not load image input"
		return errors.New("could not load image input")
	}
	command := workerproto.Command{SessionID: sessionID, MessageSequence: message.Sequence, RunID: runID, Prompt: message.Content, ReplyLanguage: language, QuestionCallID: message.QuestionCallID, Images: currentImages, Model: model, MCPServers: a.currentMCPServers(), SearchProviders: a.currentSearchProviders(), SearchPreviewBytes: a.currentSearchPreviewBytes(), Webfetch: a.currentWebfetchSettings()}
	policy, err := network.FromContext(network.WithConfigDir(ctx, a.configDir))
	if err != nil {
		failureReason = "Could not load network configuration"
		return err
	}
	command.Network = policy
	command.Generation = a.generationTargets(ctx)
	pinMCPNetwork(policy, command.MCPServers, command.SearchProviders)
	if message.Role == "runtime" {
		command.Action = "resume"
	}
	if _, ok := a.scheduledSessions.Load(sessionID); ok {
		deadline, err := a.store.ScheduledDeadline(ctx, runID)
		if err != nil {
			failureReason = "Could not read scheduled execution deadline"
			return err
		}
		command.DeadlineUnixMilli = deadline
		a.scheduleSessionChanged(sessionID)
	}
	command.Debug = len(debug) > 0 && debug[0]
	if err := a.dispatchWorker(ctx, sessionID, command); err != nil {
		failureReason = "Message saved, but execution could not start in the conversation Worker"
		log.Printf("session %s dispatch failed: %v", sessionID, err)
		return errors.New(failureReason)
	}
	return nil
}

func (a *App) sendWorker(id string, command workerproto.Command) error {
	a.mu.Lock()
	w := a.workers[id]
	if !workerCanReceive(w) {
		w = nil
	}
	a.mu.Unlock()
	if w == nil {
		return errors.New("worker unavailable")
	}
	return w.send(command)
}

// A run is visible in the database before context preparation finishes. A
// cancellation accepted during that interval must prevent its later dispatch.
func (a *App) dispatchWorker(ctx context.Context, id string, command workerproto.Command) error {
	if a.mcpHost != nil && command.Action != "compact" {
		command.MCPHost = a.mcpHost.Descriptor()
	}
	a.mu.Lock()
	w := a.workers[id]
	ready := workerCanReceive(w)
	a.mu.Unlock()
	if !ready {
		return errors.New("worker unavailable")
	}
	w.runMu.Lock()
	defer w.runMu.Unlock()
	runID, err := a.store.RunningRunID(ctx, id)
	if errors.Is(err, store.ErrNotFound) || err == nil && runID != command.RunID {
		return nil // Already canceled; keep the saved user message.
	}
	if err != nil {
		return err
	}
	if _, ok := a.scheduledSessions.Load(id); ok {
		deadline, err := a.store.ScheduledDeadline(ctx, command.RunID)
		if err != nil {
			return err
		}
		if deadline < 0 || deadline == 0 && command.DeadlineUnixMilli > 0 {
			return nil
		} // Stopped during preparation.
		if deadline > 0 {
			command.DeadlineUnixMilli = deadline
		}
	}
	if err := w.send(command); err != nil {
		return err
	}
	w.dispatchedRunID = command.RunID
	return nil
}

func (a *App) cancelRun(ctx context.Context, id, runID string) error {
	a.mu.Lock()
	w := a.workers[id]
	ready := workerCanReceive(w)
	a.mu.Unlock()
	if !ready {
		return errors.New("worker unavailable")
	}
	w.runMu.Lock()
	defer w.runMu.Unlock()
	if w.dispatchedRunID == runID {
		return w.send(workerproto.Command{Action: "cancel", RunID: runID})
	}
	event, err := a.store.FinishRun(ctx, id, runID, "", "interrupted", "Cancelled by user before execution started")
	if event != nil {
		a.notifySession(id)
	}
	return err
}

func (w *worker) send(command workerproto.Command) error {
	encoded, err := json.Marshal(command)
	if err != nil {
		return err
	}
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	_, err = w.input.Write(append(encoded, '\n'))
	return err
}
func (a *App) readWorkerOutput(id string, w *worker, scanner *bufio.Scanner) {
	consumer := a.workerResultConsumer(id, w)
	for scanner.Scan() {
		if err := consumer.consumeFrame(scanner.Bytes()); err != nil {
			log.Printf("worker %s result rejected: %v", id, err)
			break
		}
	}
	if err := scanner.Err(); err != nil {
		log.Printf("worker %s output error: %v", id, err)
	}
	a.mu.Lock()
	w.exiting = true
	a.mu.Unlock()
	a.withdrawSessionAction(id, w, "")
	var err error
	if w.inlineStop != nil {
		w.inlineStop()
		err = <-w.inlineExit
	} else {
		if w.cmd.Process != nil {
			_ = w.cmd.Process.Kill()
			if err := platform.KillSessionDescendants(w.cmd.Process.Pid); err != nil {
				log.Printf("worker %s descendant cleanup: %v", id, err)
			} else if err := a.store.ClearWorkerOwner(context.Background(), w.owner); err != nil {
				log.Printf("worker %s ownership record cleanup: %v", id, err)
			}
		}
		if w.cmd.Process != nil {
			if cleanupErr := os.RemoveAll(platform.ShellScriptDirectory(a.dir, w.cmd.Process.Pid)); cleanupErr != nil {
				log.Printf("worker %s script cleanup: %v", id, cleanupErr)
			}
		}
		err = w.cmd.Wait()
	}
	a.mu.Lock()
	stopping := w.stopping
	overBudget := w.overBudget
	restartAllowed := false
	if !stopping {
		restartAllowed = a.recordWorkerFailureLocked(id, time.Now())
	}
	a.mu.Unlock()
	if !stopping {
		reason := "Worker exited unexpectedly"
		if overBudget {
			reason = "Worker exceeded its memory soft limit"
		}
		events, e := a.store.InterruptRunning(a.ctx, id, reason)
		if e != nil {
			log.Printf("worker %s interrupt record failed: %v", id, e)
		}
		for range events {
			a.notifySession(id)
		}
		jobEvents, jobErr := a.store.InterruptJobs(a.ctx, id, reason)
		if jobErr != nil {
			log.Printf("worker %s job interrupt record failed: %v", id, jobErr)
		}
		for range jobEvents {
			a.notifySession(id)
		}
		artifactEvents, artifactErr := a.store.InterruptArtifacts(a.ctx, id, reason)
		if artifactErr != nil {
			log.Printf("worker %s artifact interrupt record failed: %v", id, artifactErr)
		}
		for range artifactEvents {
			a.notifySession(id)
		}
		a.scheduleSessionChanged(id)
		log.Printf("worker %s exited: %v", id, err)
	}
	// Keep the old instance registered until all of its terminal effects are
	// persisted. A replacement must not have its runs interrupted by this reader.
	a.mu.Lock()
	if a.workers[id] == w {
		delete(a.workers, id)
	}
	close(w.done)
	a.mu.Unlock()
	if !stopping {
		a.updates.notify("sessions", "status")
		if restartAllowed {
			a.background.Go(func() { a.recoverWorker(id) })
		} else {
			log.Printf("worker %s automatic restart suppressed after repeated exits; retry manually", id)
		}
	}
}

func (a *App) launchQueuedInput(sessionID string) {
	unlock := a.lockSessionMutation(sessionID)
	defer unlock()
	a.admissionLock().Lock()
	a.mu.Lock()
	workerReady := workerCanReceive(a.workers[sessionID])
	a.mu.Unlock()
	if !workerReady {
		a.admissionLock().Unlock()
		return
	}
	if _, err := a.store.RunningRunID(a.ctx, sessionID); err == nil {
		a.admissionLock().Unlock()
		return
	} else if !errors.Is(err, store.ErrNotFound) {
		a.admissionLock().Unlock()
		return
	}
	input, err := a.store.NextQueuedInput(a.ctx, sessionID)
	if err != nil || input == nil {
		a.admissionLock().Unlock()
		if err != nil {
			log.Printf("session %s queued input lookup: %v", sessionID, err)
		}
		return
	}
	available, err := platform.AvailableMemory()
	if err == nil {
		var counts store.Counts
		counts, err = a.store.SessionCounts(a.ctx)
		if err == nil {
			err = a.admitWorkspaceRun(a.ctx, available, counts.Running)
		}
	}
	if err != nil {
		if markErr := a.store.MarkQueuedInputs(a.ctx, sessionID, "", "capacity_rejected"); markErr != nil {
			log.Printf("session %s queued input rejection failed: %v", sessionID, markErr)
		}
		a.admissionLock().Unlock()
		a.notifySession(sessionID)
		return
	}
	// Preserve existing queue selection semantics. The response-options
	// override cannot change while queued or paused inputs still exist.
	model, _, err := a.resolveSelection(a.ctx, sessionID, selectionInput{})
	if err != nil {
		_ = a.store.MarkQueuedInputs(a.ctx, sessionID, "", "interrupted")
		a.admissionLock().Unlock()
		a.notifySession(sessionID)
		log.Printf("session %s queued model unavailable: %v", sessionID, err)
		return
	}
	runID := uuid.NewString()
	message, err := a.store.BeginQueuedRun(a.ctx, sessionID, input.ID, runID, uuid.NewString(), model.Key)
	a.admissionLock().Unlock()
	if errors.Is(err, store.ErrBusy) || errors.Is(err, store.ErrClosed) {
		return
	}
	if err != nil {
		log.Printf("session %s queued input start: %v", sessionID, err)
		return
	}
	a.notifySession(sessionID)
	a.background.Go(func() {
		a.generateSessionTitle(sessionID, message.ID, model, modeltrace.Scope{Enabled: input.Debug, SessionID: sessionID, RunID: runID, Purpose: "title"})
	})
	if err := a.dispatchRun(a.ctx, sessionID, runID, *message, model, input.Debug); err != nil {
		log.Printf("session %s queued input dispatch: %v", sessionID, err)
		return
	}
}
