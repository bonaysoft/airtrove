package sessions_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/hashcache"
	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/poll"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/sessions"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
	"github.com/bonaysoft/airtrove/downloader/internal/wsclient"
)

const sharedDownloadID = "dl-shared"

type fakeHub struct {
	t            *testing.T
	name         string
	downloaderID string
	thumbprint   string
	content      []byte
	refuse       int
	sourceGate   <-chan struct{}
	onSource     func()
	onManifest   func(h *fakeHub)
	reportsURL   string
	permit       protocol.PermitResult
	onAccept     func()
	srv          *httptest.Server

	mu         sync.Mutex
	sessions   int
	open       int
	stored     map[string][]byte
	completed  chan struct{}
	frames     []string
	foreignIDs []string
	recorded   []hubFrame
}

type hubFrame struct {
	Type       string `json:"type"`
	DownloadID string `json:"downloadId"`
	Reason     string `json:"reason"`
}

func newFakeHub(t *testing.T, name, downloaderID string, key *node.Key) *fakeHub {
	t.Helper()
	h := &fakeHub{
		t:            t,
		name:         name,
		downloaderID: downloaderID,
		thumbprint:   key.Thumbprint(),
		content:      bytes.Repeat([]byte(name+" movie bytes\n"), 4096),
		stored:       map[string][]byte{},
		completed:    make(chan struct{}),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/downloaders/joins", h.join)
	mux.HandleFunc("GET /api/downloaders/{id}/session", h.session)
	mux.HandleFunc("GET /source/movie.mkv", h.source)
	mux.HandleFunc("PUT /api/downloads/{id}/manifest", h.manifest)
	mux.HandleFunc("PUT /storage/{key...}", h.storage)
	mux.HandleFunc("PUT /api/downloads/{id}/uploads/{upload}/completion", h.completion)
	h.srv = httptest.NewServer(mux)
	t.Cleanup(h.srv.Close)
	return h
}

func (h *fakeHub) sessionURL() string {
	return "ws" + strings.TrimPrefix(h.srv.URL, "http") + "/api/downloaders/" + h.downloaderID + "/session"
}

func (h *fakeHub) attachment() node.Attachment {
	return node.Attachment{InstanceURL: h.srv.URL, DownloaderID: h.downloaderID, SessionURL: h.sessionURL(), JoinedAt: time.Now().UTC(), Source: node.SourceManual}
}

func (h *fakeHub) join(w http.ResponseWriter, r *http.Request) {
	if proofThumbprint(r.Header.Get("DPoP")) != h.thumbprint {
		http.Error(w, "invalid-node-proof", http.StatusUnauthorized)
		return
	}
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]string{"downloaderId": h.downloaderID, "sessionUrl": h.sessionURL(), "nodeKeyThumbprint": h.thumbprint})
}

func (h *fakeHub) session(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	h.sessions++
	h.mu.Unlock()
	if h.refuse != 0 {
		http.Error(w, "refused", h.refuse)
		return
	}
	if r.PathValue("id") != h.downloaderID || proofThumbprint(r.Header.Get("DPoP")) != h.thumbprint {
		http.Error(w, "invalid-node-proof", http.StatusUnauthorized)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	if h.onAccept != nil {
		h.onAccept()
	}
	defer conn.CloseNow()
	h.mu.Lock()
	h.open++
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		h.open--
		h.mu.Unlock()
	}()
	ctx := r.Context()
	if _, _, err := conn.Read(ctx); err != nil {
		return
	}
	send := func(msg any) {
		data, _ := json.Marshal(msg)
		_ = conn.Write(ctx, websocket.MessageText, data)
	}
	send(protocol.HubWelcome{Type: protocol.TypeHubWelcome, DownloaderID: h.downloaderID, ServerTime: time.Now().UnixMilli()})
	base := h.srv.URL + "/api/downloads/" + sharedDownloadID
	send(protocol.TaskAssign{
		Type:           protocol.TypeTaskAssign,
		DownloadID:     sharedDownloadID,
		UploadToken:    "upload-token-" + h.name,
		ManifestURL:    base + "/manifest",
		UploadBaseURL:  base + "/uploads",
		HashReportsURL: h.reportsURL,
		Resource:       protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: h.srv.URL + "/source/movie.mkv"},
	})
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if h.record(data) == protocol.TypePermitRequest {
			send(h.permit)
		}
	}
}

