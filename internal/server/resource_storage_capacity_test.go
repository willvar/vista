package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"vista/internal/configstore"
	"vista/internal/resources"
	"vista/internal/resourcetest"
)

func TestResourceStorageCapacityLocalAndCAS(t *testing.T) {
	a := storageAppFixture(t)
	ctx := t.Context()
	lib := a.store.ResourceControl().Library
	release, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	hash, _, err := lib.Put(ctx, strings.NewReader("kept"))
	release()
	if err != nil {
		t.Fatal(err)
	}
	_, initial, raw := storageRequest(t, a, nil)
	if c := initial.Capacity; c == nil || c.Configured || c.LimitBytes != 0 || c.UsedBytes != 4 || c.EmergencyTargetBytes <= 0 {
		t.Fatalf("initial capacity: %s", raw)
	}
	for _, key := range []string{"limitBytes", "usedBytes", "reservedBytes", "availableBytes", "emergencyBytes", "emergencyTargetBytes", "configured"} {
		if !bytes.Contains(raw, []byte(`"`+key+`":`)) {
			t.Errorf("missing %s in %s", key, raw)
		}
	}
	rev := initial.Config.Revision
	for _, body := range []any{
		map[string]any{"action": "capacity", "revision": rev},
		map[string]any{"action": "capacity", "revision": rev, "capacityBytes": nil},
		map[string]any{"action": "capacity", "revision": rev, "capacityBytes": 0},
		map[string]any{"action": "capacity", "revision": rev, "capacityBytes": -1},
		map[string]any{"action": "capacity", "revision": rev, "capacityBytes": 1.5},
		map[string]any{"action": "capacity", "revision": rev, "capacityBytes": 100, "presetId": ""},
		map[string]any{"action": "capacity", "capacityBytes": 100},
		map[string]any{"action": "scan", "capacityBytes": 100},
	} {
		if code, _, _ := storageRequest(t, a, body); code != http.StatusBadRequest {
			t.Fatalf("invalid request got %d: %v", code, body)
		}
	}
	n := int64(10)
	code, before, raw := storageRequest(t, a, resourceStorageRequest{Action: "capacity", Revision: rev, CapacityBytes: &n})
	if code != http.StatusOK || before.Capacity == nil || before.Capacity.EmergencyBytes != 48<<20 || before.Capacity.EmergencyTargetBytes != 48<<20 {
		t.Fatalf("real capacity edit: %d %s", code, raw)
	}
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "upload", 5); err != nil {
		t.Fatal(err)
	}
	_, current, _ := storageRequest(t, a, nil)
	if c := current.Capacity; c == nil || !c.Configured || c.LimitBytes != 10 || c.UsedBytes != 4 || c.ReservedBytes != 5 || c.AvailableBytes != 1 || current.Config.Revision != before.Config.Revision || current.Config.Revision == rev {
		t.Fatalf("net accounting or revision changed on precharge: %+v", c)
	}
	if err := a.changeStorageCapacity(ctx, rev, 20, lib); !errors.Is(err, configstore.ErrConflict) {
		t.Fatal("stale edit", err)
	}
	rev = current.Config.Revision
	if err := a.changeStorageCapacity(ctx, rev, 8, lib); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal("invalid shrink", err)
	}
	request, cancel := context.WithCancel(ctx)
	cancel()
	if err := a.changeStorageCapacity(request, rev, 20, lib); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled edit", err)
	}
	a.storageGate().freeBytes = func(string) (uint64, error) { return 16 << 20, nil }
	if err := a.changeStorageCapacity(ctx, rev, 20, lib); !errors.Is(err, errStorageEmergency) {
		t.Fatal("growth without headroom", err)
	}
	_, after, _ := storageRequest(t, a, nil)
	if after.Config.Revision != rev || after.Capacity == nil || *after.Capacity != *current.Capacity {
		t.Fatalf("failed edits diverged from previous pool: %+v", after.Capacity)
	}
	if data, err := lib.ReadContext(ctx, resources.Ref{Hash: hash, Bytes: 4}); err != nil || string(data) != "kept" {
		t.Fatalf("lost original: %q %v", data, err)
	}
}

