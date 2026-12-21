package runner

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/poll"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

func (s *recordingSender) sent() []any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]any(nil), s.msgs...)
}

func (s *recordingSender) waitSent(t *testing.T, what string, match func(any) bool) any {
	t.Helper()
	var found any
	sentIt := poll.Within(5*time.Second, func() bool {
		for _, msg := range s.sent() {
			if match(msg) {
				found = msg
				return true
			}
		}
		return false
	})
	if !sentIt {
		t.Fatalf("timed out waiting for %s; sent %+v", what, s.sent())
	}
	return found
}

func control(kind, downloadID string) func(any) bool {
	return func(msg any) bool {
		c, ok := msg.(protocol.TaskControl)
		return ok && string(c.Type) == kind && c.DownloadID == downloadID
	}
}

func failed(downloadID string) func(any) bool {
	return func(msg any) bool {
		f, ok := msg.(protocol.TaskFailed)
		return ok && f.DownloadID == downloadID
	}
}

func assignOf(downloadID string) protocol.TaskAssign {
	return protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    downloadID,
		ManifestURL:   "https://app.test/api/downloads/" + downloadID + "/manifest",
		UploadBaseURL: "https://app.test/api/downloads/" + downloadID + "/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
	}
}

type pausableEngine struct {
	fakeEngine
	started chan engine.DownloadRequest
}

func newPausableEngine() *pausableEngine {
	e := &pausableEngine{started: make(chan engine.DownloadRequest, 4)}
	e.fakeEngine = newFakeEngine(func(ctx context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
		path := filepath.Join(req.Dir, "movie.mkv")
		e.started <- req
		if !req.Resume {
			if err := os.MkdirAll(req.Dir, 0o755); err != nil {
				return nil, err
			}
			if err := os.WriteFile(path, []byte("first half "), 0o644); err != nil {
				return nil, err
			}
			cb.OnProgress(engine.Progress{DownloadedBytes: 11, TotalBytes: 22})
			<-ctx.Done()
			return nil, ctx.Err()
		}
		kept, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		if err := os.WriteFile(path, append(kept, []byte("second half")...), 0o644); err != nil {
			return nil, err
		}
		cb.OnProgress(engine.Progress{DownloadedBytes: 22, TotalBytes: 22})
		return &engine.DownloadResult{TotalBytes: 22, Files: []engine.DownloadedFile{{Path: path, SizeBytes: 22}}}, nil
	})
	return e
}

func (e *pausableEngine) waitStarted(t *testing.T, what string) engine.DownloadRequest {
	t.Helper()
	select {
	case req := <-e.started:
		return req
	case <-time.After(2 * time.Second):
		t.Fatalf("the %s download did not start", what)
		return engine.DownloadRequest{}
	}
}

type endRecorder struct {
	mu   sync.Mutex
	ends []TaskEnd
}

func (r *endRecorder) add(end TaskEnd) {
	r.mu.Lock()
	r.ends = append(r.ends, end)
	r.mu.Unlock()
}

func (r *endRecorder) all() []TaskEnd {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]TaskEnd(nil), r.ends...)
}

