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

	r.OnTaskAssign(ctx, assignOf("task-1"))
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
	r.OnTaskAssign(ctx, assignOf("task-1"))
	if req := eng.waitStarted(t, "assigned again"); req.Resume {
		t.Fatalf("a task assigned after its paused data was deleted resumed: %+v", req)
	}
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
	r.OnTaskAssign(ctx, assignOf("task-2"))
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

func TestRunnerAbortsADownloadLeftByAKilledProcess(t *testing.T) {
	baseDir := t.TempDir()
	for _, id := range []string{"task-1", "task-2"} {
		dir := filepath.Join(baseDir, id)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "movie.mkv"), []byte(id), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	sender := &recordingSender{}
	ends := &endRecorder{}
	r := New(Config{DownloadDir: baseDir, OnTaskEnd: ends.add}, newPausableEngine(), &fakeUploader{})
	r.SetSender(sender)
	if !r.Abort("task-1", "pause_expired") {
		t.Fatal("Abort of a download left by a killed process = false, want true")
	}
	if _, err := os.Stat(filepath.Join(baseDir, "task-1")); !os.IsNotExist(err) {
		t.Fatalf("the aborted download's directory is still there: %v", err)
	}
	abort := sender.waitSent(t, "task.abort", control(protocol.TypeTaskAbort, "task-1")).(protocol.TaskControl)
	if abort.Reason != "pause_expired" {
		t.Fatalf("task.abort reason = %q, want pause_expired", abort.Reason)
	}
	if got := ends.all(); len(got) != 0 {
		t.Fatalf("task ends = %+v, want none", got)
	}
	if data, err := os.ReadFile(filepath.Join(baseDir, "task-2", "movie.mkv")); err != nil || string(data) != "task-2" {
		t.Fatalf("the other download's file = %q err=%v, want unchanged", data, err)
	}
	t.Run("without files", func(t *testing.T) {
		otherBase := t.TempDir()
		sender := &recordingSender{}
		r := New(Config{DownloadDir: otherBase}, newPausableEngine(), &fakeUploader{})
		r.SetSender(sender)
		if !r.Abort("task-missing", "pause_expired") {
			t.Fatal("Abort of a download with no files = false, want true")
		}
		if _, err := os.Stat(filepath.Join(otherBase, "task-missing")); !os.IsNotExist(err) {
			t.Fatalf("the aborted download's directory exists: %v", err)
		}
		sender.waitSent(t, "task.abort", control(protocol.TypeTaskAbort, "task-missing"))
		count := 0
		for _, msg := range sender.sent() {
			if control(protocol.TypeTaskAbort, "task-missing")(msg) {
				count++
			}
		}
		if count != 1 {
			t.Fatalf("task.abort frames = %d, want 1", count)
		}
	})
}

func TestRunnerRefusesADownloadIDThatIsNotAPlainName(t *testing.T) {
	root := t.TempDir()
	attachmentDir := filepath.Join(root, "attachment")
	siblingDir := filepath.Join(root, "sibling")
	absoluteDir := filepath.Join(root, "absolute")
	sentinels := []string{
		filepath.Join(attachmentDir, "sentinel.txt"),
		filepath.Join(siblingDir, "sentinel.txt"),
		filepath.Join(absoluteDir, "sentinel.txt"),
	}
	for _, path := range sentinels {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("keep"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	called := make(chan struct{}, 1)
	eng := newFakeEngine(func(context.Context, engine.DownloadRequest, engine.Callbacks) (*engine.DownloadResult, error) {
		called <- struct{}{}
		return nil, errors.New("should not run")
	})
	sender := &recordingSender{}
	r := New(Config{DownloadDir: attachmentDir}, eng, &fakeUploader{})
	r.SetSender(sender)
	for _, id := range []string{"", ".", "..", "../other/task", "a/b", `a\b`, absoluteDir} {
		if r.Abort(id, "pause_expired") {
			t.Fatalf("Abort(%q) = true, want false", id)
		}
	}
	if got := sender.sent(); len(got) != 0 {
		t.Fatalf("sent %+v, want nothing", got)
	}
	for _, path := range sentinels {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("sentinel %s was removed: %v", path, err)
		}
	}
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:       protocol.TypeTaskAssign,
		DownloadID: "../other/task",
		Resource:   protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: "https://example.com/a.mkv"},
	})
	r.Wait()
	select {
	case <-called:
		t.Fatal("an id that is not a plain name started a download")
	default:
	}
}

