package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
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

func runTorrentAfterWelcome(t *testing.T, welcome protocol.HubWelcome, detail engine.Detail) []any {
	t.Helper()
	sender := &recordingSender{}
	eng := newFakeEngine(func(_ context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
		if err := os.MkdirAll(req.Dir, 0o755); err != nil {
			return nil, err
		}
		cb.OnProgress(engine.Progress{DownloadedBytes: 40, TotalBytes: 100, DownloadBps: 30})
		cb.OnProgress(engine.Progress{DownloadedBytes: 40, TotalBytes: 100, DownloadBps: 30})
		moviePath := filepath.Join(req.Dir, "movie.mkv")
		_ = os.WriteFile(moviePath, []byte("movie"), 0o644)
		return &engine.DownloadResult{TotalBytes: 100, Files: []engine.DownloadedFile{{Path: moviePath, SizeBytes: 100}}}, nil
	})
	eng.details = map[string]engine.Detail{"task-1": detail}
	r := New(Config{DownloadDir: t.TempDir()}, eng, &fakeUploader{res: &uploader.UploadResult{}})
	r.SetSender(sender)
	r.OnWelcome(context.Background(), welcome)
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-1",
		ManifestURL:   "https://app.test/api/downloads/task-1/manifest",
		UploadBaseURL: "https://app.test/api/downloads/task-1/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
	})
	r.Wait()
	return sender.msgs
}

func (f fakeEngine) setDetail(downloadID string, detail engine.Detail) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.details[downloadID] = detail
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func progressNotifications(msgs []any) []protocol.DownloadProgress {
	var out []protocol.DownloadProgress
	for _, m := range msgs {
		if n, ok := m.(protocol.DownloadProgressNotification); ok {
			out = append(out, n.Params...)
		}
	}
	return out
}

var swarmDetail = engine.Detail{
	InfoHash:    "abc",
	Connections: 7,
	Seeders:     3,
	UploadBytes: 2048,
	Peers:       []engine.PeerDetail{{UploadSpeed: 10}, {UploadSpeed: 5}},
}

// [spec: downloads/tasks/progress/connections-and-seeders-reported]
// [spec: downloads/tasks/progress/previous-instance-served]
func TestNodeReportsProgressInTellStatusShapeToACurrentInstance(t *testing.T) {
	msgs := runTorrentAfterWelcome(t, protocol.HubWelcome{ProtocolVersion: protocol.ProgressNotificationProtocolVersion}, swarmDetail)

	if legacy := progressFrames(msgs); len(legacy) != 0 {
		t.Fatalf("a current instance got task.progress too: %+v", legacy)
	}
	progress := progressNotifications(msgs)
	if len(progress) != 2 {
		t.Fatalf("expected one downloading and one uploading notification, got %+v", progress)
	}
	downloading := progress[0]
	want := protocol.DownloadProgress{
		Gid:             aria2.GID("task-1"),
		Status:          protocol.DownloadProgressStatusActive,
		TotalLength:     "100",
		CompletedLength: "40",
		UploadLength:    "2048",
		DownloadSpeed:   "30",
		UploadSpeed:     "15",
		Connections:     "7",
		NumSeeders:      "3",
		Airtrove: protocol.DownloadProgressAirtrove{
			DownloadID:            "task-1",
			Stage:                 protocol.DownloadProgressAirtroveStageDownloading,
			StorageUploadedLength: "0",
			StorageUploadSpeed:    "0",
		},
	}
	if downloading != want {
		t.Fatalf("downloading = %+v, want %+v", downloading, want)
	}
	uploading := progress[1]
	if uploading.Airtrove.Stage != protocol.DownloadProgressAirtroveStageUploading ||
		uploading.Airtrove.StorageUploadedLength != "100" || uploading.Airtrove.StorageUploadSpeed != "50" {
		t.Fatalf("uploading = %+v", uploading)
	}
	for _, m := range msgs {
		if err := protocol.Validate(protocol.NodeToInstanceFrames, mustJSON(t, m)); err != nil {
			t.Fatalf("%T breaks the schema: %v", m, err)
		}
	}
}

// [spec: downloads/tasks/progress/previous-instance-served]
func TestNodeSendsTaskProgressToAnInstanceOfThePreviousRelease(t *testing.T) {
	msgs := runTorrentAfterWelcome(t, protocol.HubWelcome{}, swarmDetail)

	if notified := progressNotifications(msgs); len(notified) != 0 {
		t.Fatalf("an instance of the previous release got the new notification: %+v", notified)
	}
	legacy := progressFrames(msgs)
	if len(legacy) != 2 {
		t.Fatalf("expected one downloading and one uploading task.progress, got %+v", legacy)
	}
	if legacy[0] != (protocol.TaskProgress{Type: protocol.TypeTaskProgress, DownloadID: "task-1", Stage: protocol.StageDownloading, DownloadedBytes: 40, TotalBytes: 100, DownloadBps: 30}) {
		t.Fatalf("downloading = %+v", legacy[0])
	}
}

