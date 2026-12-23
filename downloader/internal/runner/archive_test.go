package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

const archivePartSize = 64 << 10

var testModTime = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

type archivedUpload struct {
	sourcePath string
	totalBytes int64
	parts      map[int][]byte
	completed  bool
}

func (u *archivedUpload) bytes() []byte {
	numbers := make([]int, 0, len(u.parts))
	for n := range u.parts {
		numbers = append(numbers, n)
	}
	sort.Ints(numbers)
	var out []byte
	for _, n := range numbers {
		out = append(out, u.parts[n]...)
	}
	return out
}

type uploadAPI struct {
	mu                    sync.Mutex
	manifest              []protocol.ManifestFile
	rawManifest           []byte
	uploads               []*archivedUpload
	openAtFirstCompletion int
}

func (a *uploadAPI) handle(base string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		defer a.mu.Unlock()
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl/manifest":
			if r.Header.Get("Authorization") != "Bearer tok" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			a.rawManifest, _ = io.ReadAll(r.Body)
			var req protocol.ManifestRequest
			_ = json.Unmarshal(a.rawManifest, &req)
			a.manifest = req.Files
			kept := make([]protocol.ManifestFile, 0, len(req.Files))
			for _, f := range req.Files {
				if strings.HasSuffix(f.Path, ".mkv") {
					kept = append(kept, f)
				}
			}
			sort.Slice(kept, func(i, j int) bool { return kept[i].Path < kept[j].Path })
			var resp protocol.ManifestResponse
			for _, f := range kept {
				a.uploads = append(a.uploads, &archivedUpload{sourcePath: f.Path, totalBytes: f.SizeBytes, parts: map[int][]byte{}})
				id := len(a.uploads)
				count := int((f.SizeBytes + archivePartSize - 1) / archivePartSize)
				grants := make([]protocol.UploadPartGrant, 0, count)
				for n := 1; n <= count; n++ {
					grants = append(grants, protocol.UploadPartGrant{PartNumber: n, URL: fmt.Sprintf("%s/s3/%d/%d", base, id, n), Method: http.MethodPut})
				}
				resp.Files = append(resp.Files, protocol.ManifestEntry{SourcePath: f.Path, Upload: protocol.UploadSession{
					ID: strconv.Itoa(id), DownloadID: "dl", ObjectKey: "Planned/" + filepath.Base(f.Path), FileName: filepath.Base(f.Path),
					TotalBytes: f.SizeBytes, PartSizeBytes: archivePartSize, PartCount: count, Status: protocol.UploadStatusOpen, Parts: grants,
				}})
			}
			_ = json.NewEncoder(w).Encode(resp)
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3/"):
			var id, n int
			_, _ = fmt.Sscanf(r.URL.Path, "/s3/%d/%d", &id, &n)
			body, _ := io.ReadAll(r.Body)
			a.uploads[id-1].parts[n] = body
			w.Header().Set("ETag", fmt.Sprintf(`"etag-%d-%d"`, id, n))
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/api/downloads/dl/uploads/") && strings.HasSuffix(r.URL.Path, "/completion"):
			id, _ := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/downloads/dl/uploads/"), "/completion"))
			if a.completedCount() == 0 {
				a.openAtFirstCompletion = len(a.uploads) - 1
			}
			a.uploads[id-1].completed = true
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: strconv.Itoa(id), Status: protocol.UploadStatusCompleted, ResultETag: `"done"`})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}
}

func (a *uploadAPI) completedCount() int {
	n := 0
	for _, up := range a.uploads {
		if up.completed {
			n++
		}
	}
	return n
}

func newArchiveRunner(t *testing.T, router *engine.Router) (*Runner, *recordingSender, string) {
	t.Helper()
	baseDir := t.TempDir()
	sender := &recordingSender{}
	r := New(Config{DownloadDir: baseDir, PartSizeBytes: archivePartSize},
		router, uploader.New(uploader.Config{Concurrency: 2, PartSizeBytes: archivePartSize}))
	r.SetSender(sender)
	return r, sender, baseDir
}