func TestRunnerPausesATaskKeepingItsDataAndResumesIt(t *testing.T) {
	baseDir := t.TempDir()
	sender := &recordingSender{}
	eng := newPausableEngine()
	ends := &endRecorder{}
	up := &fakeUploader{res: &uploader.UploadResult{UploadID: "up-1"}}
	r := New(Config{DownloadDir: baseDir, OnTaskEnd: ends.add}, eng, up)
	r.SetSender(sender)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	r.OnTaskAssign(ctx, assignOf("task-1"))
	eng.waitStarted(t, "assigned")
	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "task-1"})
	sender.waitSent(t, "task.paused", control(protocol.TypeTaskPaused, "task-1"))

	if got := eng.released()["task-1"]; !got.paused {
		t.Fatalf("the paused task was let go as %+v, want paused", got)
	}
	if data, err := os.ReadFile(filepath.Join(baseDir, "task-1", "movie.mkv")); err != nil || string(data) != "first half " {
		t.Fatalf("the paused task's data = %q err=%v, want what it downloaded", data, err)
	}
	if got := ends.all(); len(got) != 1 || !got[0].Paused || got[0].Usage.DownloadedBytes != 11 {
		t.Fatalf("task ends = %+v, want one paused with 11 bytes", got)
	}
	for _, msg := range sender.sent() {
		if _, ok := msg.(protocol.TaskFailed); ok {
			t.Fatalf("a pause sent %+v", msg)
		}
	}

	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "task-1"})
	waitCount(t, sender, control(protocol.TypeTaskPaused, "task-1"), 2)

	r.OnTaskResume(ctx, protocol.TaskControl{Type: protocol.TypeTaskResume, DownloadID: "task-1"})
	if req := eng.waitStarted(t, "resumed"); !req.Resume || req.Dir != filepath.Join(baseDir, "task-1") {
		t.Fatalf("resumed download = %+v, want Resume in the kept directory", req)
	}
	r.Wait()
	if got := eng.released()["task-1"]; !got.archived {
		t.Fatalf("the resumed task ended as %+v, want archived", got)
	}
	got := ends.all()
	if last := got[len(got)-1]; last.Paused || last.Usage.DownloadedBytes != 22 {
		t.Fatalf("last task end = %+v, want ended with 22 bytes", last)
	}
}

func TestRunnerCancelOfAPausedTaskDeletesItsData(t *testing.T) {
	baseDir := t.TempDir()
	sender := &recordingSender{}
	eng := newPausableEngine()
	ends := &endRecorder{}
	r := New(Config{DownloadDir: baseDir, OnTaskEnd: ends.add}, eng, &fakeUploader{})
	r.SetSender(sender)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	r.OnTaskAssign(ctx, assignOf("task-1"))
	eng.waitStarted(t, "assigned")
	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "task-1"})
	sender.waitSent(t, "task.paused", control(protocol.TypeTaskPaused, "task-1"))

	if !r.Abort("task-1", "pause_expired") {
		t.Fatal("Abort of a paused task reported no task")
	}
	sender.waitSent(t, "task.abort", control(protocol.TypeTaskAbort, "task-1"))
	if _, err := os.Stat(filepath.Join(baseDir, "task-1")); !os.IsNotExist(err) {
		t.Fatalf("the aborted paused task's data is still there: %v", err)
	}
	if got := ends.all(); len(got) != 2 || got[1].Paused {
		t.Fatalf("task ends = %+v, want a pause then an end", got)
	}
	r.OnTaskResume(ctx, protocol.TaskControl{Type: protocol.TypeTaskResume, DownloadID: "task-1"})
	sender.waitSent(t, "task.failed for a resume of nothing", failed("task-1"))
}

