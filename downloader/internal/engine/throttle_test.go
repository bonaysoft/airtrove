package engine

import (
	"testing"
	"time"
)

// [spec: downloads/tasks/progress/quiet-progress]
func TestProgressIsReportedAtMostOncePerInterval(t *testing.T) {
	if got := NewHTTP(HTTPConfig{}).progressInterval; got != 10*time.Second {
		t.Fatalf("default progress interval = %s, want 10s", got)
	}
	if got := NewHTTP(HTTPConfig{ProgressInterval: 3 * time.Second}).progressInterval; got != 3*time.Second {
		t.Fatalf("a configured progress interval must override the default, got %s", got)
	}

	now := time.Unix(0, 0)
	th := throttle{interval: 10 * time.Second, now: func() time.Time { return now }}
	var reported int
	for range 30 {
		if th.due() {
			reported++
		}
		now = now.Add(time.Second)
	}
	if reported != 3 {
		t.Fatalf("a 1s poll over 30s at a 10s interval reported %d times, want 3", reported)
	}
}
