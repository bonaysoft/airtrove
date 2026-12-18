package runner

import (
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

type recordingSender struct {
	mu   sync.Mutex
	msgs []any
}

func (s *recordingSender) SendJSON(_ context.Context, msg any) error {
	s.mu.Lock()
	s.msgs = append(s.msgs, msg)
	s.mu.Unlock()
	return nil
}

type release struct {
	sourceType string
	downloadID string
	archived   bool
	paused     bool
}

type fakeEngine struct {
	fn       func(ctx context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error)
	mu       *sync.Mutex
	releases *[]release
}

func newFakeEngine(fn func(ctx context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error)) fakeEngine {
	return fakeEngine{fn: fn, mu: &sync.Mutex{}, releases: &[]release{}}
}

func (f fakeEngine) Release(sourceType, downloadID, dir string, archived bool) {
	f.mu.Lock()
	*f.releases = append(*f.releases, release{sourceType: sourceType, downloadID: downloadID, archived: archived})
	f.mu.Unlock()
	_ = os.RemoveAll(dir)
}

func (f fakeEngine) Pause(sourceType, downloadID, _ string) {
	f.mu.Lock()
	*f.releases = append(*f.releases, release{sourceType: sourceType, downloadID: downloadID, paused: true})
	f.mu.Unlock()
}

func (f fakeEngine) released() map[string]release {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]release{}
	for _, r := range *f.releases {
		out[r.downloadID] = r
	}
	return out
}

func (f fakeEngine) Download(ctx context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
	return f.fn(ctx, req, cb)
}

type fakeUploader struct {
	mu           sync.Mutex
	challenge    *protocol.UploadChallenge
	challengeURL string
	ticket       string
	manifest     []protocol.ManifestFile
	reqs         []uploader.UploadRequest
	res          *uploader.UploadResult
	err          error
}

func (f *fakeUploader) OpenUploadChallenge(_ context.Context, challengeURL, _ string) (*protocol.UploadChallenge, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.challengeURL = challengeURL
	return f.challenge, nil
}

func (f *fakeUploader) SubmitManifest(_ context.Context, _, _, ticket string, files []protocol.ManifestFile) ([]protocol.ManifestEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.manifest = files
	f.ticket = ticket
	var entries []protocol.ManifestEntry
	for _, file := range files {
		if strings.HasSuffix(file.Path, ".mkv") {
			entries = append(entries, protocol.ManifestEntry{SourcePath: file.Path, Upload: protocol.UploadSession{TotalBytes: file.SizeBytes}})
		}
	}
	return entries, nil
}

func (f *fakeUploader) Transfer(_ context.Context, req uploader.UploadRequest, _ *protocol.UploadSession) (*uploader.UploadResult, error) {
	f.mu.Lock()
	f.reqs = append(f.reqs, req)
	f.mu.Unlock()
	if req.OnProgress != nil {
		req.OnProgress(100, 100, 50)
	}
	return f.res, f.err
}

