package schedule

import (
	"testing"
	"time"
)

func stamp(s string) int64 {
	return mustTime(s).UnixMilli()
}
func mustTime(s string) time.Time {
	v, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return v
}

func TestCalendarSkipsNonexistentTimeAndDoesNotRepeatWallSlot(t *testing.T) {
	c, err := (Rule{Kind: "daily", Time: "02:30", Timezone: "America/New_York"}).Parse()
	if err != nil {
		t.Fatal(err)
	}
	if got := c.Next(stamp("2026-03-08T01:30:00-05:00"), 0); got != stamp("2026-03-09T02:30:00-04:00") {
		t.Fatalf("spring gap: %v", time.UnixMilli(got))
	}
	c, err = (Rule{Kind: "daily", Time: "01:00", Timezone: "America/New_York"}).Parse()
	if err != nil {
		t.Fatal(err)
	}
	first := stamp("2026-11-01T01:00:00-04:00")
	second := stamp("2026-11-01T01:00:00-05:00")
	if c.Slot(first) != c.Slot(second) {
		t.Fatal("same wall slot has different keys")
	}
	slot, next, expired := c.Due(first, 0, first)
	if expired || slot != first || next != stamp("2026-11-02T01:00:00-05:00") {
		t.Fatalf("fallback: %d %d %v", slot, next, expired)
	}
}

func TestLatestDueUsesGraceWithoutShiftingCadence(t *testing.T) {
	c, err := (Rule{Kind: "interval", Minutes: 5, Timezone: "UTC"}).Parse()
	if err != nil {
		t.Fatal(err)
	}
	anchor := stamp("2025-01-01T00:00:00Z")
	slot, next, expired := c.Due(c.Next(anchor, anchor), anchor, stamp("2026-11-22T09:17:00Z"))
	if expired || slot != stamp("2026-11-22T09:15:00Z") || next != stamp("2026-11-22T09:20:00Z") {
		t.Fatalf("latest: %d %d %v", slot, next, expired)
	}
	if _, err := (Rule{Kind: "once", At: "2026-03-08T02:30", Timezone: "America/New_York"}).Parse(); err == nil {
		t.Fatal("accepted nonexistent wall time")
	}
}

func TestCalendarSecondsAndLegacyMinuteKeys(t *testing.T) {
	before := stamp("2026-12-07T09:29:59Z") // Monday
	for _, tc := range []struct{ kind, clock, next, key string }{
		{"daily", "09:30", "2026-12-07T09:30:00Z", "calendar/2026-12-07T09:30"},
		{"daily", "09:30:00", "2026-12-07T09:30:00Z", "calendar/2026-12-07T09:30"},
		{"daily", "09:30:15", "2026-12-07T09:30:15Z", "calendar/2026-12-07T09:30:15"},
		{"weekly", "09:30:59", "2026-12-07T09:30:59Z", "calendar/2026-12-07T09:30:59"},
	} {
		t.Run(tc.kind+"/"+tc.clock, func(t *testing.T) {
			c, err := (Rule{Kind: tc.kind, Time: tc.clock, Weekday: 1, Timezone: "UTC"}).Parse()
			if err != nil {
				t.Fatal(err)
			}
			want, got := stamp(tc.next), c.Next(before, 0)
			if got != want || c.Next(want-1, 0) != want || c.Slot(got) != tc.key {
				t.Fatalf("next=%v slot=%s; want %s %s", time.UnixMilli(got), c.Slot(got), tc.next, tc.key)
			}
		})
	}
	for _, clock := range []string{"09:30:60", "09:30:5", "09:30:15.5", "24:00:00"} {
		if _, err := (Rule{Kind: "daily", Time: clock, Timezone: "UTC"}).Parse(); err == nil {
			t.Fatalf("accepted invalid time %q", clock)
		}
	}
	c, err := (Rule{Kind: "weekly", Time: "01:00:21", Weekday: 0, Timezone: "America/New_York"}).Parse()
	if err != nil {
		t.Fatal(err)
	}
	first := stamp("2026-11-01T01:00:21-04:00")
	second := stamp("2026-11-01T01:00:21-05:00")
	slot, next, expired := c.Due(first, 0, first)
	if expired || slot != first || next != stamp("2026-11-08T01:00:21-05:00") || c.Slot(first) != c.Slot(second) {
		t.Fatalf("second-precision fallback scheduled a duplicate: %d %d %v", slot, next, expired)
	}
}
