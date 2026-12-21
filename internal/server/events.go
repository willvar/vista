package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"vista/internal/modelcatalog"
	"vista/internal/provider"
	"vista/internal/store"
	"vista/internal/workerproto"
)

// Only public catalog labels belong on historical records. Connection names
// are resolved by the client from an unambiguous live match, never by ID alone.
type catalogLabels struct {
	ModelName    string `json:"modelName,omitempty"`
	ProviderName string `json:"providerName,omitempty"`
}

// Limit lookups (including cross-provider metadata searches for custom IDs)
// to one per distinct model on this page, without retaining a stale catalog.
type pageLabels map[[2]string]catalogLabels

func (labels pageLabels) lookup(source, id string) catalogLabels {
	if id == "" {
		return catalogLabels{}
	}
	key := [2]string{source, id}
	if names, ok := labels[key]; ok {
		return names
	}
	names := catalogLabels{ModelName: provider.ModelDisplayNameFor(source, id)}
	if source != "" && source != "custom" {
		// Prefer the same built-in label used by Settings (e.g. Google Vertex AI).
		name := (modelcatalog.Configured{ProviderID: source}).ConnectionDisplayName()
		if name == source {
			name = provider.CatalogProviderName(source)
		}
		names.ProviderName = name
	}
	labels[key] = names
	return names
}

// Enrich the small request identity used by live replies, summaries and child
// traces, not every token or usage sample. Do not rewrite the durable event.
func (labels pageLabels) request(event store.Event) store.Event {
	if event.Kind != "model_request" {
		return event
	}
	var data map[string]json.RawMessage
	var source, id string
	if json.Unmarshal(event.Data, &data) != nil || json.Unmarshal(data["id"], &id) != nil || json.Unmarshal(data["provider"], &source) != nil {
		return event
	}
	names := labels.lookup(source, id)
	if names == (catalogLabels{}) {
		return event
	}
	if names.ModelName != "" {
		data["modelName"], _ = json.Marshal(names.ModelName)
	}
	if names.ProviderName != "" {
		data["providerName"], _ = json.Marshal(names.ProviderName)
	}
	event.Data, _ = json.Marshal(data)
	return event
}

func labelModelRequests(events []store.Event) {
	labels := pageLabels{}
	for i, event := range events {
		events[i] = labels.request(event)
	}
}

type messageWithResults struct {
	store.Message
	catalogLabels
	ModelResults []modelResultEvent `json:"modelResults,omitempty"`
}

type modelResultEvent struct {
	catalogLabels
	TaskID                  string                     `json:"taskId,omitempty"`
	ParentTaskID            string                     `json:"parentTaskId,omitempty"`
	Summary                 *workerproto.SummaryResult `json:"summary,omitempty"`
	Purpose                 string                     `json:"purpose,omitempty"`
	ReasoningEffort         string                     `json:"reasoningEffort,omitempty"`
	Sequence                int64                      `json:"sequence"`
	CreatedAt               string                     `json:"createdAt"`
	RunID                   string                     `json:"runId"`
	Turn                    int32                      `json:"turn"`
	Depth                   int                        `json:"depth"`
	Provider                string                     `json:"provider"`
	ID                      string                     `json:"id"`
	FinishReason            string                     `json:"finishReason"`
	Usage                   *workerproto.ModelUsage    `json:"usage,omitempty"`
	DurationMS              float64                    `json:"durationMs,omitempty"`
	FirstTokenMS            *float64                   `json:"firstTokenMs,omitempty"`
	RequestedProcessingTier string                     `json:"requestedProcessingTier,omitempty"`
	ActualProcessingTier    string                     `json:"actualProcessingTier,omitempty"`
}

func (a *App) messagesWithResults(r *http.Request, id string, items []store.Message) ([]messageWithResults, error) {
	events, boundaries, efforts, err := a.store.MessagePageResults(r.Context(), id, items)
	if err != nil {
		return nil, err
	}
	return messagesWithResultData(items, events, boundaries, efforts), nil
}