func TestResourceStorageCapacityConcurrentCAS(t *testing.T) {
	a := storageAppFixture(t)
	lib := a.store.ResourceControl().Library
	revision := a.resourceStorageSnapshot().Config.Revision
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	results := make(chan error, 2)
	for _, n := range []int64{12, 15} {
		go func() { results <- a.changeStorageCapacity(ctx, revision, n, lib) }()
	}
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil || !errors.Is(second, configstore.ErrConflict) {
		t.Fatalf("expected one accepted edit and one conflict, got %v, %v", first, second)
	}
	if c := a.resourceStorageSnapshot().Capacity; c == nil || (c.LimitBytes != 12 && c.LimitBytes != 15) || c.EmergencyBytes != 48<<20 {
		t.Fatalf("concurrent edits diverged: %+v", c)
	}
}

func TestResourceStorageCapacityDOFSHTTPAndSSE(t *testing.T) {
	a := storageAppFixture(t)
	s3 := resourcetest.NewS3(t)
	_, initial, _ := storageRequest(t, a, nil)
	cfg := &resourceStorageInput{Name: "Archive", Endpoint: s3.Server.URL, Bucket: "resources", Region: "us-east-1", AccessKey: "fixture-access", SecretKey: "fixture-secret"}
	code, saved, raw := storageRequest(t, a, resourceStorageRequest{Action: "save", Revision: initial.Config.Revision, Config: cfg})
	if code != 200 {
		t.Fatalf("save: %d %s", code, raw)
	}
	code, moving, raw := storageRequest(t, a, resourceStorageRequest{Action: "migrate", Revision: saved.Config.Revision, PresetID: &saved.Config.Presets[0].ID})
	if code != 200 {
		t.Fatalf("migrate: %d %s", code, raw)
	}
	post := func(rev string, n int64, want int) resourceStorageStatus {
		t.Helper()
		code, result, raw := storageRequest(t, a, resourceStorageRequest{Action: "capacity", Revision: rev, CapacityBytes: &n})
		if code != want || bytes.Contains(raw, []byte(cfg.SecretKey)) || bytes.Contains(raw, []byte(cfg.AccessKey)) {
			t.Fatalf("capacity edit: got HTTP %d want %d or exposed credentials", code, want)
		}
		return result
	}
	post(moving.Config.Revision, 10, http.StatusConflict)
	a.runResourceMigration()
	_, active, _ := storageRequest(t, a, nil)
	if active.Config.Current.Kind != "s3" || !active.Capacity.Configured || active.Capacity.LimitBytes != 0 {
		t.Fatalf("unlimited DOFS: %+v", active.Capacity)
	}
	post(moving.Config.Revision, 10, http.StatusConflict)
	lib := a.store.ResourceControl().Library
	stamp, err := lib.Stamp(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(t.Context(), stamp, "upload", 7); err != nil {
		t.Fatal(err)
	}
	before, _, err := configstore.Read(a.configDir, configstore.Storage)
	if err != nil {
		t.Fatal(err)
	}
	previous := a.updates.snapshot()
	post(active.Config.Revision, 6, http.StatusConflict)
	limited := post(active.Config.Revision, 10, http.StatusOK)
	if c := limited.Capacity; c == nil || c.LimitBytes != 10 || c.ReservedBytes != 7 || c.AvailableBytes != 3 || limited.Config.Revision == active.Config.Revision {
		t.Fatalf("limited DOFS: %+v", c)
	}
	point := a.updates.snapshot()
	if err := a.addStateSnapshots(t.Context(), "", &point, previous); err != nil {
		t.Fatal(err)
	}
	if point.Storage == nil || point.Storage.Capacity == nil || *point.Storage.Capacity != *limited.Capacity || point.Storage.Config.Revision != limited.Config.Revision {
		t.Fatal("storage change missing from shared state")
	}
	payload, err := json.Marshal(point.Storage)
	if err != nil || bytes.Contains(payload, []byte(cfg.SecretKey)) || bytes.Contains(payload, []byte(cfg.AccessKey)) {
		t.Fatal("unsafe SSE snapshot", err)
	}
	post(active.Config.Revision, 0, http.StatusConflict)
	unlimited := post(limited.Config.Revision, 0, http.StatusOK)
	if c := unlimited.Capacity; !c.Configured || c.LimitBytes != 0 || c.ReservedBytes != 7 || c.AvailableBytes != 0 {
		t.Fatalf("reset quota: %+v", c)
	}
	post(active.Config.Revision, 10, http.StatusConflict) // ABA: unlimited again, but a newer revision
	after, _, err := configstore.Read(a.configDir, configstore.Storage)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("capacity edit rewrote credentials", err)
	}
}