func TestRunnerAbortLeavesADownloadItAlreadyArchived(t *testing.T) {
	baseDir := t.TempDir()
	sender := &recordingSender{}
	eng := newFakeEngine(func(_ context.Context, req engine.DownloadRequest, _ engine.Callbacks) (*engine.DownloadResult, error) {
		if err := os.MkdirAll(req.Dir, 0o755); err != nil {
			return nil, err
		}
		path := filepath.Join(req.Dir, "movie.mkv")
		if err := os.WriteFile(path, []byte("movie"), 0o644); err != nil {
			return nil, err
		}
		return &engine.DownloadResult{TotalBytes: 5, Files: []engine.DownloadedFile{{Path: path, SizeBytes: 5}}}, nil
	})
	r := New(Config{DownloadDir: baseDir}, eng, &fakeUploader{res: &uploader.UploadResult{UploadID: "up-1", TotalBytes: 5}})
	r.SetSender(sender)
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-1",
		UploadToken:   "upl",
		ManifestURL:   "https://app.test/api/downloads/task-1/manifest",
		UploadBaseURL: "https://app.test/api/downloads/task-1/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
	})
	r.Wait()
	dir := filepath.Join(baseDir, "task-1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "movie.mkv")
	if err := os.WriteFile(path, []byte("seeding"), 0o644); err != nil {
		t.Fatal(err)
	}
	if r.Abort("task-1", "pause_expired") {
		t.Fatal("Abort of an archived download = true, want false")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("the archived download's file was removed: %v", err)
	}
	for _, msg := range sender.sent() {
		if control(protocol.TypeTaskAbort, "task-1")(msg) {
			t.Fatalf("an archived download sent %+v", msg)
		}
	}
}

func TestAbortDropsAPendingClaim(t *testing.T) {
	baseDir := t.TempDir()
	dir := filepath.Join(baseDir, "task-1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "movie.mkv"), []byte("claimed"), 0o644); err != nil {
		t.Fatal(err)
	}
	sender := &recordingSender{}
	eng := newPausableEngine()
	var mu sync.Mutex
	var released []string
	r := New(Config{
		DownloadDir:  baseDir,
		ClaimsOnly:   true,
		ClaimTimeout: 50 * time.Millisecond,
		OnReleased: func(downloadID, reason string) {
			mu.Lock()
			released = append(released, downloadID+":"+reason)
			mu.Unlock()
		},
	}, eng, &fakeUploader{})
	r.SetSender(sender)
	ctx := context.Background()
	if err := r.Claim(ctx, "task-1"); err != nil {
		t.Fatal(err)
	}
	sender.waitSent(t, "task.claim", control(protocol.TypeTaskClaim, "task-1"))
	if !r.Abort("task-1", "pause_expired") {
		t.Fatal("Abort of a claimed download = false, want true")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the aborted download's directory is still there: %v", err)
	}
	abort := sender.waitSent(t, "task.abort", control(protocol.TypeTaskAbort, "task-1")).(protocol.TaskControl)
	if abort.Reason != "pause_expired" {
		t.Fatalf("task.abort reason = %q, want pause_expired", abort.Reason)
	}
	r.OnTaskAssign(ctx, assignOf("task-1"))
	sender.waitSent(t, "task.failed not_claimed", failed("task-1"))
	select {
	case req := <-eng.started:
		t.Fatalf("an aborted claim started a download: %+v", req)
	default:
	}
	if err := r.Claim(ctx, "task-2"); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 5*time.Second, "the second claim to time out", func() bool {
		mu.Lock()
		defer mu.Unlock()
		for _, got := range released {
			if got == "task-2:"+protocol.ReleasedClaimTimeout {
				return true
			}
		}
		return false
	})
	mu.Lock()
	defer mu.Unlock()
	if len(released) != 1 || released[0] != "task-2:"+protocol.ReleasedClaimTimeout {
		t.Fatalf("released = %v, want only task-2 claim_timeout", released)
	}
}