func messagesWithResultData(items []store.Message, events []store.Event, boundaries map[string]int64, efforts map[string]string) []messageWithResults {
	labels := pageLabels{}
	out := make([]messageWithResults, len(items))
	runs := map[string][]int{}
	for index, item := range items {
		out[index] = messageWithResults{Message: item}
		if !item.ContextSummary {
			out[index].catalogLabels = labels.lookup(item.Provider, item.ModelID)
			out[index].ResultsAfter = boundaries[item.ID]
		}
		if item.Role == "assistant" && item.RunID != "" {
			runs[item.RunID] = append(runs[item.RunID], index)
		}
	}
	for _, event := range events {
		var data workerproto.Result
		if json.Unmarshal(event.Data, &data) != nil || data.ModelResult == nil {
			continue
		}
		result := modelResultEvent{TaskID: data.TaskID, ParentTaskID: data.ParentTaskID, Purpose: data.ModelResult.Purpose, Sequence: event.Sequence, CreatedAt: event.CreatedAt, RunID: data.RunID, Turn: data.Turn, Depth: data.Depth, Provider: data.ModelResult.Provider, ID: data.ModelResult.ID, FinishReason: data.ModelResult.FinishReason, Usage: data.ModelResult.Usage, DurationMS: data.ModelResult.DurationMS, FirstTokenMS: data.ModelResult.FirstTokenMS, RequestedProcessingTier: data.ModelResult.RequestedProcessingTier, ActualProcessingTier: data.ModelResult.ActualProcessingTier, ReasoningEffort: data.ModelResult.ReasoningEffort, Summary: data.ModelResult.Summary}
		rootSummary := result.Purpose == "summary" && result.Depth == 0 && (result.TaskID == "" || result.TaskID == "main")
		if rootSummary {
			result.catalogLabels = labels.lookup(result.Provider, result.ID)
		} else if result.ReasoningEffort == "" {
			effort := efforts[data.RunID]
			if effort != "default" && !strings.HasPrefix(effort, "config:") {
				result.ReasoningEffort = effort
			}
		}
		for _, index := range runs[data.RunID] {
			if out[index].ContextSummary != rootSummary {
				continue
			}
			if result.Sequence > out[index].ResultsAfter && result.Sequence <= out[index].Sequence {
				out[index].ModelResults = append(out[index].ModelResults, result)
				if out[index].ContextSummary {
					out[index].Provider, out[index].ModelID = result.Provider, result.ID
					out[index].catalogLabels = result.catalogLabels
				}
			}
		}
	}
	return out
}

type eventHub struct {
	mu          sync.Mutex
	clients     map[string]map[*eventSubscriber]struct{}
	runWaiters  map[string]chan struct{}
	subscribers int
}

type eventSubscriber struct {
	rootID string
	wake   chan struct{}
	title  chan struct{}
}

const maxSessionEventStreams = 8
const maxEventStreams = 128
const streamEventPageSize = 16

func (h *eventHub) subscribe(id, rootID string) (*eventSubscriber, func(), bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.subscribers >= maxEventStreams || len(h.clients[id]) >= maxSessionEventStreams {
		return nil, nil, false
	}
	if h.clients == nil {
		h.clients = map[string]map[*eventSubscriber]struct{}{}
	}
	if rootID == "" {
		rootID = id
	}
	client := &eventSubscriber{rootID: rootID, wake: make(chan struct{}, 1), title: make(chan struct{}, 1)}
	if h.clients[id] == nil {
		h.clients[id] = map[*eventSubscriber]struct{}{}
	}
	h.clients[id][client] = struct{}{}
	h.subscribers++
	return client, func() {
		h.mu.Lock()
		if _, subscribed := h.clients[id][client]; subscribed {
			delete(h.clients[id], client)
			h.subscribers--
			if len(h.clients[id]) == 0 {
				delete(h.clients, id)
			}
		}
		h.mu.Unlock()
	}, true
}

// The session mutation lock allows one withdrawal waiter per session. It is
// separate from the public event-stream quota and does not consume history.
func (h *eventHub) watchRun(id string) (<-chan struct{}, func()) {
	wake := make(chan struct{}, 1)
	h.mu.Lock()
	if h.runWaiters == nil {
		h.runWaiters = make(map[string]chan struct{})
	}
	h.runWaiters[id] = wake
	h.mu.Unlock()
	return wake, func() {
		h.mu.Lock()
		delete(h.runWaiters, id)
		h.mu.Unlock()
	}
}

func (h *eventHub) notify(id string) {
	h.mu.Lock()
	select {
	case h.runWaiters[id] <- struct{}{}:
	default:
	}
	for client := range h.clients[id] {
		select {
		case client.wake <- struct{}{}:
		default:
		}
	}
	h.mu.Unlock()
}