func TestHostedRunnerRunsOnlyTheTasksItClaimed(t *testing.T) {
	sender := &recordingSender{}
	eng := newPausableEngine()
	var mu sync.Mutex
	released := map[string]string{}
	r := New(Config{
		DownloadDir:  t.TempDir(),
		ClaimsOnly:   true,
		ClaimTimeout: 50 * time.Millisecond,
		OnReleased: func(downloadID, reason string) {
			mu.Lock()
			released[downloadID] = reason
			mu.Unlock()
		},
	}, eng, &fakeUploader{res: &uploader.UploadResult{}})
	ctx := context.Background()

	if err := r.Claim(ctx, "task-1"); err == nil {
		t.Fatal("a claim without a session succeeded")
	}
	r.SetSender(sender)

	r.OnTaskAssign(ctx, assignOf("task-1"))
	r.OnTaskResume(ctx, protocol.TaskControl{Type: protocol.TypeTaskResume, DownloadID: "task-2"})
	for _, id := range []string{"task-1", "task-2"} {
		refusal := sender.waitSent(t, "task.failed "+id, failed(id)).(protocol.TaskFailed)
		if refusal.Reason != protocol.FailedNotClaimed || refusal.Error != protocol.FailedNotClaimed {
			t.Fatalf("refusal = %+v, want not_claimed", refusal)
		}
	}
	select {
	case req := <-eng.started:
		t.Fatalf("an unclaimed task ran: %+v", req)
	default:
	}

	if err := r.Claim(ctx, "task-1"); err != nil {
		t.Fatal(err)
	}
	sender.waitSent(t, "task.claim", control(protocol.TypeTaskClaim, "task-1"))
	r.OnTaskAssign(ctx, assignOf("task-1"))
	<-eng.started

	if err := r.Claim(ctx, "task-3"); err != nil {
		t.Fatal(err)
	}
	r.OnTaskRefused(ctx, protocol.TaskControl{Type: protocol.TypeTaskRefused, DownloadID: "task-3", Reason: "rerouted"})
	if err := r.Claim(ctx, "task-4"); err != nil {
		t.Fatal(err)
	}
	bothReleased := poll.Within(5*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return released["task-3"] == protocol.ReleasedRefused && released["task-4"] == protocol.ReleasedClaimTimeout
	})
	if !bothReleased {
		mu.Lock()
		defer mu.Unlock()
		t.Fatalf("released = %v, want task-3 refused and task-4 claim_timeout", released)
	}
	r.OnTaskAssign(ctx, assignOf("task-4"))
	sender.waitSent(t, "task.failed task-4", failed("task-4"))

	r.OnTaskCancel(ctx, protocol.TaskControl{Type: protocol.TypeTaskCancel, DownloadID: "task-1"})
	r.Wait()
	mu.Lock()
	defer mu.Unlock()
	if _, ok := released["task-1"]; ok {
		t.Fatal("a claimed task that ran was released")
	}
}

func waitCount(t *testing.T, s *recordingSender, match func(any) bool, n int) {
	t.Helper()
	poll.Require(t, 5*time.Second, "a repeated message", func() bool {
		count := 0
		for _, msg := range s.sent() {
			if match(msg) {
				count++
			}
		}
		return count >= n
	})
}

type switchableSender struct {
	mu      sync.Mutex
	failErr error
	msgs    []any
}

func (s *switchableSender) setErr(err error) {
	s.mu.Lock()
	s.failErr = err
	s.mu.Unlock()
}

func (s *switchableSender) SendJSON(_ context.Context, msg any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failErr != nil {
		return s.failErr
	}
	s.msgs = append(s.msgs, msg)
	return nil
}

func (s *switchableSender) sent() []any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]any(nil), s.msgs...)
}

func TestRunnerRedeliversTaskAbortAfterSessionReconnects(t *testing.T) {
	sender := &switchableSender{}
	eng := newPausableEngine()
	r := New(Config{DownloadDir: t.TempDir()}, eng, &fakeUploader{})
	r.SetSender(sender)
	ctx := context.Background()

	r.OnTaskAssign(ctx, assignOf("task-running"))
	<-eng.started
	r.OnTaskAssign(ctx, assignOf("task-paused"))
	<-eng.started
	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "task-paused"})
	poll.Require(t, 5*time.Second, "task.paused", func() bool {
		for _, msg := range sender.sent() {
			if control(protocol.TypeTaskPaused, "task-paused")(msg) {
				return true
			}
		}
		return false
	})

	sender.setErr(errors.New("websocket not connected"))
	if !r.Abort("task-running", "quota_exceeded") {
		t.Fatal("Abort(task-running) = false, want true")
	}
	if !r.Abort("task-paused", "quota_exceeded") {
		t.Fatal("Abort(task-paused) = false, want true")
	}
	r.Wait()

	r.OnWelcome(ctx, protocol.HubWelcome{Type: protocol.TypeHubWelcome, DownloaderID: "dl-1"})
	for _, msg := range sender.sent() {
		if c, ok := msg.(protocol.TaskControl); ok && c.Type == protocol.TypeTaskAbort {
			t.Fatalf("unexpected task.abort while still failing: %+v", c)
		}
	}

	sender.setErr(nil)
	r.OnWelcome(ctx, protocol.HubWelcome{Type: protocol.TypeHubWelcome, DownloaderID: "dl-1"})
	r.OnWelcome(ctx, protocol.HubWelcome{Type: protocol.TypeHubWelcome, DownloaderID: "dl-1"})

	counts := map[string]int{}
	reasons := map[string]string{}
	for _, msg := range sender.sent() {
		c, ok := msg.(protocol.TaskControl)
		if ok && c.Type == protocol.TypeTaskAbort {
			counts[c.DownloadID]++
			reasons[c.DownloadID] = c.Reason
		}
	}
	for _, id := range []string{"task-running", "task-paused"} {
		if counts[id] != 1 || reasons[id] != "quota_exceeded" {
			t.Fatalf("abort delivery for %s: count=%d reason=%q, want count=1 reason=quota_exceeded (all=%+v)", id, counts[id], reasons[id], sender.sent())
		}
	}
}