func TestRunnerCancelDeletesADownloadLeftByAKilledProcess(t *testing.T) {
	baseDir := t.TempDir()
	for _, id := range []string{"task-1", "task-2"} {
		dir := filepath.Join(baseDir, id)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "movie.mkv"), []byte(id), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	sender := &recordingSender{}
	r := New(Config{DownloadDir: baseDir}, newPausableEngine(), &fakeUploader{})
	r.SetSender(sender)
	r.OnTaskCancel(context.Background(), protocol.TaskControl{Type: protocol.TypeTaskCancel, DownloadID: "task-1", Reason: "user"})
	if _, err := os.Stat(filepath.Join(baseDir, "task-1")); !os.IsNotExist(err) {
		t.Fatalf("the canceled download's directory is still there: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(baseDir, "task-2", "movie.mkv")); err != nil || string(data) != "task-2" {
		t.Fatalf("the other download's file = %q err=%v, want unchanged", data, err)
	}
	if got := sender.sent(); len(got) != 0 {
		t.Fatalf("sent %+v, want nothing", got)
	}
}

func TestCancelLeavesAPendingClaimForTheInstanceToAnswer(t *testing.T) {
	baseDir := t.TempDir()
	dir := filepath.Join(baseDir, "task-1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "movie.mkv"), []byte("claimed"), 0o644); err != nil {
		t.Fatal(err)
	}
	sender := &recordingSender{}
	var mu sync.Mutex
	var released []string
	r := New(Config{
		DownloadDir:  baseDir,
		ClaimsOnly:   true,
		ClaimTimeout: time.Minute,
		OnReleased: func(downloadID, reason string) {
			mu.Lock()
			released = append(released, downloadID+":"+reason)
			mu.Unlock()
		},
	}, newPausableEngine(), &fakeUploader{})
	r.SetSender(sender)
	ctx := context.Background()
	if err := r.Claim(ctx, "task-1"); err != nil {
		t.Fatal(err)
	}
	sender.waitSent(t, "task.claim", control(protocol.TypeTaskClaim, "task-1"))
	r.OnTaskCancel(ctx, protocol.TaskControl{Type: protocol.TypeTaskCancel, DownloadID: "task-1", Reason: "canceled"})
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the canceled download's directory is still there: %v", err)
	}
	sent := sender.sent()
	if len(sent) != 1 || !control(protocol.TypeTaskClaim, "task-1")(sent[0]) {
		t.Fatalf("sent %+v, want only task.claim", sent)
	}
	r.OnTaskRefused(ctx, protocol.TaskControl{Type: protocol.TypeTaskRefused, DownloadID: "task-1", Reason: "canceled"})
	mu.Lock()
	defer mu.Unlock()
	if len(released) != 1 || released[0] != "task-1:"+protocol.ReleasedRefused {
		t.Fatalf("released = %v, want task-1 released as refused once", released)
	}
}

func TestAbortWhileAPausedDownloadResumesEndsIt(t *testing.T) {
	const attempts = 60
	for _, claimsOnly := range []bool{false, true} {
		name := "not_claims_only"
		if claimsOnly {
			name = "claims_only"
		}
		t.Run(name, func(t *testing.T) {
			for i := 0; i < attempts; i++ {
				runAbortResumeAttempt(t, claimsOnly, i)
			}
		})
	}
}