func TestRunnerFullTaskFlowDownloadReportUploadAndCleanup(t *testing.T) {
	baseDir := t.TempDir()
	sender := &recordingSender{}
	up := &fakeUploader{
		res: &uploader.UploadResult{
			UploadID:   "up-1",
			ObjectKey:  "movies/Fight Club (1999).mkv",
			ResultETag: `"etag-final"`,
			TotalBytes: 100,
		},
	}

	eng := newFakeEngine(
		func(_ context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
			if err := os.MkdirAll(req.Dir, 0o755); err != nil {
				return nil, err
			}
			moviePath := filepath.Join(req.Dir, "Fight.Club.1999.1080p.mkv")
			junkPath := filepath.Join(req.Dir, "README.txt")
			_ = os.WriteFile(moviePath, []byte("movie"), 0o644)
			_ = os.WriteFile(junkPath, []byte("junk"), 0o644)

			cb.OnMetadata(engine.Metadata{InfoHash: "abc123", TotalBytes: 100, Name: "Fight.Club.1999"})
			cb.OnProgress(engine.Progress{DownloadedBytes: 100, TotalBytes: 100, DownloadBps: 500})
			return &engine.DownloadResult{
				InfoHash:   "abc123",
				TotalBytes: 100,
				Files: []engine.DownloadedFile{
					{Path: junkPath, SizeBytes: 4},
					{Path: moviePath, SizeBytes: 100},
				},
			}, nil
		},
	)

	r := New(Config{
		DownloadDir: baseDir,
	}, eng, up)
	r.SetSender(sender)

	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-1",
		StorageID:     "st-1",
		UploadToken:   "upl_abc",
		ManifestURL:   "https://app.test/api/downloads/task-1/manifest",
		UploadBaseURL: "https://app.test/api/downloads/task-1/uploads",
		Resource: protocol.TaskResource{
			SourceType: protocol.SourceTypeMagnet,
			URI:        "magnet:?xt=urn:btih:abc123",
		},
	})
	r.Wait()

	if len(up.reqs) != 1 {
		t.Fatalf("expected 1 upload request, got %d", len(up.reqs))
	}
	if len(up.manifest) != 2 || up.manifest[0].Path != "README.txt" || up.manifest[1].Path != "Fight.Club.1999.1080p.mkv" {
		t.Fatalf("every downloaded file must be reported by its path in the task, got %+v", up.manifest)
	}
	if filepath.Base(up.reqs[0].FilePath) != "Fight.Club.1999.1080p.mkv" {
		t.Fatalf("expected the archived file to be uploaded, got %q", up.reqs[0].FilePath)
	}
	if _, err := os.Stat(filepath.Join(baseDir, "task-1")); !os.IsNotExist(err) {
		t.Fatalf("expected task temp dir to be cleaned up, stat err = %v", err)
	}
	if got := eng.released()["task-1"]; got != (release{sourceType: protocol.SourceTypeMagnet, downloadID: "task-1", archived: true}) {
		t.Fatalf("expected the archived task to be released as archived, got %+v", got)
	}

	var sawMetadata, sawDownloadProgress, sawUploadProgress bool
	for _, m := range sender.msgs {
		switch v := m.(type) {
		case protocol.TaskMetadata:
			if v.InfoHash == "abc123" && v.TotalBytes == 100 {
				sawMetadata = true
			}
		case protocol.TaskProgress:
			if v.Stage == protocol.StageDownloading {
				sawDownloadProgress = true
			}
			if v.Stage == protocol.StageUploading {
				sawUploadProgress = true
			}
		}
	}
	if !sawMetadata || !sawDownloadProgress || !sawUploadProgress {
		t.Fatalf("missing expected hub messages: metadata=%v dlProgress=%v upProgress=%v",
			sawMetadata, sawDownloadProgress, sawUploadProgress)
	}
}