// A title change refreshes the existing checkpoints of active group members,
// not their durable histories. The bounded notification coalesces rapid edits.
func (h *eventHub) titleChanged(rootID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, subscribers := range h.clients {
		for client := range subscribers {
			if client.rootID == rootID {
				select {
				case client.title <- struct{}{}:
				default:
				}
			}
		}
	}
}

// A settings reset changes checkpoint metadata, not the durable event log.
func (h *eventHub) selectionReset(ids []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, id := range ids {
		for client := range h.clients[id] {
			select {
			case client.title <- struct{}{}: // Request a fresh checkpoint.
			default:
			}
		}
	}
}

func (h *eventHub) subscriberCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.subscribers
}
func parseAfter(r *http.Request) (int64, error) {
	value := r.URL.Query().Get("after")
	if value == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(value, 10, 64)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("invalid after sequence")
	}
	return n, nil
}
func (a *App) messages(w http.ResponseWriter, r *http.Request, id string) {
	if _, forward := r.URL.Query()["after"]; forward {
		if r.URL.Query().Has("before") {
			http.Error(w, "before and after cannot be combined", 400)
			return
		}
		after, err := parseAfter(r)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		items, err := a.store.DisplayMessagesAfter(r.Context(), id, after, 100)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		withResults, err := a.messagesWithResults(r, id, items)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		jsonOut(w, withResults)
		return
	}
	var before int64
	if raw := r.URL.Query().Get("before"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n <= 0 {
			http.Error(w, "invalid before sequence", 400)
			return
		}
		before = n
	}
	items, err := a.store.DisplayMessagesBefore(r.Context(), id, before, 100)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	withResults, err := a.messagesWithResults(r, id, items)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	jsonOut(w, withResults)
}

