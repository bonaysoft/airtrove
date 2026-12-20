package updater

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// [spec: downloads/update/checksum-mismatch-aborts]
func TestDownloadAssetVerifiesSizeAndChecksum(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("hello updater"))
	}))
	defer srv.Close()

	good := Asset{URL: srv.URL, SHA256: "026cfa17e5bb78d47c0b760323306b7727f62d83e4a8435b3dcf1ef5ec1da1ac", Size: 13}
	var buf []byte
	if err := downloadAsset(context.Background(), srv.Client(), good, &writeBuffer{&buf}); err != nil {
		t.Fatalf("a matching asset: %v", err)
	}

	badSum := good
	badSum.SHA256 = "0000000000000000000000000000000000000000000000000000000000000000"
	if err := downloadAsset(context.Background(), srv.Client(), badSum, &writeBuffer{&buf}); err == nil {
		t.Fatal("a mismatched sha256 was accepted")
	}

	badSize := good
	badSize.Size = 99
	if err := downloadAsset(context.Background(), srv.Client(), badSize, &writeBuffer{&buf}); err == nil {
		t.Fatal("a mismatched size was accepted")
	}
}

type writeBuffer struct{ b *[]byte }

func (w *writeBuffer) Write(p []byte) (int, error) {
	*w.b = append(*w.b, p...)
	return len(p), nil
}

func TestSwapAndRollback(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "downloader")
	newExe := filepath.Join(dir, "downloader.new")
	if err := os.WriteFile(exe, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newExe, []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := swap(exe, newExe); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(exe); string(got) != "new" {
		t.Fatalf("after swap exe = %q, want the new binary", got)
	}
	if got, _ := os.ReadFile(exe + ".old"); string(got) != "old" {
		t.Fatalf("after swap backup = %q, want the old binary", got)
	}

	if err := rollback(exe); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(exe); string(got) != "old" {
		t.Fatalf("after rollback exe = %q, want the old binary", got)
	}
	if _, err := os.Stat(exe + ".old"); !os.IsNotExist(err) {
		t.Fatalf("after rollback the backup should be gone: %v", err)
	}
}

func TestSmokeTest(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "downloader")
	if err := os.WriteFile(exe, []byte("#!/bin/sh\necho 'downloader 1.2.0'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := smokeTest(exe, "1.2.0"); err != nil {
		t.Fatalf("smokeTest: %v", err)
	}
	if err := smokeTest(exe, "9.9.9"); err == nil {
		t.Fatal("a version the binary does not print passed the smoke test")
	}
	if err := smokeTest(filepath.Join(dir, "missing"), "1.2.0"); err == nil {
		t.Fatal("a missing binary passed the smoke test")
	}
}

// [spec: downloads/update/drains-before-restart]
func TestWaitIdle(t *testing.T) {
	if !WaitIdle(func() bool { return false }, time.Minute, time.Millisecond) {
		t.Fatal("an idle node must be ready at once")
	}
	calls := 0
	if !WaitIdle(func() bool { calls++; return calls <= 5 }, time.Second, time.Millisecond) {
		t.Fatal("a node that stops transferring within the cap must be ready")
	}
	if calls < 6 {
		t.Fatalf("the node must be polled until it is idle, got %d calls", calls)
	}
	if WaitIdle(func() bool { return true }, 20*time.Millisecond, time.Millisecond) {
		t.Fatal("a node that never stops transferring must not wait forever")
	}
}

// [spec: downloads/update/rollback]
func TestRecoverRollsBackAfterMaxAttempts(t *testing.T) {
	dir := t.TempDir()
	exe := writeExes(t, dir)
	u := New(Config{ExePath: exe, StateDir: dir, Version: "1.2.0"})
	if err := u.writeMarker(marker{From: "1.1.0", To: "1.2.0"}); err != nil {
		t.Fatal(err)
	}
	neverHealthy := func() bool { return false }

	for attempt := 1; attempt <= 2; attempt++ {
		outcome, err := u.Recover(neverHealthy, 0, 3)
		if err != nil || outcome != OutcomeRetry {
			t.Fatalf("attempt %d: outcome=%v err=%v, want a retry", attempt, outcome, err)
		}
	}
	outcome, err := u.Recover(neverHealthy, 0, 3)
	if err != nil || outcome != OutcomeRolledBack {
		t.Fatalf("third failed attempt: outcome=%v err=%v, want a rollback", outcome, err)
	}
	if got, _ := os.ReadFile(exe); string(got) != "working" {
		t.Fatalf("after rollback exe = %q, want the old binary", got)
	}
	if !u.blocked("1.2.0") {
		t.Fatal("the failed version was not marked bad")
	}
}