// [spec: downloads/tasks/progress/connections-and-seeders-reported]
func TestNodeReportsAChangeInConnectionsAlone(t *testing.T) {
	sender := &recordingSender{}
	var r *Runner
	eng := newFakeEngine(func(_ context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
		if err := os.MkdirAll(req.Dir, 0o755); err != nil {
			return nil, err
		}
		cb.OnProgress(engine.Progress{DownloadedBytes: 40, TotalBytes: 100})
		r.engine.(fakeEngine).setDetail("task-1", engine.Detail{InfoHash: "abc", Connections: 2, Seeders: 1})
		cb.OnProgress(engine.Progress{DownloadedBytes: 40, TotalBytes: 100})
		cb.OnProgress(engine.Progress{DownloadedBytes: 40, TotalBytes: 100})
		moviePath := filepath.Join(req.Dir, "movie.mkv")
		_ = os.WriteFile(moviePath, []byte("movie"), 0o644)
		return &engine.DownloadResult{TotalBytes: 100, Files: []engine.DownloadedFile{{Path: moviePath, SizeBytes: 100}}}, nil
	})
	eng.details = map[string]engine.Detail{}
	r = New(Config{DownloadDir: t.TempDir()}, eng, &fakeUploader{res: &uploader.UploadResult{}})
	r.SetSender(sender)
	r.OnWelcome(context.Background(), protocol.HubWelcome{ProtocolVersion: protocol.ProgressNotificationProtocolVersion})
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-1",
		ManifestURL:   "https://app.test/api/downloads/task-1/manifest",
		UploadBaseURL: "https://app.test/api/downloads/task-1/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
	})
	r.Wait()

	var downloading []protocol.DownloadProgress
	for _, p := range progressNotifications(sender.msgs) {
		if p.Airtrove.Stage == protocol.DownloadProgressAirtroveStageDownloading {
			downloading = append(downloading, p)
		}
	}
	if len(downloading) != 2 || downloading[0].Connections != "0" || downloading[1].Connections != "2" || downloading[1].NumSeeders != "1" {
		t.Fatalf("expected a frame before and after the peers changed, got %+v", downloading)
	}
}

// [spec: downloads/tasks/progress/check-reported]
func TestNodeReportsHowFarItHasReadAFileItProvesBeforeItsUpload(t *testing.T) {
	const size = 1 << 20
	run := func(challenge *protocol.UploadChallenge) []protocol.DownloadProgress {
		sender := &recordingSender{}
		eng := newFakeEngine(func(_ context.Context, req engine.DownloadRequest, _ engine.Callbacks) (*engine.DownloadResult, error) {
			if err := os.MkdirAll(req.Dir, 0o755); err != nil {
				return nil, err
			}
			moviePath := filepath.Join(req.Dir, "movie.mkv")
			if err := os.WriteFile(moviePath, make([]byte, size), 0o644); err != nil {
				return nil, err
			}
			return &engine.DownloadResult{TotalBytes: size, Files: []engine.DownloadedFile{{Path: moviePath, SizeBytes: size}}}, nil
		})
		r := New(Config{DownloadDir: t.TempDir(), ProgressInterval: 1}, eng, &fakeUploader{challenge: challenge, res: &uploader.UploadResult{}})
		r.SetSender(sender)
		r.OnWelcome(context.Background(), protocol.HubWelcome{ProtocolVersion: protocol.ProgressNotificationProtocolVersion})
		r.OnTaskAssign(context.Background(), protocol.TaskAssign{
			Type:               protocol.TypeTaskAssign,
			DownloadID:         "task-1",
			ManifestURL:        "https://app.test/api/downloads/task-1/manifest",
			UploadChallengeURL: "https://app.test/api/downloads/task-1/upload-challenges",
			UploadBaseURL:      "https://app.test/api/downloads/task-1/uploads",
			Resource:           protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
		})
		r.Wait()
		return progressNotifications(sender.msgs)
	}

	for name, challenge := range map[string]*protocol.UploadChallenge{
		"digests": {Algorithms: []string{"gcid"}},
		"seed":    {Seed: "3", Ticket: "ticket-1"},
	} {
		frames := run(challenge)
		if len(frames) < 3 {
			t.Fatalf("%s: expected the start, the reading and the upload, got %+v", name, frames)
		}
		read, upload := frames[:len(frames)-1], frames[len(frames)-1]
		if read[0].Airtrove.CheckedLength != "0" || read[len(read)-1].Airtrove.CheckedLength != "1048576" {
			t.Fatalf("%s: checked from %q to %q", name, read[0].Airtrove.CheckedLength, read[len(read)-1].Airtrove.CheckedLength)
		}
		for _, frame := range read {
			if frame.Airtrove.Stage != protocol.DownloadProgressAirtroveStageDownloading || frame.CompletedLength != "1048576" {
				t.Fatalf("%s: a check reads as %+v", name, frame)
			}
			if err := protocol.Validate(protocol.NodeToInstanceFrames, mustJSON(t, protocol.DownloadProgressNotification{Jsonrpc: "2.0", Method: aria2.OnDownloadProgress, Params: []protocol.DownloadProgress{frame}})); err != nil {
				t.Fatalf("%s breaks the schema: %v", name, err)
			}
		}
		if upload.Airtrove.Stage != protocol.DownloadProgressAirtroveStageUploading || upload.Airtrove.CheckedLength != "" {
			t.Fatalf("%s: the upload still reads as a check: %+v", name, upload)
		}
	}

	for _, frame := range run(nil) {
		if frame.Airtrove.CheckedLength != "" {
			t.Fatalf("a storage that asks for no proof got a check: %+v", frame)
		}
	}
}