func (a *App) messageWindow(w http.ResponseWriter, r *http.Request, id string) {
	query := r.URL.Query()
	var direction string
	var cursor int64
	for _, key := range []string{"around", "before", "after", "latest"} {
		values, present := query[key]
		if !present {
			continue
		}
		if len(values) != 1 || direction != "" {
			http.Error(w, "expected one message window selector", http.StatusBadRequest)
			return
		}
		direction = key
		if key == "latest" && values[0] == "1" {
			continue
		}
		n, err := strconv.ParseInt(values[0], 10, 64)
		if key == "latest" || err != nil || n < 0 || (n == 0 && key != "after") {
			http.Error(w, "invalid message window selector", http.StatusBadRequest)
			return
		}
		cursor = n
	}
	if direction == "" {
		http.Error(w, "expected one message window selector", http.StatusBadRequest)
		return
	}
	limit := 20
	if values := r.URL.Query()["limit"]; len(values) != 0 {
		n, err := strconv.Atoi(values[0])
		if len(values) != 1 || err != nil || n < 1 || n > store.MaxConversationSnapshotLimit {
			http.Error(w, "invalid message window limit", http.StatusBadRequest)
			return
		}
		limit = n
	}
	window, err := a.store.DisplayMessageWindow(r.Context(), id, direction, cursor, limit)
	if errors.Is(err, store.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	messages := messagesWithResultData(window.Messages, window.Results, window.Boundaries, window.Efforts)
	w.Header().Set("Cache-Control", "no-store")
	jsonOut(w, struct {
		Messages         []messageWithResults `json:"messages"`
		HasOlder         bool                 `json:"hasOlder"`
		HasNewer         bool                 `json:"hasNewer"`
		RevertedSequence int64                `json:"revertedSequence"`
	}{messages, window.HasOlder, window.HasNewer, window.RevertedSequence})
}

// Summary bodies stay in durable events for canonical output reads. Automatic
// delivery keeps each event's sequence and output coordinates without its body.
func summaryOutputEvent(event store.Event) store.Event {
	event = store.PublicEvent(event)
	if event.Kind != "model_delta" {
		return event
	}
	var header struct {
		Purpose string `json:"purpose"`
	}
	if json.Unmarshal(event.Data, &header) != nil || header.Purpose != "summary" {
		return event
	}
	var data map[string]json.RawMessage
	if json.Unmarshal(event.Data, &data) != nil {
		return event
	}
	var content string
	if json.Unmarshal(data["content"], &content) != nil {
		return event
	}
	delete(data, "content")
	data["contentBytes"], _ = json.Marshal(len(content))
	event.Data, _ = json.Marshal(data)
	return event
}

func compactEventPage(r *http.Request, events []store.Event) {
	labelModelRequests(events)
	compact := r.URL.Query().Get("compact") == "1"
	for index := range events {
		events[index] = summaryOutputEvent(events[index])
		if compact {
			events[index] = store.CompactToolEvent(events[index])
		}
	}
}

func (a *App) eventPage(w http.ResponseWriter, r *http.Request, id string) {
	if _, exists := r.URL.Query()["after"]; !exists {
		var before int64
		if raw := r.URL.Query().Get("before"); raw != "" {
			n, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || n <= 0 {
				http.Error(w, "invalid before sequence", 400)
				return
			}
			before = n
		}
		items, err := a.store.EventsBefore(r.Context(), id, before, 100)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		compactEventPage(r, items)
		jsonOut(w, items)
		return
	}
	after, err := parseAfter(r)
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	var through int64
	if raw := r.URL.Query().Get("through"); raw != "" {
		through, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || through < after || through <= 0 {
			http.Error(w, "invalid through sequence", 400)
			return
		}
	}
	items, err := a.store.EventsThrough(r.Context(), id, after, through, 100)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	compactEventPage(r, items)
	jsonOut(w, items)
}
func (a *App) eventStream(w http.ResponseWriter, r *http.Request, id, rootID string) {
	after, err := parseAfter(r)
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "stream unsupported", 500)
		return
	}
	client, unsubscribe, ok := a.hub.subscribe(id, rootID)
	if !ok {
		http.Error(w, "too many event streams", http.StatusServiceUnavailable)
		return
	}
	defer unsubscribe()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	controller := http.NewResponseController(w)
	_ = controller.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := fmt.Fprint(w, ": connected\n\n"); err != nil {
		return
	}
	flusher.Flush()
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	syncDue := true
	lastActionID := "initial"
	writeEvent := func(event store.Event) bool {
		event = summaryOutputEvent(event)
		// Explicit coverage detects a lost frame without assuming contiguous
		// database sequences (conversation rollback can legitimately leave gaps).
		b, err := json.Marshal(struct {
			store.Event
			AfterSequence int64 `json:"afterSequence"`
		}{event, after})
		if err != nil {
			return false
		}
		_ = controller.SetWriteDeadline(time.Now().Add(5 * time.Second))
		if _, err = fmt.Fprintf(w, "id: %d\nevent: record\ndata: %s\n\n", event.Sequence, b); err != nil {
			return false
		}
		after = event.Sequence
		return true
	}
	for {
		select {
		case <-client.title:
			syncDue = true
		default:
		}
		if syncDue {
			point, err := a.store.Checkpoint(r.Context(), id)
			if err != nil {
				return
			}
			// Drain a fixed committed range before its control frame. New writes
			// are delivered on the next pass and cannot make catch-up endless.
			for after < point.ThroughSequence {
				events, err := a.store.EventsThrough(r.Context(), id, after, point.ThroughSequence, streamEventPageSize)
				if err != nil || len(events) == 0 {
					return
				}
				labelModelRequests(events)
				for _, event := range events {
					if !writeEvent(event) {
						return
					}
				}
				flusher.Flush()
			}
			b, err := json.Marshal(point)
			if err != nil {
				return
			}
			_ = controller.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if _, err = fmt.Fprintf(w, "event: sync\ndata: %s\n\n", b); err != nil {
				return
			}
			flusher.Flush()
			syncDue = false
		}
		events, err := a.store.EventsAfter(r.Context(), id, after, streamEventPageSize)
		if err != nil {
			return
		}
		labelModelRequests(events)
		for _, event := range events {
			if !writeEvent(event) {
				return
			}
			if event.Kind == "run_finished" || event.Kind == "conversation_reverted" {
				syncDue = true
			}
		}
		if action := a.sessionAction(id); action != nil && action.RequestID != lastActionID || action == nil && lastActionID != "" {
			lastActionID = ""
			if action != nil {
				lastActionID = action.RequestID
			}
			b, err := json.Marshal(action)
			if err != nil {
				return
			}
			_ = controller.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if _, err = fmt.Fprintf(w, "event: session-action\ndata: %s\n\n", b); err != nil {
				return
			}
			flusher.Flush()
		} else if len(events) > 0 {
			flusher.Flush()
		}
		select {
		case <-heartbeat.C:
			syncDue = true
		default:
		}
		if len(events) == streamEventPageSize || syncDue {
			continue
		}
		select {
		case <-r.Context().Done():
			return
		case <-a.ctx.Done():
			return
		case <-client.wake:
		case <-client.title:
			syncDue = true
		case <-heartbeat.C:
			syncDue = true
		}
	}
}