func TestRunnerDetachDropsPendingAborts(t *testing.T) {
	sender := &switchableSender{}
	eng := newPausableEngine()
	r := New(Config{DownloadDir: t.TempDir()}, eng, &fakeUploader{})
	r.SetSender(sender)
	ctx := context.Background()

	r.OnTaskAssign(ctx, assignOf("task-detach"))
	<-eng.started
	sender.setErr(errors.New("websocket not connected"))
	if !r.Abort("task-detach", "quota_exceeded") {
		t.Fatal("Abort(task-detach) = false, want true")
	}
	r.Wait()

	r.Detach()
	sender.setErr(nil)
	r.OnWelcome(ctx, protocol.HubWelcome{Type: protocol.TypeHubWelcome, DownloaderID: "dl-1"})
	for _, msg := range sender.sent() {
		if c, ok := msg.(protocol.TaskControl); ok && c.Type == protocol.TypeTaskAbort {
			t.Fatalf("detached runner sent %+v, want nothing", c)
		}
	}
}

func TestRunnerQueuesAbortWithoutSenderAndCancelsPausedWithoutBuffering(t *testing.T) {
	eng := newPausableEngine()
	r := New(Config{DownloadDir: t.TempDir()}, eng, &fakeUploader{})
	ctx := context.Background()

	r.OnTaskAssign(ctx, assignOf("task-no-sender"))
	<-eng.started
	if !r.Abort("task-no-sender", "quota_exceeded") {
		t.Fatal("Abort(task-no-sender) = false, want true")
	}
	r.Wait()

	sender := &switchableSender{}
	r.SetSender(sender)
	r.OnWelcome(ctx, protocol.HubWelcome{Type: protocol.TypeHubWelcome, DownloaderID: "dl-1"})
	var gotAbort *protocol.TaskControl
	for _, msg := range sender.sent() {
		if c, ok := msg.(protocol.TaskControl); ok && c.Type == protocol.TypeTaskAbort && c.DownloadID == "task-no-sender" {
			cp := c
			gotAbort = &cp
		}
	}
	if gotAbort == nil || gotAbort.Reason != "quota_exceeded" {
		t.Fatalf("expected queued task.abort after SetSender+OnWelcome, got %+v", sender.sent())
	}

	r.OnTaskAssign(ctx, assignOf("task-cancel-paused"))
	<-eng.started
	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "task-cancel-paused"})
	poll.Require(t, 5*time.Second, "task.paused", func() bool {
		for _, msg := range sender.sent() {
			if control(protocol.TypeTaskPaused, "task-cancel-paused")(msg) {
				return true
			}
		}
		return false
	})
	r.OnTaskCancel(ctx, protocol.TaskControl{Type: protocol.TypeTaskCancel, DownloadID: "task-cancel-paused", Reason: "user"})
	foundCancel := false
	for _, msg := range sender.sent() {
		if c, ok := msg.(protocol.TaskControl); ok && c.Type == protocol.TypeTaskCancel && c.DownloadID == "task-cancel-paused" {
			foundCancel = true
		}
	}
	if !foundCancel {
		t.Fatalf("expected task.cancel for canceled paused task, got %+v", sender.sent())
	}
}