func assertNoFailure(t *testing.T, sender *recordingSender) {
	t.Helper()
	for _, m := range sender.msgs {
		if failed, ok := m.(protocol.TaskFailed); ok {
			t.Fatalf("task failed: %s", failed.Error)
		}
	}
}

func lastUploadProgress(sender *recordingSender) protocol.TaskProgress {
	var last protocol.TaskProgress
	for _, m := range sender.msgs {
		if p, ok := m.(protocol.TaskProgress); ok && p.Stage == protocol.StageUploading {
			last = p
		}
	}
	return last
}

func TestRunnerArchivesHTTPDirectLink(t *testing.T) {
	payload := bytes.Repeat([]byte("sintel open movie "), 20_000)
	api := &uploadAPI{}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	defer srv.Close()
	mux.HandleFunc("/media/Sintel.2010.1080p.mkv", func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "", testModTime, bytes.NewReader(payload))
	})
	mux.HandleFunc("/", api.handle(srv.URL))

	r, sender, baseDir := newArchiveRunner(t, &engine.Router{HTTP: engine.NewHTTP(engine.HTTPConfig{})})
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "dl",
		UploadToken:   "tok",
		ManifestURL:   srv.URL + "/api/downloads/dl/manifest",
		UploadBaseURL: srv.URL + "/api/downloads/dl/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: srv.URL + "/media/Sintel.2010.1080p.mkv"},
	})
	r.Wait()

	assertNoFailure(t, sender)
	if len(api.uploads) != 1 {
		t.Fatalf("uploads = %d", len(api.uploads))
	}
	if len(api.manifest) != 1 || api.manifest[0].Path != "Sintel.2010.1080p.mkv" || api.manifest[0].FileIdx != nil ||
		api.manifest[0].SizeBytes != int64(len(payload)) {
		t.Fatalf("manifest = %+v", api.manifest)
	}
	if up := api.uploads[0]; !up.completed || !bytes.Equal(up.bytes(), payload) {
		t.Fatalf("archived upload = %s (completed=%v, %d bytes)", up.sourcePath, up.completed, len(up.bytes()))
	}
	if last := lastUploadProgress(sender); last.StorageUploadedBytes != int64(len(payload)) || last.TotalBytes != int64(len(payload)) {
		t.Fatalf("final upload progress = %+v", last)
	}
	if _, err := os.Stat(filepath.Join(baseDir, "dl")); !os.IsNotExist(err) {
		t.Fatalf("task dir left behind: %v", err)
	}
}

type rangeIgnoringSource struct {
	mu       sync.Mutex
	requests int
}

func (s *rangeIgnoringSource) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.requests
}

func (s *rangeIgnoringSource) serve(payload []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		s.mu.Lock()
		s.requests++
		s.mu.Unlock()
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		_, _ = w.Write(payload)
	}
}

func blockingParts(inner http.HandlerFunc) (http.HandlerFunc, <-chan struct{}, func()) {
	arrived := make(chan struct{})
	release := make(chan struct{})
	var arrivedOnce, releaseOnce sync.Once
	handler := func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3/") {
			first := false
			arrivedOnce.Do(func() {
				first = true
				close(arrived)
			})
			if first {
				select {
				case <-r.Context().Done():
					return
				case <-release:
				}
			}
		}
		inner(w, r)
	}
	return handler, arrived, func() { releaseOnce.Do(func() { close(release) }) }
}

func assertFinishedWebDownloadUploadedOnce(t *testing.T, sender *recordingSender, api *uploadAPI, payload []byte, source *rangeIgnoringSource, before int, baseDir string) {
	t.Helper()
	assertNoFailure(t, sender)
	if got := source.count(); got != 1 {
		t.Fatalf("source requests = %d, want 1", got)
	}
	for _, msg := range sender.sent()[before:] {
		if p, ok := msg.(protocol.TaskProgress); ok && p.Stage == protocol.StageDownloading {
			t.Fatalf("a downloading progress frame after the resume: %+v", p)
		}
	}
	api.mu.Lock()
	completed := 0
	var archived []byte
	for _, up := range api.uploads {
		if up.completed {
			completed++
			archived = up.bytes()
		}
	}
	api.mu.Unlock()
	if completed != 1 || !bytes.Equal(archived, payload) {
		t.Fatalf("completed uploads = %d (bytes %d, want %d)", completed, len(archived), len(payload))
	}
	if _, err := os.Stat(filepath.Join(baseDir, "dl")); !os.IsNotExist(err) {
		t.Fatalf("task dir left behind: %v", err)
	}
}