func runAbortResumeAttempt(t *testing.T, claimsOnly bool, i int) {
	t.Helper()
	baseDir := t.TempDir()
	var mu sync.Mutex
	calls := 0
	started := make(chan struct{}, 1)
	eng := newFakeEngine(func(ctx context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
		mu.Lock()
		calls++
		call := calls
		mu.Unlock()
		if !req.Resume {
			if call == 1 {
				if err := os.MkdirAll(req.Dir, 0o755); err != nil {
					return nil, err
				}
				path := filepath.Join(req.Dir, "movie.mkv")
				if err := os.WriteFile(path, []byte("first half "), 0o644); err != nil {
					return nil, err
				}
				cb.OnProgress(engine.Progress{DownloadedBytes: 11, TotalBytes: 22})
				started <- struct{}{}
				<-ctx.Done()
				return nil, ctx.Err()
			}
			if err := os.MkdirAll(req.Dir, 0o755); err != nil {
				return nil, err
			}
			path := filepath.Join(req.Dir, "movie.mkv")
			if err := os.WriteFile(path, []byte("new"), 0o644); err != nil {
				return nil, err
			}
			return &engine.DownloadResult{TotalBytes: 3, Files: []engine.DownloadedFile{{Path: path, SizeBytes: 3}}}, nil
		}
		<-ctx.Done()
		return nil, ctx.Err()
	})
	sender := &recordingSender{}
	r := New(Config{
		DownloadDir:  baseDir,
		ClaimsOnly:   claimsOnly,
		ClaimTimeout: time.Minute,
	}, eng, &fakeUploader{res: &uploader.UploadResult{UploadID: "up-1", TotalBytes: 3}})
	r.SetSender(sender)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if claimsOnly {
		if err := r.Claim(ctx, "task-1"); err != nil {
			t.Fatal(err)
		}
		sender.waitSent(t, "setup task.claim", control(protocol.TypeTaskClaim, "task-1"))
	}
	r.OnTaskAssign(ctx, assignOf("task-1"))
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("the setup download did not start")
	}
	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "task-1"})
	sender.waitSent(t, "task.paused", control(protocol.TypeTaskPaused, "task-1"))
	if claimsOnly {
		if err := r.Claim(ctx, "task-1"); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		r.OnTaskAssign(ctx, assignOf("task-1"))
	}()
	go func() {
		defer wg.Done()
		r.Abort("task-1", "pause_expired")
	}()
	wg.Wait()
	eng.mu.Lock()
	releases := append([]release(nil), (*eng.releases)...)
	eng.mu.Unlock()
	for _, got := range releases {
		if got.sourceType == "" {
			t.Fatalf("iteration %d: Abort did not find the download active or paused: released %+v", i, got)
		}
	}
	cancel()
	r.Wait()

	if _, err := os.Stat(filepath.Join(baseDir, "task-1")); !os.IsNotExist(err) {
		t.Fatalf("iteration %d: the directory is still there: %v", i, err)
	}
	aborts := 0
	for _, msg := range sender.sent() {
		if c, ok := msg.(protocol.TaskControl); ok && c.Type == protocol.TypeTaskAbort && c.DownloadID == "task-1" {
			if c.Reason != "pause_expired" {
				t.Fatalf("iteration %d: task.abort reason = %q, want pause_expired", i, c.Reason)
			}
			aborts++
		}
		if f, ok := msg.(protocol.TaskFailed); ok && f.DownloadID == "task-1" {
			if !claimsOnly || f.Reason != protocol.FailedNotClaimed {
				t.Fatalf("iteration %d: task.failed = %+v", i, f)
			}
		}
	}
	if aborts != 1 {
		t.Fatalf("iteration %d: task.abort frames = %d, want 1", i, aborts)
	}
	r.mu.Lock()
	active := len(r.active)
	paused := len(r.paused)
	r.mu.Unlock()
	if active != 0 || paused != 0 {
		t.Fatalf("iteration %d: active=%d paused=%d, want none", i, active, paused)
	}
}

type assignDuringReleaseEngine struct {
	fakeEngine
	mu          sync.Mutex
	calls       int
	runner      *Runner
	releaseOnce sync.Once
	released    chan struct{}
	started     chan engine.DownloadRequest
}