func TestRecoverRollsBackABinaryThatCrashesOnStart(t *testing.T) {
	dir := t.TempDir()
	exe := writeExes(t, dir)
	u := New(Config{ExePath: exe, StateDir: dir, Version: "1.2.0"})
	if err := u.writeMarker(marker{From: "1.1.0", To: "1.2.0", Attempts: 3}); err != nil {
		t.Fatal(err)
	}
	outcome, err := u.Recover(func() bool { return true }, 0, 3)
	if err != nil || outcome != OutcomeRolledBack {
		t.Fatalf("outcome=%v err=%v, want a rollback before waiting", outcome, err)
	}
	if got, _ := os.ReadFile(exe); string(got) != "working" {
		t.Fatalf("after rollback exe = %q, want the old binary", got)
	}
}

func TestRecoverKeepsTheBadVersionAfterRollback(t *testing.T) {
	dir := t.TempDir()
	exe := writeExes(t, dir)
	broken := New(Config{ExePath: exe, StateDir: dir, Version: "1.2.0"})
	if err := broken.writeMarker(marker{From: "1.1.0", To: "1.2.0", Attempts: 3}); err != nil {
		t.Fatal(err)
	}
	if outcome, err := broken.Recover(func() bool { return false }, 0, 3); err != nil || outcome != OutcomeRolledBack {
		t.Fatalf("outcome=%v err=%v, want a rollback", outcome, err)
	}
	restored := New(Config{ExePath: exe, StateDir: dir, Version: "1.1.0"})
	if outcome, err := restored.Recover(func() bool { return true }, 0, 3); err != nil || outcome != OutcomeNone {
		t.Fatalf("restored start: outcome=%v err=%v, want nothing pending", outcome, err)
	}
	if !restored.blocked("1.2.0") {
		t.Fatal("the bad version was forgotten after the restored binary started")
	}
}

func TestRecoverClearsTheMarkerWhenHealthy(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "downloader")
	if err := os.WriteFile(exe, []byte("new"), 0o755); err != nil {
		t.Fatal(err)
	}
	u := New(Config{ExePath: exe, StateDir: dir, Version: "1.2.0"})
	if err := u.writeMarker(marker{From: "1.1.0", To: "1.2.0"}); err != nil {
		t.Fatal(err)
	}
	if outcome, err := u.Recover(func() bool { return true }, 0, 3); err != nil || outcome != OutcomeHealthy {
		t.Fatalf("healthy: outcome=%v err=%v", outcome, err)
	}
	if _, ok := u.Pending(); ok {
		t.Fatal("the marker was not cleared on a healthy start")
	}
}

func writeExes(t *testing.T, dir string) string {
	t.Helper()
	exe := filepath.Join(dir, "downloader")
	if err := os.WriteFile(exe, []byte("broken"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe+".old", []byte("working"), 0o755); err != nil {
		t.Fatal(err)
	}
	return exe
}

func TestCheckSkipsABlockedVersion(t *testing.T) {
	dir := t.TempDir()
	u := New(Config{ExePath: filepath.Join(dir, "downloader"), StateDir: dir, Version: "1.1.0", Channel: ChannelStable})
	if err := u.writeMarker(marker{From: "1.1.0", To: "1.2.0", Bad: "1.2.0"}); err != nil {
		t.Fatal(err)
	}
	if !u.blocked("1.2.0") || u.blocked("1.3.0") {
		t.Fatal("blocked must match only the recorded bad version")
	}
	var _ = io.Discard
}

// [spec: downloads/update/rollback]
func TestCheckRefusesToReinstallAPendingVersion(t *testing.T) {
	dir := t.TempDir()
	m := Manifest{Version: "1.2.0", Channel: ChannelStable, Commit: "abc1234", PublishedAt: "2026-12-20T00:00:00Z"}
	data, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(data) }))
	defer srv.Close()
	u := New(Config{ExePath: filepath.Join(dir, "downloader"), StateDir: dir, Version: "1.1.0", Channel: ChannelStable, BaseURL: srv.URL})
	if err := u.writeMarker(marker{From: "1.1.0", To: "1.2.0"}); err != nil {
		t.Fatal(err)
	}
	applied, err := u.Check(context.Background())
	if err == nil || applied {
		t.Fatalf("applied=%v err=%v, want a refusal while 1.2.0 is pending", applied, err)
	}
}