// [spec: downloads/tasks/pause/finished-not-fetched-again]
func TestRunnerUploadsAFinishedWebDownloadAfterAPauseWithoutFetchingItAgain(t *testing.T) {
	payload := bytes.Repeat([]byte("sintel open movie "), 20_000)
	source := &rangeIgnoringSource{}
	api := &uploadAPI{}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	mux.HandleFunc("/media/Sintel.2010.1080p.mkv", source.serve(payload))
	handler, arrived, release := blockingParts(api.handle(srv.URL))
	t.Cleanup(release)
	mux.HandleFunc("/", handler)

	r, sender, baseDir := newArchiveRunner(t, &engine.Router{HTTP: engine.NewHTTP(engine.HTTPConfig{})})
	assign := protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "dl",
		UploadToken:   "tok",
		ManifestURL:   srv.URL + "/api/downloads/dl/manifest",
		UploadBaseURL: srv.URL + "/api/downloads/dl/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: srv.URL + "/media/Sintel.2010.1080p.mkv"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r.OnTaskAssign(ctx, assign)
	select {
	case <-arrived:
	case <-time.After(5 * time.Second):
		t.Fatal("no upload part request arrived")
	}
	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "dl"})
	sender.waitSent(t, "task.paused", control(protocol.TypeTaskPaused, "dl"))
	before := len(sender.sent())
	r.OnTaskAssign(ctx, assign)
	r.Wait()
	assertFinishedWebDownloadUploadedOnce(t, sender, api, payload, source, before, baseDir)
}

// [spec: downloads/tasks/routing/restart-keeps-data]
func TestRunnerUploadsAFinishedWebDownloadAfterARestartWithoutFetchingItAgain(t *testing.T) {
	payload := bytes.Repeat([]byte("sintel open movie "), 20_000)
	source := &rangeIgnoringSource{}
	api := &uploadAPI{}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	mux.HandleFunc("/media/Sintel.2010.1080p.mkv", source.serve(payload))
	handler, arrived, release := blockingParts(api.handle(srv.URL))
	t.Cleanup(release)
	mux.HandleFunc("/", handler)

	r, sender, baseDir := newArchiveRunner(t, &engine.Router{HTTP: engine.NewHTTP(engine.HTTPConfig{})})
	assign := protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "dl",
		UploadToken:   "tok",
		ManifestURL:   srv.URL + "/api/downloads/dl/manifest",
		UploadBaseURL: srv.URL + "/api/downloads/dl/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: srv.URL + "/media/Sintel.2010.1080p.mkv"},
	}
	ctx, cancel := context.WithCancel(context.Background())
	r.OnTaskAssign(ctx, assign)
	select {
	case <-arrived:
	case <-time.After(5 * time.Second):
		t.Fatal("no upload part request arrived")
	}
	cancel()
	r.Wait()
	before := len(sender.sent())

	restarted := New(Config{DownloadDir: baseDir, PartSizeBytes: archivePartSize},
		&engine.Router{HTTP: engine.NewHTTP(engine.HTTPConfig{})},
		uploader.New(uploader.Config{Concurrency: 2, PartSizeBytes: archivePartSize}))
	restarted.SetSender(sender)
	restarted.OnTaskAssign(context.Background(), assign)
	restarted.Wait()
	assertFinishedWebDownloadUploadedOnce(t, sender, api, payload, source, before, baseDir)
}