func (e *assignDuringReleaseEngine) Download(ctx context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
	e.mu.Lock()
	e.calls++
	call := e.calls
	e.mu.Unlock()
	e.started <- req
	if call == 1 {
		if err := os.MkdirAll(req.Dir, 0o755); err != nil {
			return nil, err
		}
		path := filepath.Join(req.Dir, "movie.mkv")
		if err := os.WriteFile(path, []byte("first half "), 0o644); err != nil {
			return nil, err
		}
		cb.OnProgress(engine.Progress{DownloadedBytes: 11, TotalBytes: 22})
		<-ctx.Done()
		return nil, ctx.Err()
	}
	<-e.released
	path := filepath.Join(req.Dir, "movie.mkv")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	_ = f.Close()
	return &engine.DownloadResult{TotalBytes: 3, Files: []engine.DownloadedFile{{Path: path, SizeBytes: 3}}}, nil
}

func (e *assignDuringReleaseEngine) Release(_, downloadID, dir string, _ bool) {
	e.releaseOnce.Do(func() {
		e.runner.OnTaskAssign(context.Background(), assignOf(downloadID))
		_ = os.RemoveAll(dir)
		close(e.released)
	})
	_ = os.RemoveAll(dir)
}

func TestAbortOfAPausedTaskDropsItsClaimBeforeDeletingItsData(t *testing.T) {
	baseDir := t.TempDir()
	eng := &assignDuringReleaseEngine{
		fakeEngine: newFakeEngine(nil),
		released:   make(chan struct{}),
		started:    make(chan engine.DownloadRequest, 2),
	}
	sender := &recordingSender{}
	r := New(Config{
		DownloadDir:  baseDir,
		ClaimsOnly:   true,
		ClaimTimeout: time.Minute,
	}, eng, &fakeUploader{res: &uploader.UploadResult{UploadID: "up-1", TotalBytes: 3}})
	eng.runner = r
	r.SetSender(sender)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if err := r.Claim(ctx, "task-1"); err != nil {
		t.Fatal(err)
	}
	r.OnTaskAssign(ctx, assignOf("task-1"))
	select {
	case req := <-eng.started:
		if req.Resume {
			t.Fatalf("the setup download resumed: %+v", req)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the setup download did not start")
	}
	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "task-1"})
	sender.waitSent(t, "task.paused", control(protocol.TypeTaskPaused, "task-1"))
	if err := r.Claim(ctx, "task-1"); err != nil {
		t.Fatal(err)
	}
	if !r.Abort("task-1", "pause_expired") {
		t.Fatal("Abort of a paused download = false, want true")
	}
	cancel()
	r.Wait()

	if _, err := os.Stat(filepath.Join(baseDir, "task-1")); !os.IsNotExist(err) {
		t.Fatalf("the aborted download's directory is still there: %v", err)
	}
	select {
	case req := <-eng.started:
		t.Fatalf("an assign during the abort started a download: %+v", req)
	default:
	}
	aborts := 0
	refused := false
	for _, msg := range sender.sent() {
		if c, ok := msg.(protocol.TaskControl); ok && c.Type == protocol.TypeTaskAbort && c.DownloadID == "task-1" {
			if c.Reason != "pause_expired" {
				t.Fatalf("task.abort reason = %q, want pause_expired", c.Reason)
			}
			aborts++
		}
		if f, ok := msg.(protocol.TaskFailed); ok && f.DownloadID == "task-1" {
			if f.Reason != protocol.FailedNotClaimed || f.Code != protocol.FailureCodeNotClaimed {
				t.Fatalf("task.failed = %+v, want not_claimed", f)
			}
			refused = true
		}
	}
	if aborts != 1 {
		t.Fatalf("task.abort frames = %d, want 1", aborts)
	}
	if !refused {
		t.Fatal("the assign during the abort was not refused as not claimed")
	}
}