func TestRunnerProvesTheContentOfItsFilesWhenTheInstanceChallengesIt(t *testing.T) {
	baseDir := t.TempDir()
	up := &fakeUploader{
		challenge: &protocol.UploadChallenge{Seed: "0000000000000003", Ticket: "ticket-1"},
		res:       &uploader.UploadResult{UploadID: "up-1", TotalBytes: 11},
	}
	eng := newFakeEngine(
		func(_ context.Context, req engine.DownloadRequest, _ engine.Callbacks) (*engine.DownloadResult, error) {
			if err := os.MkdirAll(req.Dir, 0o755); err != nil {
				return nil, err
			}
			moviePath := filepath.Join(req.Dir, "movie.mkv")
			if err := os.WriteFile(moviePath, []byte("movie-bytes"), 0o644); err != nil {
				return nil, err
			}
			return &engine.DownloadResult{TotalBytes: 11, Files: []engine.DownloadedFile{{Path: moviePath, SizeBytes: 11}}}, nil
		},
	)
	r := New(Config{DownloadDir: baseDir}, eng, up)
	r.SetSender(&recordingSender{})
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-rapid",
		StorageID:     "st-1",
		UploadToken:   "upl_abc",
		ManifestURL:   "https://app.test/api/downloads/task-rapid/manifest",
		ChallengeURL:  "https://app.test/api/downloads/task-rapid/upload-challenges",
		UploadBaseURL: "https://app.test/api/downloads/task-rapid/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc123"},
	})
	r.Wait()

	sum := sha1.Sum([]byte("movie-bytes"))
	want := protocol.ContentHash{
		SHA1:  strings.ToUpper(hex.EncodeToString(sum[:])),
		Proof: base64.StdEncoding.EncodeToString([]byte("ie-bytes")),
	}
	if up.challengeURL != "https://app.test/api/downloads/task-rapid/upload-challenges" || up.ticket != "ticket-1" {
		t.Fatalf("expected the challenge to be opened and its ticket sent, got url=%q ticket=%q", up.challengeURL, up.ticket)
	}
	if len(up.manifest) != 1 || up.manifest[0].ContentHash == nil || *up.manifest[0].ContentHash != want {
		t.Fatalf("expected the file's SHA-1 and the 8 bytes the seed selects, got %+v", up.manifest)
	}
}

// [spec: downloads/tasks/routing/restart-keeps-data]
func TestRunnerResumesATaskWhoseDataANodeRestartLeftOnDisk(t *testing.T) {
	baseDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(baseDir, "task-kept", "Movie"), 0o755); err != nil {
		t.Fatal(err)
	}
	var resumed []bool
	var mu sync.Mutex
	eng := newFakeEngine(func(_ context.Context, req engine.DownloadRequest, _ engine.Callbacks) (*engine.DownloadResult, error) {
		mu.Lock()
		resumed = append(resumed, req.Resume)
		mu.Unlock()
		if err := os.MkdirAll(req.Dir, 0o755); err != nil {
			return nil, err
		}
		path := filepath.Join(req.Dir, "movie.mkv")
		if err := os.WriteFile(path, []byte("movie"), 0o644); err != nil {
			return nil, err
		}
		return &engine.DownloadResult{TotalBytes: 5, Files: []engine.DownloadedFile{{Path: path, SizeBytes: 5}}}, nil
	})
	r := New(Config{DownloadDir: baseDir}, eng, &fakeUploader{res: &uploader.UploadResult{UploadID: "up", TotalBytes: 5}})
	r.SetSender(&recordingSender{})
	for _, id := range []string{"task-kept", "task-new"} {
		r.OnTaskAssign(context.Background(), protocol.TaskAssign{
			Type:          protocol.TypeTaskAssign,
			DownloadID:    id,
			UploadToken:   "upl",
			ManifestURL:   "https://app.test/api/downloads/" + id + "/manifest",
			UploadBaseURL: "https://app.test/api/downloads/" + id + "/uploads",
			Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
		})
		r.Wait()
	}
	if len(resumed) != 2 || !resumed[0] || resumed[1] {
		t.Fatalf("expected only the task with data on disk to resume, got %v", resumed)
	}
}

// [spec: downloads/tasks/routing/restart-keeps-data]
func TestRunnerKeepsTheDataOfATaskTheNodeStopsInTheMiddleOf(t *testing.T) {
	baseDir := t.TempDir()
	started := make(chan struct{})
	eng := newFakeEngine(func(ctx context.Context, req engine.DownloadRequest, _ engine.Callbacks) (*engine.DownloadResult, error) {
		if err := os.MkdirAll(req.Dir, 0o755); err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(req.Dir, "part.mkv"), []byte("half"), 0o644); err != nil {
			return nil, err
		}
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	})
	sender := &recordingSender{}
	r := New(Config{DownloadDir: baseDir}, eng, &fakeUploader{})
	r.SetSender(sender)
	ctx, stop := context.WithCancel(context.Background())
	r.OnTaskAssign(ctx, protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-stopped",
		UploadToken:   "upl",
		ManifestURL:   "https://app.test/api/downloads/task-stopped/manifest",
		UploadBaseURL: "https://app.test/api/downloads/task-stopped/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
	})
	<-started
	stop()
	r.Wait()

	if got := eng.released()["task-stopped"]; !got.paused {
		t.Fatalf("expected the engine to keep the task's data, got %+v", got)
	}
	if _, err := os.Stat(filepath.Join(baseDir, "task-stopped", "part.mkv")); err != nil {
		t.Fatalf("expected the downloaded data to stay on disk: %v", err)
	}
	for _, m := range sender.msgs {
		if failed, ok := m.(protocol.TaskFailed); ok {
			t.Fatalf("a node stopping must not fail its task, got %+v", failed)
		}
	}
}

