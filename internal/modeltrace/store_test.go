package modeltrace

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestStatsAndClearAll(t *testing.T) {
	dir := t.TempDir()
	stats, err := Stats(dir)
	if err != nil {
		t.Fatalf("empty stats: %v", err)
	}
	if stats.Records != 0 || stats.Bytes != 0 || stats.MaxBytes != maxStorageBytes || stats.MaxRecords != maxRecords || stats.RetentionDays != RetentionDays {
		t.Fatalf("unexpected initial stats: %+v", stats)
	}
	sessionA, sessionB := uuid.NewString(), uuid.NewString()
	runA, runB := uuid.NewString(), uuid.NewString()
	for _, rec := range []Record{
		{Scope: Scope{SessionID: sessionA, RunID: runA, Turn: 1}, ID: uuid.NewString(), StartedAt: time.Now(), Protocol: "openai-chat", Model: "m1"},
		{Scope: Scope{SessionID: sessionB, RunID: runB, Turn: 1}, ID: uuid.NewString(), StartedAt: time.Now(), Protocol: "openai-chat", Model: "m2"},
	} {
		if err := Save(dir, rec); err != nil {
			t.Fatalf("save: %v", err)
		}
	}
	stats, err = Stats(dir)
	if err != nil {
		t.Fatalf("populated stats: %v", err)
	}
	if stats.Records != 2 || stats.Bytes <= 0 {
		t.Fatalf("unexpected populated stats: %+v", stats)
	}
	if err := ClearAll(dir); err != nil {
		t.Fatalf("clear all: %v", err)
	}
	stats, err = Stats(dir)
	if err != nil {
		t.Fatalf("cleared stats: %v", err)
	}
	if stats.Records != 0 || stats.Bytes != 0 {
		t.Fatalf("expected empty after clear: %+v", stats)
	}
	list, err := List(dir, sessionA, runA)
	if err != nil || len(list) != 0 {
		t.Fatalf("expected empty list after clear: %+v %v", list, err)
	}
}
