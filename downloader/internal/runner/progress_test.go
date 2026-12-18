package runner

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

type flakySender struct {
	mu   sync.Mutex
	down bool
	msgs []any
}

func (s *flakySender) SendJSON(_ context.Context, msg any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.down {
		return errors.New("websocket not connected")
	}
	s.msgs = append(s.msgs, msg)
	return nil
}

func (s *flakySender) setDown(down bool) {
	s.mu.Lock()
	s.down = down
	s.mu.Unlock()
}

func progressFrames(msgs []any) []protocol.TaskProgress {
	var out []protocol.TaskProgress
	for _, m := range msgs {
		if p, ok := m.(protocol.TaskProgress); ok {
			out = append(out, p)
		}
	}
	return out
}

func runProgressTask(t *testing.T, sender Sender, up DirectUploader, report func(r *Runner, cb engine.Callbacks)) *Runner {
	t.Helper()
	var r *Runner
	eng := newFakeEngine(func(_ context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
		if err := os.MkdirAll(req.Dir, 0o755); err != nil {
			return nil, err
		}
		report(r, cb)
		moviePath := filepath.Join(req.Dir, "movie.mkv")
		_ = os.WriteFile(moviePath, []byte("movie"), 0o644)
		return &engine.DownloadResult{TotalBytes: 100, Files: []engine.DownloadedFile{{Path: moviePath, SizeBytes: 100}}}, nil
	})
	r = New(Config{DownloadDir: t.TempDir()}, eng, up)
	r.SetSender(sender)
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-1",
		ManifestURL:   "https://app.test/api/downloads/task-1/manifest",
		UploadBaseURL: "https://app.test/api/downloads/task-1/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
	})
	r.Wait()
	return r
}

// [spec: downloads/tasks/progress/quiet-progress]
func TestRunnerReportsUnchangedProgressOnce(t *testing.T) {
	sender := &recordingSender{}
	up := &fakeUploader{res: &uploader.UploadResult{}}
	runProgressTask(t, sender, up, func(_ *Runner, cb engine.Callbacks) {
		for range 5 {
			cb.OnProgress(engine.Progress{})
		}
		cb.OnMetadata(engine.Metadata{TotalBytes: 100})
		for range 5 {
			cb.OnProgress(engine.Progress{DownloadedBytes: 10, TotalBytes: 100})
		}
		cb.OnProgress(engine.Progress{DownloadedBytes: 40, TotalBytes: 100, DownloadBps: 30})
		cb.OnProgress(engine.Progress{DownloadedBytes: 40, TotalBytes: 100})
		cb.OnProgress(engine.Progress{DownloadedBytes: 40, TotalBytes: 100})
	})

	var downloading []protocol.TaskProgress
	for _, p := range progressFrames(sender.msgs) {
		if p.Stage == protocol.StageDownloading {
			downloading = append(downloading, p)
		}
	}
	want := []protocol.TaskProgress{
		{DownloadedBytes: 0},
		{DownloadedBytes: 10, TotalBytes: 100},
		{DownloadedBytes: 40, TotalBytes: 100, DownloadBps: 30},
		{DownloadedBytes: 40, TotalBytes: 100},
	}
	if len(downloading) != len(want) {
		t.Fatalf("expected %d download progress frames, one per change, got %d: %+v", len(want), len(downloading), downloading)
	}
	for i, w := range want {
		g := downloading[i]
		if g.DownloadedBytes != w.DownloadedBytes || g.TotalBytes != w.TotalBytes || g.DownloadBps != w.DownloadBps {
			t.Fatalf("frame %d = %+v, want %+v", i, g, w)
		}
	}
}

type repeatingUploader struct{ fakeUploader }

func (f *repeatingUploader) Transfer(_ context.Context, req uploader.UploadRequest, _ *protocol.UploadSession) (*uploader.UploadResult, error) {
	for range 3 {
		req.OnProgress(0, 100, 0)
	}
	req.OnProgress(50, 100, 25)
	req.OnProgress(50, 100, 25)
	return &uploader.UploadResult{}, nil
}

// [spec: downloads/tasks/progress/quiet-progress]
func TestRunnerReportsUnchangedUploadProgressOnce(t *testing.T) {
	sender := &recordingSender{}
	runProgressTask(t, sender, &repeatingUploader{}, func(*Runner, engine.Callbacks) {})

	var uploading []protocol.TaskProgress
	for _, p := range progressFrames(sender.msgs) {
		if p.Stage == protocol.StageUploading {
			uploading = append(uploading, p)
		}
	}
	if len(uploading) != 2 || uploading[0].StorageUploadedBytes != 0 || uploading[1].StorageUploadedBytes != 50 {
		t.Fatalf("expected one upload frame per change, got %+v", uploading)
	}
}

// [spec: downloads/tasks/progress/quiet-progress]
func TestRunnerResendsProgressTheServerMayNotHold(t *testing.T) {
	sender := &flakySender{}
	runProgressTask(t, sender, &fakeUploader{res: &uploader.UploadResult{}}, func(r *Runner, cb engine.Callbacks) {
		sender.setDown(true)
		cb.OnProgress(engine.Progress{DownloadedBytes: 10, TotalBytes: 100})
		sender.setDown(false)
		cb.OnProgress(engine.Progress{DownloadedBytes: 10, TotalBytes: 100})
		cb.OnProgress(engine.Progress{DownloadedBytes: 10, TotalBytes: 100})
		r.OnWelcome(context.Background(), protocol.HubWelcome{})
		cb.OnProgress(engine.Progress{DownloadedBytes: 10, TotalBytes: 100})
	})

	var downloading int
	for _, p := range progressFrames(sender.msgs) {
		if p.Stage == protocol.StageDownloading {
			downloading++
		}
	}
	if downloading != 2 {
		t.Fatalf("expected the frame after a failed send and the frame after a reconnect, got %d frames", downloading)
	}
}