func TestRunnerHandlesCancelAndAbort(t *testing.T) {
	baseDir := t.TempDir()
	sender := &recordingSender{}
	started := make(chan struct{}, 2)

	eng := newFakeEngine(
		func(ctx context.Context, _ engine.DownloadRequest, _ engine.Callbacks) (*engine.DownloadResult, error) {
			started <- struct{}{}
			<-ctx.Done()
			return nil, ctx.Err()
		},
	)

	r := New(Config{
		DownloadDir: baseDir,
	}, eng, &fakeUploader{})
	r.SetSender(sender)

	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		DownloadID: "task-cancel",
		Resource:   protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: "https://example.com/a.mkv"},
	})
	<-started
	r.OnTaskCancel(context.Background(), protocol.TaskControl{
		Type:       protocol.TypeTaskCancel,
		DownloadID: "task-cancel",
		Reason:     "user canceled",
	})

	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		DownloadID: "task-abort",
		Resource:   protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: "https://example.com/b.mkv"},
	})
	<-started
	r.OnTaskAbort(context.Background(), protocol.TaskControl{
		Type:       protocol.TypeTaskAbort,
		DownloadID: "task-abort",
		Reason:     "policy abort",
	})
	r.Wait()

	var sawCancel, sawAbort bool
	for _, m := range sender.msgs {
		if ctrl, ok := m.(protocol.TaskControl); ok {
			if ctrl.Type == protocol.TypeTaskCancel && ctrl.DownloadID == "task-cancel" {
				sawCancel = true
			}
			if ctrl.Type == protocol.TypeTaskAbort && ctrl.DownloadID == "task-abort" {
				sawAbort = true
			}
		}
	}
	if !sawCancel || !sawAbort {
		t.Fatalf("expected both cancel and abort acknowledgments, got msgs=%+v", sender.msgs)
	}
	released := eng.released()
	for _, id := range []string{"task-cancel", "task-abort"} {
		if got, ok := released[id]; !ok || got.archived {
			t.Fatalf("expected %s to be released unarchived, got %+v (released=%v)", id, got, ok)
		}
	}
}

func TestRunnerScopesItsTasksInTheSharedEngines(t *testing.T) {
	baseDir := t.TempDir()
	var seen engine.DownloadRequest
	eng := newFakeEngine(func(_ context.Context, req engine.DownloadRequest, _ engine.Callbacks) (*engine.DownloadResult, error) {
		seen = req
		return nil, errors.New("source gone")
	})
	r := New(Config{DownloadDir: baseDir, Scope: "app.example_d1"}, eng, &fakeUploader{})
	r.SetSender(&recordingSender{})
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type: protocol.TypeTaskAssign, DownloadID: "task-1",
		Resource: protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: "https://example.com/a"},
	})
	r.Wait()
	if seen.DownloadID != "app.example_d1/task-1" || seen.Dir != filepath.Join(baseDir, "task-1") {
		t.Fatalf("engine request = %+v, want the scoped id in this runner's directory", seen)
	}
	if _, ok := eng.released()["app.example_d1/task-1"]; !ok {
		t.Fatalf("released = %v, want the scoped id", eng.released())
	}
}