func (h *fakeHub) record(data []byte) string {
	if string(data) == "ping" || string(data) == "pong" {
		return ""
	}
	var frame struct {
		Type       string `json:"type"`
		DownloadID string `json:"downloadId"`
	}
	_ = json.Unmarshal(data, &frame)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.frames = append(h.frames, frame.Type)
	if frame.DownloadID != "" && frame.DownloadID != sharedDownloadID {
		h.foreignIDs = append(h.foreignIDs, frame.DownloadID)
	}
	var full hubFrame
	_ = json.Unmarshal(data, &full)
	h.recorded = append(h.recorded, full)
	return frame.Type
}

func (h *fakeHub) sentFrames() []hubFrame {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]hubFrame(nil), h.recorded...)
}

func (h *fakeHub) source(w http.ResponseWriter, r *http.Request) {
	if h.onSource != nil {
		h.onSource()
	}
	if h.sourceGate != nil {
		select {
		case <-h.sourceGate:
		case <-r.Context().Done():
			return
		case <-time.After(10 * time.Second):
			http.Error(w, "the other instance's download never started", http.StatusGatewayTimeout)
			return
		}
	}
	w.Header().Set("Content-Length", fmt.Sprint(len(h.content)))
	_, _ = w.Write(h.content)
}

func (h *fakeHub) manifest(w http.ResponseWriter, r *http.Request) {
	if !h.authorized(r) {
		return
	}
	var req protocol.ManifestRequest
	_ = json.NewDecoder(r.Body).Decode(&req)
	if h.onManifest != nil {
		h.onManifest(h)
	}
	files := make([]protocol.ManifestEntry, 0, len(req.Files))
	for _, f := range req.Files {
		objectKey := h.name + "/" + f.Path
		files = append(files, protocol.ManifestEntry{SourcePath: f.Path, Upload: protocol.UploadSession{
			ID: "up-" + h.name, DownloadID: sharedDownloadID, ObjectKey: objectKey, TotalBytes: f.SizeBytes,
			PartSizeBytes: f.SizeBytes, PartCount: 1, Status: protocol.UploadStatusOpen, UploadMode: protocol.UploadModeMultipart,
			Parts: []protocol.UploadPartGrant{{PartNumber: 1, URL: h.srv.URL + "/storage/" + objectKey, Method: http.MethodPut, ExpiresAt: time.Now().Add(time.Hour).UnixMilli()}},
		}})
	}
	_ = json.NewEncoder(w).Encode(protocol.ManifestResponse{Files: files})
}

func (h *fakeHub) storage(w http.ResponseWriter, r *http.Request) {
	data, _ := io.ReadAll(r.Body)
	h.mu.Lock()
	h.stored[r.PathValue("key")] = data
	h.mu.Unlock()
	w.Header().Set("ETag", `"etag"`)
}

func (h *fakeHub) completion(w http.ResponseWriter, r *http.Request) {
	if !h.authorized(r) {
		return
	}
	_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: r.PathValue("upload"), Status: protocol.UploadStatusCompleted})
	close(h.completed)
}

func (h *fakeHub) authorized(r *http.Request) bool {
	return r.Header.Get("Authorization") == "Bearer upload-token-"+h.name && r.PathValue("id") == sharedDownloadID
}

func (h *fakeHub) storedObjects() map[string][]byte {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make(map[string][]byte, len(h.stored))
	for k, v := range h.stored {
		out[k] = v
	}
	return out
}

func (h *fakeHub) counts() (sessions, open int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.sessions, h.open
}