func TestRunnerArchivesEveryEpisodeOfASeasonPack(t *testing.T) {
	seedDir := t.TempDir()
	root := filepath.Join(seedDir, "Show.S01.1080p")
	episodes := map[string][]byte{
		"Show.S01E01.1080p.mkv": bytes.Repeat([]byte("episode one "), 15_000),
		"Show.S01E02.1080p.mkv": bytes.Repeat([]byte("episode two "), 12_000),
		"Show.S01E01.nfo":       []byte("junk"),
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, data := range episodes {
		if err := os.WriteFile(filepath.Join(root, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	api := &uploadAPI{}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wantIdx := serveTorrentOf(t, mux, srv.URL, seedDir, root)
	mux.HandleFunc("/", api.handle(srv.URL))
	torrentEngine := newTestTorrentEngine(t)

	r, sender, baseDir := newArchiveRunner(t, &engine.Router{Torrent: torrentEngine})
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "dl",
		UploadToken:   "tok",
		ManifestURL:   srv.URL + "/api/downloads/dl/manifest",
		UploadBaseURL: srv.URL + "/api/downloads/dl/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeTorrentURL, URI: srv.URL + "/pack.torrent"},
	})
	r.Wait()

	assertNoFailure(t, sender)
	if len(api.uploads) != 2 {
		t.Fatalf("expected both episodes archived, got %d uploads", len(api.uploads))
	}
	if api.openAtFirstCompletion != 1 {
		t.Fatalf("every session must be open before the first completes; %d were open", api.openAtFirstCompletion)
	}
	if len(api.manifest) != len(episodes) {
		t.Fatalf("every downloaded file must be reported, got %+v", api.manifest)
	}
	for _, f := range api.manifest {
		name := strings.TrimPrefix(f.Path, "Show.S01.1080p/")
		if name == f.Path || f.FileIdx == nil || *f.FileIdx != wantIdx[name] || f.SizeBytes != int64(len(episodes[name])) {
			t.Fatalf("manifest file = %+v (fileIdx want %d)", f, wantIdx[name])
		}
	}
	var total int64
	for i, ep := range []string{"Show.S01E01.1080p.mkv", "Show.S01E02.1080p.mkv"} {
		up := api.uploads[i]
		if !up.completed || !bytes.Equal(up.bytes(), episodes[ep]) {
			t.Fatalf("%s was not archived intact (completed=%v)", ep, up.completed)
		}
		total += int64(len(episodes[ep]))
	}
	if last := lastUploadProgress(sender); last.StorageUploadedBytes != total || last.TotalBytes != total {
		t.Fatalf("final upload progress = %+v, want %d of %d", last, total, total)
	}
	if _, err := os.Stat(filepath.Join(baseDir, "dl")); !os.IsNotExist(err) {
		t.Fatalf("task dir left behind: %v", err)
	}
}

func serveTorrentOf(t *testing.T, mux *http.ServeMux, base, seedDir, root string) map[string]int {
	t.Helper()
	info := metainfo.Info{PieceLength: 16 << 10}
	if err := info.BuildFromFilePath(root); err != nil {
		t.Fatal(err)
	}
	fileIdx := map[string]int{}
	for i, f := range info.Files {
		fileIdx[strings.Join(f.Path, "/")] = i
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	mi := metainfo.MetaInfo{InfoBytes: infoBytes, UrlList: []string{base + "/seed/"}}
	var torrentFile bytes.Buffer
	if err := mi.Write(&torrentFile); err != nil {
		t.Fatal(err)
	}
	mux.Handle("/seed/", http.StripPrefix("/seed/", http.FileServer(http.Dir(seedDir))))
	mux.HandleFunc("/pack.torrent", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(torrentFile.Bytes()) })
	return fileIdx
}

func newTestTorrentEngine(t *testing.T) *engine.TorrentEngine {
	t.Helper()
	torrentEngine, err := engine.NewTorrent(engine.TorrentConfig{
		DownloadDir:  t.TempDir(),
		PollInterval: 20 * time.Millisecond,
		Configure: func(cfg *torrent.ClientConfig) {
			cfg.NoDHT, cfg.DisableTrackers, cfg.DisablePEX, cfg.DisableIPv6 = true, true, true, true
			cfg.ListenHost = func(string) string { return "127.0.0.1" }
			cfg.ListenPort = 0
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { torrentEngine.Close() })
	return torrentEngine
}
