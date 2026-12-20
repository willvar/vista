package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/maypok86/otter/v2"
	"vista/internal/provider"
	"vista/internal/store"
)

const idleSnapshotBudget = 8 << 20

type snapshotCacheKey struct {
	ID              string
	Revision        store.SnapshotRevision
	Limit           int
	Opening         bool
	CatalogRevision string
}

type idleSnapshotCache struct {
	once    sync.Once
	entries *otter.Cache[snapshotCacheKey, []byte]
}

func (c *idleSnapshotCache) get() *otter.Cache[snapshotCacheKey, []byte] {
	c.once.Do(func() {
		c.entries = otter.Must(&otter.Options[snapshotCacheKey, []byte]{MaximumWeight: idleSnapshotBudget,
			Weigher:          func(k snapshotCacheKey, b []byte) uint32 { return uint32(cap(b) + len(k.ID) + 128) },
			ExpiryCalculator: otter.ExpiryCreating[snapshotCacheKey, []byte](2 * time.Minute)})
	})
	return c.entries
}

func (a *App) conversationSnapshot(w http.ResponseWriter, r *http.Request, id string) {
	limit := store.MaxConversationSnapshotLimit
	if values := r.URL.Query()["limit"]; len(values) != 0 {
		n, err := strconv.Atoi(values[0])
		if len(values) != 1 || err != nil || n < 1 || n > limit {
			http.Error(w, "invalid snapshot limit", http.StatusBadRequest)
			return
		}
		limit = n
	}
	var opening bool
	if values := r.URL.Query()["opening"]; len(values) != 0 {
		if len(values) != 1 || values[0] != "1" {
			http.Error(w, "invalid snapshot opening flag", http.StatusBadRequest)
			return
		}
		opening = true
	}
	ctx := r.Context()
	w.Header().Set("Cache-Control", "no-store")
	rev, versioned := a.store.SnapshotRevision(ctx)
	key := snapshotCacheKey{id, rev, limit, opening, provider.ModelCatalogRevision()}
	if versioned {
		if body, ok := a.idleSnapshots.get().GetIfPresent(key); ok {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(body)
			return
		}
	}
	load := a.store.ConversationSnapshot
	if opening {
		load = a.store.ConversationOpeningSnapshot
	}
	snapshot, err := load(ctx, id, limit)
	if err != nil {
		http.Error(w, "could not load conversation snapshot", 500)
		return
	}
	messages := messagesWithResultData(snapshot.Messages, snapshot.Results, snapshot.Boundaries, snapshot.Efforts)
	labelModelRequests(snapshot.Events)
	for _, run := range snapshot.OpeningRuns {
		labelModelRequests(run.Events)
	}
	for i, event := range snapshot.Events {
		snapshot.Events[i] = summaryOutputEvent(event)
	}
	response := struct {
		store.ConversationSnapshot
		Messages []messageWithResults `json:"messages"`
	}{snapshot, messages}
	idle := !snapshot.Session.Running && snapshot.Session.Pending == nil && len(snapshot.QueuedInputs) == 0 &&
		(snapshot.HasOlder || len(messages) >= 50)
	if !versioned || !idle {
		jsonOut(w, response)
		return
	}
	var body bytes.Buffer
	if err = json.NewEncoder(&body).Encode(response); err != nil {
		http.Error(w, "could not encode conversation snapshot", 500)
		return
	}
	if after, ok := a.store.SnapshotRevision(ctx); ok && after == rev && body.Len() <= idleSnapshotBudget/4 {
		a.idleSnapshots.get().Set(key, body.Bytes())
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(body.Bytes())
}