func proofThumbprint(proof string) string {
	header, _, _ := strings.Cut(proof, ".")
	raw, err := base64.RawURLEncoding.DecodeString(header)
	if err != nil {
		return ""
	}
	var h struct {
		JWK node.PublicJWK `json:"jwk"`
	}
	if json.Unmarshal(raw, &h) != nil {
		return ""
	}
	sum := sha256.Sum256([]byte(`{"crv":"` + h.JWK.Crv + `","kty":"` + h.JWK.Kty + `","x":"` + h.JWK.X + `"}`))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

type nodeUnderTest struct {
	key         *node.Key
	stateDir    string
	downloadDir string
	attachments *node.Attachments
	revoked     chan revocation
}

type revocation struct {
	attachment node.Attachment
	status     int
}

func newNode(t *testing.T) *nodeUnderTest {
	t.Helper()
	stateDir := t.TempDir()
	key, err := node.LoadOrCreateKey(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	return &nodeUnderTest{key: key, stateDir: stateDir, downloadDir: t.TempDir(), attachments: node.OpenAttachments(stateDir), revoked: make(chan revocation, 4)}
}

func (n *nodeUnderTest) run(t *testing.T) *sessions.Manager {
	t.Helper()
	manager, err := sessions.New(sessions.Config{
		Key:           n.key,
		Attachments:   n.attachments,
		DownloadDir:   n.downloadDir,
		ReportsDir:    filepath.Join(n.stateDir, "hash-reports"),
		PartSizeBytes: 8 << 20,
		Engine:        &engine.Router{HTTP: engine.NewHTTP(engine.HTTPConfig{ProgressInterval: 10 * time.Millisecond})},
		Uploader:      uploader.New(uploader.Config{Concurrency: 2, ProgressInterval: 10 * time.Millisecond}),
		AgentVersion:  "test",
		PollInterval:  20 * time.Millisecond,
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		OnRevoked: func(attachment node.Attachment, status int) {
			n.revoked <- revocation{attachment, status}
		},
		Client: func(cfg *wsclient.Config) {
			cfg.InitialBackoff = 10 * time.Millisecond
			cfg.MaxBackoff = 50 * time.Millisecond
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = manager.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("the sessions did not stop")
		}
	})
	return manager
}

func (n *nodeUnderTest) newManager(t *testing.T) *sessions.Manager {
	t.Helper()
	manager, err := sessions.New(sessions.Config{
		Key:           n.key,
		Attachments:   n.attachments,
		DownloadDir:   n.downloadDir,
		ReportsDir:    filepath.Join(n.stateDir, "hash-reports"),
		PartSizeBytes: 8 << 20,
		Engine:        &engine.Router{HTTP: engine.NewHTTP(engine.HTTPConfig{ProgressInterval: 10 * time.Millisecond})},
		Uploader:      uploader.New(uploader.Config{Concurrency: 2, ProgressInterval: 10 * time.Millisecond}),
		AgentVersion:  "test",
		PollInterval:  20 * time.Millisecond,
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		OnRevoked: func(attachment node.Attachment, status int) {
			n.revoked <- revocation{attachment, status}
		},
		Client: func(cfg *wsclient.Config) {
			cfg.InitialBackoff = 10 * time.Millisecond
			cfg.MaxBackoff = 50 * time.Millisecond
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return manager
}

func (n *nodeUnderTest) newManagerWithClient(t *testing.T, tune func(*wsclient.Config)) *sessions.Manager {
	t.Helper()
	manager, err := sessions.New(sessions.Config{
		Key:           n.key,
		Attachments:   n.attachments,
		DownloadDir:   n.downloadDir,
		ReportsDir:    filepath.Join(n.stateDir, "hash-reports"),
		PartSizeBytes: 8 << 20,
		Engine:        &engine.Router{HTTP: engine.NewHTTP(engine.HTTPConfig{ProgressInterval: 10 * time.Millisecond})},
		Uploader:      uploader.New(uploader.Config{Concurrency: 2, ProgressInterval: 10 * time.Millisecond}),
		AgentVersion:  "test",
		PollInterval:  20 * time.Millisecond,
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		OnRevoked: func(attachment node.Attachment, status int) {
			n.revoked <- revocation{attachment, status}
		},
		Client: func(cfg *wsclient.Config) {
			cfg.InitialBackoff = 10 * time.Millisecond
			cfg.MaxBackoff = 50 * time.Millisecond
			if tune != nil {
				tune(cfg)
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return manager
}

func (n *nodeUnderTest) startManager(t *testing.T, manager *sessions.Manager) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = manager.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("the sessions did not stop")
		}
	})
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	poll.Require(t, 10*time.Second, what, cond)
}

func waitClosed(t *testing.T, what string, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting until %s", what)
	}
}

// [spec: downloads/nodes/many-instances]
func TestOneNodeServesTwoInstancesAtOnce(t *testing.T) {
	n := newNode(t)
	hubA := newFakeHub(t, "alpha", "dl-a", n.key)
	hubB := newFakeHub(t, "beta", "dl-b", n.key)

	bothStarted := make(chan struct{})
	var started sync.WaitGroup
	started.Add(2)
	go func() { started.Wait(); close(bothStarted) }()
	var taskDirs sync.Map
	for _, h := range []*fakeHub{hubA, hubB} {
		h.sourceGate = bothStarted
		h.onSource = started.Done
		h.onManifest = func(h *fakeHub) {
			dir := filepath.Join(n.downloadDir, sessions.AttachmentKey(h.srv.URL, h.downloaderID), sharedDownloadID)
			_, err := os.Stat(filepath.Join(dir, "movie.mkv"))
			taskDirs.Store(h.name, err)
		}
	}

	first, err := node.Join(context.Background(), nil, n.key, hubA.srv.URL, "akj_alpha", node.NodeInfo{NodeName: "test"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if err := n.attachments.Save(first); err != nil {
		t.Fatal(err)
	}
	manager := n.run(t)
	waitFor(t, "the first instance's session is open", func() bool { _, open := hubA.counts(); return open == 1 })

	second, err := node.Join(context.Background(), nil, n.key, hubB.srv.URL, "akj_beta", node.NodeInfo{NodeName: "test"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if err := node.OpenAttachments(n.stateDir).Save(second); err != nil {
		t.Fatal(err)
	}

	waitClosed(t, "the first instance's download is archived", hubA.completed)
	waitClosed(t, "the second instance's download is archived", hubB.completed)
	if got := len(manager.Running()); got != 2 {
		t.Fatalf("running sessions = %d, want 2", got)
	}

	for _, h := range []*fakeHub{hubA, hubB} {
		objects := h.storedObjects()
		if len(objects) != 1 || !bytes.Equal(objects[h.name+"/movie.mkv"], h.content) {
			t.Errorf("%s storage = %d objects, want only its own file with its own bytes", h.name, len(objects))
		}
		if err, _ := taskDirs.Load(h.name); err != nil {
			t.Errorf("%s task was not in its attachment's working directory: %v", h.name, err)
		}
		h.mu.Lock()
		if len(h.foreignIDs) > 0 {
			t.Errorf("%s received frames for other downloads: %v", h.name, h.foreignIDs)
		}
		h.mu.Unlock()
		if sessions, _ := h.counts(); sessions != 1 {
			t.Errorf("%s sessions = %d, want one that stayed open", h.name, sessions)
		}
	}
	waitFor(t, "both task directories are cleaned", func() bool {
		for _, h := range []*fakeHub{hubA, hubB} {
			if _, err := os.Stat(filepath.Join(n.downloadDir, sessions.AttachmentKey(h.srv.URL, h.downloaderID), sharedDownloadID)); err == nil {
				return false
			}
		}
		return true
	})
}

func TestRefusedAttachmentIsDroppedAndReported(t *testing.T) {
	n := newNode(t)
	refused := newFakeHub(t, "refused", "dl-r", n.key)
	refused.refuse = http.StatusForbidden
	kept := newFakeHub(t, "kept", "dl-k", n.key)
	for _, h := range []*fakeHub{refused, kept} {
		if err := n.attachments.Save(h.attachment()); err != nil {
			t.Fatal(err)
		}
	}
	manager := n.run(t)

	select {
	case got := <-n.revoked:
		if got.status != http.StatusForbidden || got.attachment.DownloaderID != "dl-r" {
			t.Fatalf("revoked = %+v", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the refused attachment was not reported")
	}
	waitFor(t, "the refused attachment is dropped", func() bool {
		_, ok, _ := n.attachments.ForInstance(refused.srv.URL)
		return !ok
	})
	if _, ok, _ := n.attachments.ForInstance(kept.srv.URL); !ok {
		t.Fatal("the other instance's attachment was dropped too")
	}
	waitClosed(t, "the other instance's download is archived", kept.completed)
	refusedSession := sessions.AttachmentKey(refused.srv.URL, refused.downloaderID)
	waitFor(t, "the refused session has stopped", func() bool {
		return !slices.Contains(manager.Running(), refusedSession)
	})
	if sessions, _ := refused.counts(); sessions != 1 {
		t.Fatalf("refused instance saw %d session requests, want 1 (no retry)", sessions)
	}
	select {
	case got := <-n.revoked:
		t.Fatalf("reported twice: %+v", got)
	default:
	}
}

// [spec: downloads/hash-cache/reporting/reported]
func TestANodeReportsWhatItReadWithAPermitOfTheInstance(t *testing.T) {
	n := newNode(t)
	type sent struct{ path, authorization, thumbprint string }
	reported := make(chan sent, 4)
	cache := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "3600")
		w.WriteHeader(http.StatusTooManyRequests)
		reported <- sent{r.URL.Path, r.Header.Get("Authorization"), proofThumbprint(r.Header.Get("DPoP"))}
	}))
	defer cache.Close()
	h := newFakeHub(t, "reports", "dl-h", n.key)
	h.reportsURL = cache.URL + "/reports"
	h.permit = protocol.PermitResult{Type: protocol.TypePermitResult, Permit: "signed.by.instance", ExpiresIn: 3600}
	if err := n.attachments.Save(h.attachment()); err != nil {
		t.Fatal(err)
	}
	manager := n.run(t)
	want := sent{"/reports/" + hashcache.ReportID(sharedDownloadID, "movie.mkv"), "DPoP signed.by.instance", n.key.Thumbprint()}
	select {
	case got := <-reported:
		if got != want {
			t.Fatalf("reported %+v, want %+v", got, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("nothing was reported")
	}

	kept := filepath.Join(n.stateDir, "hash-reports", sessions.AttachmentKey(h.srv.URL, h.downloaderID))
	if entries, err := os.ReadDir(kept); err != nil || len(entries) != 1 {
		t.Fatalf("%d reports kept, %v", len(entries), err)
	}
	if err := n.attachments.Remove("dl-h"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the reports of a removed instance are dropped", func() bool {
		_, err := os.Stat(kept)
		return os.IsNotExist(err) && len(manager.Running()) == 0
	})
}

func TestRemovedAttachmentStopsItsSession(t *testing.T) {
	n := newNode(t)
	h := newFakeHub(t, "gone", "dl-g", n.key)
	h.sourceGate = make(chan struct{})
	if err := n.attachments.Save(h.attachment()); err != nil {
		t.Fatal(err)
	}
	manager := n.run(t)
	waitFor(t, "the session is open", func() bool { _, open := h.counts(); return open == 1 })

	if err := node.OpenAttachments(n.stateDir).Remove("dl-g"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the session is closed", func() bool { _, open := h.counts(); return open == 0 && len(manager.Running()) == 0 })
}

func TestAttachmentKeyIsAPlainDirectoryName(t *testing.T) {
	for _, tc := range []struct{ instance, id, want string }{
		{"https://airtrove.example", "0190-ab", "airtrove.example_0190-ab"},
		{"http://127.0.0.1:8787/", "d1", "127.0.0.1-8787_d1"},
		{"https://host/sub/path", "../x", "host-sub-path_-x"},
	} {
		if got := sessions.AttachmentKey(tc.instance, tc.id); got != tc.want {
			t.Errorf("AttachmentKey(%q, %q) = %q, want %q", tc.instance, tc.id, got, tc.want)
		}
	}
}

func TestManagerReportsTheNodesDiskAndConcurrencyLimit(t *testing.T) {
	n := newNode(t)
	manager, err := sessions.New(sessions.Config{
		Key:                n.key,
		Attachments:        n.attachments,
		DownloadDir:        n.downloadDir,
		MaxConcurrentTasks: 2,
		Engine:             &engine.Router{},
		Uploader:           uploader.New(uploader.Config{}),
		Logger:             slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if disk, ok := manager.Disk(); !ok || disk.Total <= 0 || disk.Free > disk.Total {
		t.Fatalf("Disk() = %+v, %v, want the disk of the download directory", disk, ok)
	}
	if got := manager.MaxConcurrentTasks(); got != 2 {
		t.Fatalf("MaxConcurrentTasks() = %d, want 2", got)
	}
}

// [spec: downloads/hosted/abort-after-node-killed]
func TestAbortBeforeTheSessionStartsIsHandedToIt(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "held", "dl-h", n.key)
	attachment := hub.attachment()
	attachment.Source = node.SourceCloud
	attachment.AttachmentID = "att-1"
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID))
	for _, id := range []string{"dl-expired", "dl-kept"} {
		if err := os.MkdirAll(filepath.Join(dir, id), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, id, "movie.mkv"), []byte(id), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	manager := n.newManager(t)
	if !manager.Abort("att-1", "dl-expired", "pause_expired") {
		t.Fatal("Abort before the session started = false, want true")
	}
	n.startManager(t, manager)
	waitFor(t, "dl-expired's files are removed", func() bool {
		_, err := os.Stat(filepath.Join(dir, "dl-expired"))
		return os.IsNotExist(err)
	})
	waitFor(t, "the session handled its assign", func() bool {
		for _, f := range hub.sentFrames() {
			if f.Type == protocol.TypeTaskFailed && f.DownloadID == sharedDownloadID {
				return true
			}
		}
		return false
	})
	aborts := 0
	for _, f := range hub.sentFrames() {
		if f.Type == protocol.TypeTaskAbort && f.DownloadID == "dl-expired" {
			if f.Reason != "pause_expired" {
				t.Fatalf("task.abort reason = %q, want pause_expired", f.Reason)
			}
			aborts++
		}
	}
	if aborts != 1 {
		t.Fatalf("task.abort frames for dl-expired = %d, want 1", aborts)
	}
	if _, err := os.Stat(filepath.Join(dir, "dl-kept", "movie.mkv")); err != nil {
		t.Fatalf("dl-kept's file was removed: %v", err)
	}
}

func TestAbortForAnUnknownAttachmentIsNotHeld(t *testing.T) {
	n := newNode(t)
	manager := n.newManager(t)
	if manager.Abort("att-other", "dl-expired", "pause_expired") {
		t.Fatal("Abort for an unknown attachment = true, want false")
	}
	hub := newFakeHub(t, "manual", "dl-m", n.key)
	attachment := hub.attachment()
	attachment.Source = node.SourceManual
	attachment.AttachmentID = "att-manual"
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID), "dl-kept")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "movie.mkv"), []byte("kept"), 0o644); err != nil {
		t.Fatal(err)
	}
	if manager.Abort("att-manual", "dl-kept", "pause_expired") {
		t.Fatal("Abort for a manual attachment = true, want false")
	}
	if _, err := os.Stat(filepath.Join(dir, "movie.mkv")); err != nil {
		t.Fatalf("a manual attachment's file was removed: %v", err)
	}
}

func TestDetachDropsAnAbortHeldForTheAttachment(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "detach-held", "dl-d", n.key)
	attachment := hub.attachment()
	attachment.Source = node.SourceCloud
	attachment.AttachmentID = "att-1"
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	manager := n.newManager(t)
	if !manager.Abort("att-1", "dl-expired", "pause_expired") {
		t.Fatal("Abort before the session started = false, want true")
	}
	if found, err := manager.Detach("att-1"); err != nil || !found {
		t.Fatalf("Detach = %v, %v, want true", found, err)
	}
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	n.startManager(t, manager)
	waitFor(t, "the hub receives the refused unclaimed assign", func() bool {
		for _, f := range hub.sentFrames() {
			if f.Type == protocol.TypeTaskFailed && f.DownloadID == sharedDownloadID {
				return true
			}
		}
		return false
	})
	for _, f := range hub.sentFrames() {
		if f.Type == protocol.TypeTaskAbort {
			t.Fatalf("a detached held abort was delivered: %+v", f)
		}
	}
}

// [spec: downloads/hosted/abort-after-node-killed]
func TestAbortWhileTheSessionStartsReachesTheInstance(t *testing.T) {
	const attempts = 100
	for i := 0; i < attempts; i++ {
		func() {
			n := newNode(t)
			hub := newFakeHub(t, fmt.Sprintf("race-%d", i), "dl-race", n.key)
			accepted := make(chan struct{}, 1)
			hub.onAccept = func() {
				select {
				case accepted <- struct{}{}:
				default:
				}
			}
			attachment := hub.attachment()
			attachment.Source = node.SourceCloud
			attachment.AttachmentID = "att-1"
			if err := n.attachments.Save(attachment); err != nil {
				t.Fatal(err)
			}
			dir := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID), "dl-expired")
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "movie.mkv"), []byte("expired"), 0o644); err != nil {
				t.Fatal(err)
			}
			manager := n.newManagerWithClient(t, func(cfg *wsclient.Config) {
				cfg.Capabilities = make([]string, 1000)
				for j := range cfg.Capabilities {
					cfg.Capabilities[j] = "capability-for-the-hello-race"
				}
			})
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() {
				defer close(done)
				_ = manager.Run(ctx)
			}()
			defer func() { <-done }()
			defer cancel()
			aborted := make(chan bool, 1)
			go func() {
				select {
				case <-accepted:
				case <-ctx.Done():
					aborted <- false
					return
				}
				aborted <- manager.Abort("att-1", "dl-expired", "pause_expired")
			}()
			select {
			case ok := <-aborted:
				if !ok {
					t.Fatalf("iteration %d: Abort = false, want true", i+1)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("iteration %d: Abort was not called", i+1)
			}
			poll.Require(t, 2*time.Second, fmt.Sprintf("iteration %d: the download is removed and the hub has the abort", i+1), func() bool {
				if _, err := os.Stat(dir); !os.IsNotExist(err) {
					return false
				}
				var abort, failed bool
				for _, f := range hub.sentFrames() {
					if f.Type == protocol.TypeTaskAbort && f.DownloadID == "dl-expired" {
						abort = true
					}
					if f.Type == protocol.TypeTaskFailed && f.DownloadID == sharedDownloadID {
						failed = true
					}
				}
				return abort && failed
			})
			aborts := 0
			for _, f := range hub.sentFrames() {
				if f.Type == protocol.TypeTaskAbort && f.DownloadID == "dl-expired" {
					if f.Reason != "pause_expired" {
						t.Fatalf("iteration %d: task.abort reason = %q, want pause_expired", i+1, f.Reason)
					}
					aborts++
				}
			}
			if aborts != 1 {
				t.Fatalf("iteration %d: task.abort frames = %d, want 1", i+1, aborts)
			}
		}()
	}
}
