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

type claimHub struct {
	t            *testing.T
	downloaderID string
	acceptIDs    map[string]bool
	thumbprint   string
	content      []byte
	sourceGate   <-chan struct{}
	onSource     func()
	srv          *httptest.Server

	onAccept func()

	mu       sync.Mutex
	sessions int
	open     int
}

func newClaimHub(t *testing.T, name, downloaderID string, key *node.Key) *claimHub {
	t.Helper()
	h := &claimHub{
		t:            t,
		downloaderID: downloaderID,
		thumbprint:   key.Thumbprint(),
		content:      bytes.Repeat([]byte(name+" movie bytes\n"), 4096),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/downloaders/{id}/session", h.session)
	mux.HandleFunc("GET /source/movie.mkv", h.source)
	h.srv = httptest.NewServer(mux)
	t.Cleanup(h.srv.Close)
	return h
}

func (h *claimHub) sessionURL() string {
	return "ws" + strings.TrimPrefix(h.srv.URL, "http") + "/api/downloaders/" + h.downloaderID + "/session"
}

func (h *claimHub) attachment() node.Attachment {
	return node.Attachment{
		InstanceURL:  h.srv.URL,
		DownloaderID: h.downloaderID,
		SessionURL:   h.sessionURL(),
		JoinedAt:     time.Now().UTC(),
		Source:       node.SourceCloud,
		AttachmentID: "att-1",
	}
}

func (h *claimHub) session(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if (id != h.downloaderID && !h.acceptIDs[id]) || proofThumbprint(r.Header.Get("DPoP")) != h.thumbprint {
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
	h.sessions++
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
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var frame hubFrame
		if json.Unmarshal(data, &frame) != nil || frame.Type != protocol.TypeTaskClaim {
			continue
		}
		send(protocol.TaskAssign{
			Type:          protocol.TypeTaskAssign,
			DownloadID:    frame.DownloadID,
			UploadToken:   "upload-token",
			ManifestURL:   base + "/manifest",
			UploadBaseURL: base + "/uploads",
			Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: h.srv.URL + "/source/movie.mkv"},
		})
	}
}

func (h *claimHub) source(w http.ResponseWriter, r *http.Request) {
	if h.onSource != nil {
		h.onSource()
	}
	if h.sourceGate != nil {
		select {
		case <-h.sourceGate:
		case <-r.Context().Done():
			return
		case <-time.After(10 * time.Second):
			http.Error(w, "the gate never opened", http.StatusGatewayTimeout)
			return
		}
	}
	w.Header().Set("Content-Length", fmt.Sprint(len(h.content)))
	_, _ = w.Write(h.content)
}

func (h *claimHub) counts() (sessions, open int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.sessions, h.open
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

type messageCounter struct {
	mu     sync.Mutex
	counts map[string]int
}

func (c *messageCounter) Enabled(context.Context, slog.Level) bool { return true }

func (c *messageCounter) Handle(_ context.Context, r slog.Record) error {
	c.mu.Lock()
	if c.counts == nil {
		c.counts = map[string]int{}
	}
	c.counts[r.Message]++
	c.mu.Unlock()
	return nil
}

func (c *messageCounter) WithAttrs([]slog.Attr) slog.Handler { return c }
func (c *messageCounter) WithGroup(string) slog.Handler      { return c }

func (c *messageCounter) count(message string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.counts[message]
}

func (n *nodeUnderTest) startManagerWithStop(t *testing.T, manager *sessions.Manager) func() {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = manager.Run(ctx)
	}()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Error("the sessions did not stop")
			}
		})
	}
	t.Cleanup(stop)
	return stop
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	poll.Require(t, 10*time.Second, what, cond)
}

func waitForActiveSession(t *testing.T, logger *messageCounter) {
	t.Helper()
	waitFor(t, "the node's session is active", func() bool {
		return logger.count("session active") >= 1
	})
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

func TestDetachBeforeTheSessionStartsRemovesTheAttachmentsDirectory(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "detach-before-run", "dl-before", n.key)
	attachment := hub.attachment()
	attachment.Source = node.SourceCloud
	attachment.AttachmentID = "att-1"
	other := newFakeHub(t, "other", "dl-other", n.key)
	otherAttachment := other.attachment()
	otherAttachment.Source = node.SourceCloud
	otherAttachment.AttachmentID = "att-2"
	for _, item := range []node.Attachment{attachment, otherAttachment} {
		if err := n.attachments.Save(item); err != nil {
			t.Fatal(err)
		}
	}
	dir := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID))
	otherDir := filepath.Join(n.downloadDir, sessions.AttachmentKey(other.srv.URL, other.downloaderID))
	writeTestFile(t, filepath.Join(dir, "dl-left", "movie.mkv"), "left")
	otherFile := filepath.Join(otherDir, "dl-keep", "movie.mkv")
	writeTestFile(t, otherFile, "keep")

	manager := n.newManager(t)
	if found, err := manager.Detach("att-1"); err != nil || !found {
		t.Fatalf("Detach = %v, %v, want true", found, err)
	}
	n.startManager(t, manager)
	waitFor(t, "the detached attachment's directory is removed", func() bool {
		_, err := os.Stat(dir)
		return os.IsNotExist(err)
	})
	if data, err := os.ReadFile(otherFile); err != nil || string(data) != "keep" {
		t.Fatalf("the other attachment's file = %q, %v, want it kept", data, err)
	}
}

func TestARestartFinishesADetachThatWasCutShort(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "cut-short", "dl-short", n.key)
	attachment := hub.attachment()
	attachment.Source = node.SourceCloud
	attachment.AttachmentID = "att-1"
	other := newFakeHub(t, "cut-short-other", "dl-other", n.key)
	otherAttachment := other.attachment()
	otherAttachment.Source = node.SourceCloud
	otherAttachment.AttachmentID = "att-2"
	for _, item := range []node.Attachment{attachment, otherAttachment} {
		if err := n.attachments.Save(item); err != nil {
			t.Fatal(err)
		}
	}
	dir := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID))
	otherDir := filepath.Join(n.downloadDir, sessions.AttachmentKey(other.srv.URL, other.downloaderID))
	writeTestFile(t, filepath.Join(dir, "dl-left", "movie.mkv"), "left")
	otherFile := filepath.Join(otherDir, "dl-keep", "movie.mkv")
	writeTestFile(t, otherFile, "keep")

	killed := n.newManager(t)
	if found, err := killed.Detach("att-1"); err != nil || !found {
		t.Fatalf("Detach = %v, %v, want true", found, err)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("the killed manager removed the directory itself: %v", err)
	}
	manager := n.newManager(t)
	n.startManager(t, manager)
	waitFor(t, "the restarted manager removes the detached directory", func() bool {
		_, err := os.Stat(dir)
		return os.IsNotExist(err)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	if data, err := os.ReadFile(otherFile); err != nil || string(data) != "keep" {
		t.Fatalf("the other attachment's file = %q, %v, want it kept", data, err)
	}
}

func TestAnInstanceJoinedAgainKeepsItsNewDownloads(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "rejoin", "dl-rejoin", n.key)
	attachment := hub.attachment()
	attachment.Source = node.SourceCloud
	attachment.AttachmentID = "att-1"
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID))
	oldFile := filepath.Join(dir, "dl-old", "movie.mkv")
	writeTestFile(t, oldFile, "old")

	var acceptMu sync.Mutex
	var oldSeenAtAccept []bool
	hub.onAccept = func() {
		_, err := os.Stat(oldFile)
		acceptMu.Lock()
		oldSeenAtAccept = append(oldSeenAtAccept, err == nil)
		acceptMu.Unlock()
	}

	manager := n.newManager(t)
	stop := n.startManagerWithStop(t, manager)
	waitFor(t, "the first session is open", func() bool {
		_, open := hub.counts()
		return open == 1
	})
	if found, err := manager.Detach("att-1"); err != nil || !found {
		t.Fatalf("Detach = %v, %v, want true", found, err)
	}
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the re-joined session is open", func() bool {
		count, open := hub.counts()
		return count >= 2 && open == 1
	})
	acceptMu.Lock()
	if len(oldSeenAtAccept) < 2 || oldSeenAtAccept[1] {
		acceptMu.Unlock()
		t.Fatalf("old files seen when sessions were accepted = %v, want gone before the second", oldSeenAtAccept)
	}
	acceptMu.Unlock()
	if _, err := os.Stat(oldFile); !os.IsNotExist(err) {
		t.Fatalf("the old file is still there: %v", err)
	}
	newFile := filepath.Join(dir, "dl-kept", "movie.mkv")
	writeTestFile(t, newFile, "kept")

	stop()
	restarted := n.newManager(t)
	n.startManager(t, restarted)
	waitFor(t, "the restarted node opens its session", func() bool {
		count, open := hub.counts()
		return count >= 3 && open == 1
	})
	if data, err := os.ReadFile(newFile); err != nil || string(data) != "kept" {
		t.Fatalf("the re-joined attachment's file = %q, %v, want it kept across a restart", data, err)
	}
	if keys, err := n.attachments.Detached(); err != nil || len(keys) != 0 {
		t.Fatalf("detached record = %v, %v, want empty", keys, err)
	}
}

func TestDetachWaitsForTheSessionToEnd(t *testing.T) {
	n := newNode(t)
	hub := newClaimHub(t, "wait", "dl-wait", n.key)
	gate := make(chan struct{})
	t.Cleanup(func() { close(gate) })
	hub.sourceGate = gate
	started := make(chan struct{}, 1)
	hub.onSource = func() {
		select {
		case started <- struct{}{}:
		default:
		}
	}
	attachment := hub.attachment()
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID))
	oldFile := filepath.Join(dir, "dl-old", "movie.mkv")
	writeTestFile(t, oldFile, "old")
	var acceptMu sync.Mutex
	var dirAtAccept []bool
	hub.onAccept = func() {
		_, err := os.Stat(dir)
		acceptMu.Lock()
		dirAtAccept = append(dirAtAccept, err == nil)
		acceptMu.Unlock()
	}

	logger := &messageCounter{}
	manager := n.newManagerWithLogger(t, logger)
	n.startManager(t, manager)
	waitFor(t, "the session is open", func() bool {
		_, open := hub.counts()
		return open == 1
	})
	waitForActiveSession(t, logger)
	if err := manager.Claim(context.Background(), "att-1", "dl-slow"); err != nil {
		t.Fatalf("Claim: %v", err)
	}
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		t.Fatal("the download never started")
	}
	if found, err := manager.Detach("att-1"); err != nil || !found {
		t.Fatalf("Detach = %v, %v, want true", found, err)
	}
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the session is open again", func() bool {
		count, open := hub.counts()
		return count >= 2 && open == 1
	})
	acceptMu.Lock()
	if len(dirAtAccept) < 2 {
		acceptMu.Unlock()
		t.Fatalf("sessions accepted = %v, want two", dirAtAccept)
	}
	if dirAtAccept[1] {
		acceptMu.Unlock()
		t.Fatal("the attachment's directory was still there when the second session was accepted")
	}
	acceptMu.Unlock()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the detached directory came back: %v", err)
	}
}

func TestADamagedDetachRecordDeletesNothing(t *testing.T) {
	n := newNode(t)
	base := t.TempDir()
	n.downloadDir = filepath.Join(base, "downloads")
	if err := os.MkdirAll(n.downloadDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(n.downloadDir, "keep.txt"), "root")
	writeTestFile(t, filepath.Join(n.downloadDir, ".torrent", "keep.txt"), "torrent")
	outside := filepath.Join(base, "outside")
	writeTestFile(t, filepath.Join(outside, "keep.txt"), "outside")
	absolute := filepath.Join(base, "absolute")
	writeTestFile(t, filepath.Join(absolute, "keep.txt"), "absolute")
	hub := newFakeHub(t, "damaged-other", "dl-damaged", n.key)
	if err := n.attachments.Save(hub.attachment()); err != nil {
		t.Fatal(err)
	}
	otherFile := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID), "dl-keep", "movie.mkv")
	writeTestFile(t, otherFile, "other")
	bad := []string{"", ".", "..", "../outside", absolute, "a/b", `a\b`, ".torrent"}
	data, err := json.Marshal(bad)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(n.stateDir, "detached.json"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	manager := n.newManager(t)
	n.startManager(t, manager)
	waitFor(t, "the damaged record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	for _, sentinel := range []string{
		filepath.Join(n.downloadDir, "keep.txt"),
		filepath.Join(n.downloadDir, ".torrent", "keep.txt"),
		filepath.Join(outside, "keep.txt"),
		filepath.Join(absolute, "keep.txt"),
		otherFile,
	} {
		if _, err := os.Stat(sentinel); err != nil {
			t.Fatalf("sentinel %s was removed: %v", sentinel, err)
		}
	}

	other := newNode(t)
	hub2 := newFakeHub(t, "not-json", "dl-not-json", other.key)
	if err := other.attachments.Save(hub2.attachment()); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(other.stateDir, "detached.json"), []byte("not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager2 := other.newManager(t)
	other.startManager(t, manager2)
	waitClosed(t, "the attachment's download is archived", hub2.completed)
}

func TestDetachDoesNotFollowASymlink(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "symlink", "dl-link", n.key)
	attachment := hub.attachment()
	attachment.Source = node.SourceCloud
	attachment.AttachmentID = "att-1"
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	targetFile := filepath.Join(outside, "movie.mkv")
	writeTestFile(t, targetFile, "outside")
	link := filepath.Join(n.downloadDir, sessions.AttachmentKey(hub.srv.URL, hub.downloaderID))
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	manager := n.newManager(t)
	if found, err := manager.Detach("att-1"); err != nil || !found {
		t.Fatalf("Detach = %v, %v, want true", found, err)
	}
	n.startManager(t, manager)
	waitFor(t, "the symlink is removed", func() bool {
		_, err := os.Lstat(link)
		return os.IsNotExist(err)
	})
	if data, err := os.ReadFile(targetFile); err != nil || string(data) != "outside" {
		t.Fatalf("the symlink's target file = %q, %v, want it kept", data, err)
	}
	if keys, err := n.attachments.Detached(); err != nil || len(keys) != 0 {
		t.Fatalf("detached record = %v, %v, want empty", keys, err)
	}
}

func TestDetachKeepsADirectoryAnotherAttachmentUses(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "shared-key", "dl-shared-key", n.key)
	manual := hub.attachment()
	cloud := manual
	cloud.InstanceURL = "https://" + strings.TrimPrefix(hub.srv.URL, "http://")
	cloud.Source = node.SourceCloud
	cloud.AttachmentID = "att-cloud"
	for _, item := range []node.Attachment{manual, cloud} {
		if err := n.attachments.Save(item); err != nil {
			t.Fatal(err)
		}
	}
	key := sessions.AttachmentKey(manual.InstanceURL, manual.DownloaderID)
	if other := sessions.AttachmentKey(cloud.InstanceURL, cloud.DownloaderID); other != key {
		t.Fatalf("AttachmentKey(cloud) = %q, want %q", other, key)
	}
	keptFile := filepath.Join(n.downloadDir, key, "dl-keep", "movie.mkv")
	writeTestFile(t, keptFile, "keep")

	manager := n.newManager(t)
	n.startManager(t, manager)
	waitFor(t, "the cloud session is open", func() bool {
		_, open := hub.counts()
		return open == 1
	})
	if found, err := manager.Detach("att-cloud"); err != nil || !found {
		t.Fatalf("Detach = %v, %v, want true", found, err)
	}
	waitFor(t, "only the manual attachment remains", func() bool {
		items, err := n.attachments.List()
		return err == nil && len(items) == 1 && items[0].Source == node.SourceManual
	})
	waitFor(t, "the manual attachment's session is open", func() bool {
		count, open := hub.counts()
		return count >= 2 && open == 1
	})
	if data, err := os.ReadFile(keptFile); err != nil || string(data) != "keep" {
		t.Fatalf("the shared directory's file = %q, %v, want it kept", data, err)
	}
	if keys, err := n.attachments.Detached(); err != nil || len(keys) != 0 {
		t.Fatalf("detached record = %v, %v, want empty", keys, err)
	}
}

func TestASessionThatCannotStartIsRetriedOnlyAtThePollInterval(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "cannot-start", "dl-cannot", n.key)
	attachment := hub.attachment()
	attachment.SessionURL = ""
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	logger := &messageCounter{}
	manager, err := sessions.New(sessions.Config{
		Key:           n.key,
		Attachments:   n.attachments,
		DownloadDir:   n.downloadDir,
		ReportsDir:    filepath.Join(n.stateDir, "hash-reports"),
		PartSizeBytes: 8 << 20,
		Engine:        &engine.Router{HTTP: engine.NewHTTP(engine.HTTPConfig{ProgressInterval: 10 * time.Millisecond})},
		Uploader:      uploader.New(uploader.Config{Concurrency: 2, ProgressInterval: 10 * time.Millisecond}),
		AgentVersion:  "test",
		PollInterval:  100 * time.Millisecond,
		Logger:        slog.New(logger),
	})
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	n.startManager(t, manager)
	waitFor(t, "the session failed to initialize three times", func() bool {
		return logger.count("failed to initialize wsclient") >= 3
	})
	if elapsed := time.Since(start); elapsed < 150*time.Millisecond {
		t.Fatalf("three attempts took %v, want at least 150ms", elapsed)
	}
}

func TestRefusalRemovesTheAttachmentsDirectory(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		t.Run(fmt.Sprintf("status %d", status), func(t *testing.T) {
			n := newNode(t)
			refusing := newFakeHub(t, "refusing", "dl-r", n.key)
			refusing.refuse = status
			accepted := newFakeHub(t, "accepted", "dl-a", n.key)
			for _, h := range []*fakeHub{refusing, accepted} {
				if err := n.attachments.Save(h.attachment()); err != nil {
					t.Fatal(err)
				}
			}
			refusedDir := filepath.Join(n.downloadDir, sessions.AttachmentKey(refusing.srv.URL, refusing.downloaderID))
			writeTestFile(t, filepath.Join(refusedDir, "dl-left", "movie.mkv"), "left")
			acceptedFile := filepath.Join(n.downloadDir, sessions.AttachmentKey(accepted.srv.URL, accepted.downloaderID), "dl-keep", "movie.mkv")
			writeTestFile(t, acceptedFile, "keep")

			n.run(t)
			select {
			case got := <-n.revoked:
				if got.status != status || got.attachment.DownloaderID != "dl-r" {
					t.Fatalf("revoked = %+v, want dl-r with status %d", got, status)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("the refused attachment was not reported")
			}
			waitFor(t, "the refused attachment's directory is removed", func() bool {
				_, err := os.Lstat(refusedDir)
				return os.IsNotExist(err)
			})
			waitFor(t, "the refused attachment is dropped", func() bool {
				_, ok, _ := n.attachments.ForInstance(refusing.srv.URL)
				return !ok
			})
			waitFor(t, "the detached record is cleared", func() bool {
				keys, err := n.attachments.Detached()
				return err == nil && len(keys) == 0
			})
			if data, err := os.ReadFile(acceptedFile); err != nil || string(data) != "keep" {
				t.Fatalf("the other hub's file = %q, %v, want it kept", data, err)
			}
		})
	}
}

func TestARefusalIsRecordedBeforeTheAttachmentIsDropped(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "before-drop", "dl-before-drop", n.key)
	hub.refuse = http.StatusForbidden
	attachment := hub.attachment()
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	key := sessions.AttachmentKey(attachment.InstanceURL, attachment.DownloaderID)
	dir := filepath.Join(n.downloadDir, key)
	writeTestFile(t, filepath.Join(dir, "dl-left", "movie.mkv"), "left")

	type observed struct {
		listed    bool
		detached  []string
		dirExists bool
		status    int
	}
	seen := make(chan observed, 1)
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
			items, _ := n.attachments.List()
			listed := false
			for _, item := range items {
				if item.DownloaderID == attachment.DownloaderID && item.InstanceURL == attachment.InstanceURL {
					listed = true
				}
			}
			keys, _ := n.attachments.Detached()
			_, err := os.Stat(dir)
			select {
			case seen <- observed{listed: listed, detached: keys, dirExists: err == nil, status: status}:
			default:
			}
		},
		Client: func(cfg *wsclient.Config) {
			cfg.InitialBackoff = 10 * time.Millisecond
			cfg.MaxBackoff = 50 * time.Millisecond
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	n.startManager(t, manager)
	var got observed
	select {
	case got = <-seen:
	case <-time.After(10 * time.Second):
		t.Fatal("OnRevoked was not called")
	}
	if got.listed {
		t.Error("the attachment was still listed when OnRevoked was called")
	}
	if !slices.Contains(got.detached, key) {
		t.Errorf("detached record = %v, want %q recorded before the drop", got.detached, key)
	}
	if !got.dirExists {
		t.Error("the attachment's directory was already removed when OnRevoked was called")
	}
	if got.status != http.StatusForbidden {
		t.Errorf("status = %d, want 403", got.status)
	}
	waitFor(t, "the refused attachment's directory is removed", func() bool {
		_, err := os.Lstat(dir)
		return os.IsNotExist(err)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
}

func TestRefusalKeepsADirectoryAnotherAttachmentUses(t *testing.T) {
	n := newNode(t)
	accepting := newFakeHub(t, "accepting", "dl-shared-key", n.key)
	refusing := newFakeHub(t, "refusing", "dl-refuse", n.key)
	refusing.refuse = http.StatusForbidden
	manual := accepting.attachment()
	cloud := manual
	cloud.InstanceURL = "https://" + strings.TrimPrefix(accepting.srv.URL, "http://")
	cloud.SessionURL = refusing.sessionURL()
	cloud.Source = node.SourceCloud
	cloud.AttachmentID = "att-cloud"
	for _, item := range []node.Attachment{manual, cloud} {
		if err := n.attachments.Save(item); err != nil {
			t.Fatal(err)
		}
	}
	key := sessions.AttachmentKey(manual.InstanceURL, manual.DownloaderID)
	if other := sessions.AttachmentKey(cloud.InstanceURL, cloud.DownloaderID); other != key {
		t.Fatalf("AttachmentKey(cloud) = %q, want %q", other, key)
	}
	keptFile := filepath.Join(n.downloadDir, key, "dl-keep", "movie.mkv")
	writeTestFile(t, keptFile, "keep")

	manager := n.newManager(t)
	n.startManager(t, manager)
	waitFor(t, "only the manual attachment remains", func() bool {
		items, err := n.attachments.List()
		return err == nil && len(items) == 1 && items[0].Source == node.SourceManual
	})
	waitFor(t, "the manual attachment's session is open", func() bool {
		_, open := accepting.counts()
		return open == 1
	})
	if data, err := os.ReadFile(keptFile); err != nil || string(data) != "keep" {
		t.Fatalf("the shared directory's file = %q, %v, want it kept", data, err)
	}
	if keys, err := n.attachments.Detached(); err != nil || len(keys) != 0 {
		t.Fatalf("detached record = %v, %v, want empty", keys, err)
	}
}

// [spec: downloads/nodes/unreachable-keeps-data]
func TestAnUnreachableInstanceDeletesNothing(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(h *fakeHub)
	}{
		{"server error 500", func(h *fakeHub) { h.refuse = http.StatusInternalServerError }},
		{"server error 503", func(h *fakeHub) { h.refuse = http.StatusServiceUnavailable }},
		{"connection refused", func(h *fakeHub) { h.srv.Close() }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			n := newNode(t)
			hub := newFakeHub(t, "unreachable", "dl-unreachable", n.key)
			tc.setup(hub)
			attachment := hub.attachment()
			if err := n.attachments.Save(attachment); err != nil {
				t.Fatal(err)
			}
			key := sessions.AttachmentKey(attachment.InstanceURL, attachment.DownloaderID)
			file := filepath.Join(n.downloadDir, key, "dl-left", "movie.mkv")
			writeTestFile(t, file, "left")

			var mu sync.Mutex
			attempts := 0
			manager := n.newManagerWithClient(t, func(cfg *wsclient.Config) {
				cfg.SleepFn = func(ctx context.Context, d time.Duration) error {
					mu.Lock()
					attempts++
					mu.Unlock()
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-time.After(5 * time.Millisecond):
						return nil
					}
				}
			})
			n.startManager(t, manager)
			waitFor(t, "the node has tried the instance at least three times", func() bool {
				mu.Lock()
				defer mu.Unlock()
				return attempts >= 3
			})
			if data, err := os.ReadFile(file); err != nil || string(data) != "left" {
				t.Fatalf("the attachment's file = %q, %v, want it kept", data, err)
			}
			if _, ok, err := n.attachments.ForInstance(attachment.InstanceURL); err != nil || !ok {
				t.Fatalf("the attachment = %v, %v, want it still listed", ok, err)
			}
			if keys, err := n.attachments.Detached(); err != nil || len(keys) != 0 {
				t.Fatalf("detached record = %v, %v, want empty", keys, err)
			}
			select {
			case got := <-n.revoked:
				t.Fatalf("OnRevoked was called: %+v", got)
			default:
			}
		})
	}
}

func TestRefusalDoesNotFollowASymlink(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "refuse-symlink", "dl-refuse-link", n.key)
	hub.refuse = http.StatusForbidden
	attachment := hub.attachment()
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	targetFile := filepath.Join(outside, "movie.mkv")
	writeTestFile(t, targetFile, "outside")
	link := filepath.Join(n.downloadDir, sessions.AttachmentKey(attachment.InstanceURL, attachment.DownloaderID))
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	n.run(t)
	waitFor(t, "the symlink is removed", func() bool {
		_, err := os.Lstat(link)
		return os.IsNotExist(err)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	if data, err := os.ReadFile(targetFile); err != nil || string(data) != "outside" {
		t.Fatalf("the symlink's target file = %q, %v, want it kept", data, err)
	}
}

func (n *nodeUnderTest) newManagerWithLogger(t *testing.T, logger slog.Handler) *sessions.Manager {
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
		Logger:        slog.New(logger),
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

func addPollTicker(t *testing.T, n *nodeUnderTest) {
	t.Helper()
	if err := n.attachments.Save(node.Attachment{
		InstanceURL:  "https://ticker.example",
		DownloaderID: "tick",
		SessionURL:   "",
		JoinedAt:     time.Now().UTC(),
		Source:       node.SourceManual,
	}); err != nil {
		t.Fatal(err)
	}
}

func claimSessionURL(h *claimHub, downloaderID string) string {
	return "ws" + strings.TrimPrefix(h.srv.URL, "http") + "/api/downloaders/" + downloaderID + "/session"
}

func TestARejoinWhileTheNodeWasDownRemovesTheOldDownloadersDirectory(t *testing.T) {
	n := newNode(t)
	hub := newClaimHub(t, "rejoin-down", "dl-new", n.key)
	old := hub.attachment()
	old.DownloaderID = "dl-old"
	old.SessionURL = claimSessionURL(hub, "dl-old")
	if err := n.attachments.Save(old); err != nil {
		t.Fatal(err)
	}
	if err := n.attachments.Save(hub.attachment()); err != nil {
		t.Fatal(err)
	}
	other := newClaimHub(t, "rejoin-down-other", "dl-other", n.key)
	otherAttachment := other.attachment()
	otherAttachment.AttachmentID = "att-2"
	if err := n.attachments.Save(otherAttachment); err != nil {
		t.Fatal(err)
	}
	oldKey := sessions.AttachmentKey(hub.srv.URL, "dl-old")
	newKey := sessions.AttachmentKey(hub.srv.URL, "dl-new")
	otherKey := sessions.AttachmentKey(other.srv.URL, "dl-other")
	writeTestFile(t, filepath.Join(n.downloadDir, oldKey, "dl-shared", "movie.mkv"), "old shared")
	writeTestFile(t, filepath.Join(n.downloadDir, oldKey, "dl-other", "movie.mkv"), "old other")
	newFile := filepath.Join(n.downloadDir, newKey, "dl-shared", "movie.mkv")
	writeTestFile(t, newFile, "new exact")
	otherFile := filepath.Join(n.downloadDir, otherKey, "dl-shared", "movie.mkv")
	writeTestFile(t, otherFile, "other exact")

	manager := n.newManager(t)
	stop := n.startManagerWithStop(t, manager)
	waitFor(t, "the old downloader's directory is removed", func() bool {
		_, err := os.Lstat(filepath.Join(n.downloadDir, oldKey))
		return os.IsNotExist(err)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	waitFor(t, "both sessions are open", func() bool {
		_, openHub := hub.counts()
		_, openOther := other.counts()
		return openHub == 1 && openOther == 1
	})
	checkFiles := func() {
		t.Helper()
		if data, err := os.ReadFile(newFile); err != nil || string(data) != "new exact" {
			t.Fatalf("the new downloader's file = %q, %v, want its exact bytes", data, err)
		}
		if data, err := os.ReadFile(otherFile); err != nil || string(data) != "other exact" {
			t.Fatalf("the other instance's file = %q, %v, want its exact bytes", data, err)
		}
		if _, err := os.Lstat(filepath.Join(n.downloadDir, oldKey)); !os.IsNotExist(err) {
			t.Fatalf("the old downloader's directory exists: %v", err)
		}
	}
	checkFiles()
	stop()
	restarted := n.newManager(t)
	n.startManager(t, restarted)
	waitFor(t, "the restarted node's sessions are open", func() bool {
		hubSessions, openHub := hub.counts()
		otherSessions, openOther := other.counts()
		return hubSessions >= 2 && openHub == 1 && otherSessions >= 2 && openOther == 1
	})
	checkFiles()
}

func TestARejoinDeletesTheOldDirectoryOnlyOnceItsSessionEnded(t *testing.T) {
	n := newNode(t)
	hub := newClaimHub(t, "rejoin-running", "dl-old", n.key)
	gate := make(chan struct{})
	t.Cleanup(func() { close(gate) })
	hub.sourceGate = gate
	hub.acceptIDs = map[string]bool{"dl-new": true}
	started := make(chan struct{}, 1)
	hub.onSource = func() {
		select {
		case started <- struct{}{}:
		default:
		}
	}
	old := hub.attachment()
	if err := n.attachments.Save(old); err != nil {
		t.Fatal(err)
	}
	addPollTicker(t, n)
	oldKey := sessions.AttachmentKey(hub.srv.URL, "dl-old")
	writeTestFile(t, filepath.Join(n.downloadDir, oldKey, "dl-slow", "movie.mkv"), "old")
	logger := &messageCounter{}
	manager := n.newManagerWithLogger(t, logger)
	n.startManager(t, manager)
	waitFor(t, "the old session is open", func() bool {
		_, open := hub.counts()
		return open == 1
	})
	waitForActiveSession(t, logger)
	if err := manager.Claim(context.Background(), "att-1", "dl-slow"); err != nil {
		t.Fatalf("Claim: %v", err)
	}
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		t.Fatal("the download never started")
	}
	rejoined := hub.attachment()
	rejoined.DownloaderID = "dl-new"
	rejoined.SessionURL = claimSessionURL(hub, "dl-new")
	if err := node.OpenAttachments(n.stateDir).Save(rejoined); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the old directory is removed", func() bool {
		_, err := os.Lstat(filepath.Join(n.downloadDir, oldKey))
		return os.IsNotExist(err)
	})
	waitFor(t, "the new session is open", func() bool {
		count, open := hub.counts()
		return count >= 2 && open == 1
	})
	baseline := logger.count("failed to initialize wsclient")
	waitFor(t, "at least five more polls have passed", func() bool {
		return logger.count("failed to initialize wsclient") >= baseline+5
	})
	if _, err := os.Lstat(filepath.Join(n.downloadDir, oldKey)); !os.IsNotExist(err) {
		t.Fatalf("the old directory came back: %v", err)
	}
}

func TestARejoinThatReturnsTheSameDownloaderKeepsItsDownloads(t *testing.T) {
	n := newNode(t)
	hub := newClaimHub(t, "same-downloader", "dl-same", n.key)
	attachment := hub.attachment()
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	key := sessions.AttachmentKey(attachment.InstanceURL, attachment.DownloaderID)
	file := filepath.Join(n.downloadDir, key, "dl-keep", "movie.mkv")
	writeTestFile(t, file, "kept exact")
	manager := n.newManager(t)
	n.startManager(t, manager)
	waitFor(t, "the first session is open", func() bool {
		_, open := hub.counts()
		return open == 1
	})
	again := attachment
	again.SessionURL = hub.sessionURL() + "?again=1"
	if err := n.attachments.Save(again); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the second session is open", func() bool {
		count, open := hub.counts()
		return count >= 2 && open == 1
	})
	if data, err := os.ReadFile(file); err != nil || string(data) != "kept exact" {
		t.Fatalf("the attachment's file = %q, %v, want its exact bytes", data, err)
	}
	if keys, err := n.attachments.Detached(); err != nil || len(keys) != 0 {
		t.Fatalf("detached record = %v, %v, want empty", keys, err)
	}
	saved, ok, err := n.attachments.ForInstance(attachment.InstanceURL)
	if err != nil || !ok || saved.DownloaderID != "dl-same" || len(saved.Replaced) != 0 {
		t.Fatalf("saved attachment = %+v ok=%v err=%v, want dl-same with no replaced ids", saved, ok, err)
	}
}

func TestAReplacedDirectoryAnotherAttachmentUsesIsKept(t *testing.T) {
	n := newNode(t)
	hub := newClaimHub(t, "replaced-shared", "dl-shared-key", n.key)
	hub.acceptIDs = map[string]bool{"dl-new": true}
	manual := hub.attachment()
	manual.Source = node.SourceManual
	manual.AttachmentID = ""
	cloud := manual
	cloud.InstanceURL = "https://" + strings.TrimPrefix(hub.srv.URL, "http://")
	cloud.Source = node.SourceCloud
	cloud.AttachmentID = "att-cloud"
	for _, item := range []node.Attachment{manual, cloud} {
		if err := n.attachments.Save(item); err != nil {
			t.Fatal(err)
		}
	}
	key := sessions.AttachmentKey(manual.InstanceURL, manual.DownloaderID)
	if other := sessions.AttachmentKey(cloud.InstanceURL, cloud.DownloaderID); other != key {
		t.Fatalf("AttachmentKey(cloud) = %q, want %q", other, key)
	}
	replacement := cloud
	replacement.DownloaderID = "dl-new"
	replacement.SessionURL = claimSessionURL(hub, "dl-new")
	if err := n.attachments.Save(replacement); err != nil {
		t.Fatal(err)
	}
	keptFile := filepath.Join(n.downloadDir, key, "dl-keep", "movie.mkv")
	writeTestFile(t, keptFile, "keep exact")
	manager := n.newManager(t)
	n.startManager(t, manager)
	waitFor(t, "both attachments' sessions are open", func() bool {
		_, open := hub.counts()
		return open == 2
	})
	if data, err := os.ReadFile(keptFile); err != nil || string(data) != "keep exact" {
		t.Fatalf("the shared directory's file = %q, %v, want its exact bytes", data, err)
	}
	if keys, err := n.attachments.Detached(); err != nil || len(keys) != 0 {
		t.Fatalf("detached record = %v, %v, want empty", keys, err)
	}
}

func TestARejoinDoesNotFollowASymlink(t *testing.T) {
	n := newNode(t)
	hub := newClaimHub(t, "rejoin-symlink", "dl-new", n.key)
	old := hub.attachment()
	old.DownloaderID = "dl-old"
	old.SessionURL = claimSessionURL(hub, "dl-old")
	if err := n.attachments.Save(old); err != nil {
		t.Fatal(err)
	}
	if err := n.attachments.Save(hub.attachment()); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	targetFile := filepath.Join(outside, "movie.mkv")
	writeTestFile(t, targetFile, "outside exact")
	link := filepath.Join(n.downloadDir, sessions.AttachmentKey(old.InstanceURL, "dl-old"))
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	manager := n.newManager(t)
	n.startManager(t, manager)
	waitFor(t, "the symlink is removed", func() bool {
		_, err := os.Lstat(link)
		return os.IsNotExist(err)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	if data, err := os.ReadFile(targetFile); err != nil || string(data) != "outside exact" {
		t.Fatalf("the symlink's target file = %q, %v, want its exact bytes", data, err)
	}
}

func TestADamagedReplacedListDeletesNothingElse(t *testing.T) {
	n := newNode(t)
	base := t.TempDir()
	n.downloadDir = filepath.Join(base, "downloads")
	if err := os.MkdirAll(n.downloadDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(n.downloadDir, "keep.txt"), "root")
	writeTestFile(t, filepath.Join(n.downloadDir, ".torrent", "keep.txt"), "torrent")
	outside := filepath.Join(base, "outside")
	writeTestFile(t, filepath.Join(outside, "keep.txt"), "outside")
	hub := newClaimHub(t, "damaged-replaced", "dl-own", n.key)
	attachment := hub.attachment()
	attachment.Replaced = []string{"", ".", "..", "../outside", "/abs", "a/b", "dl-own", "dl-gone"}
	data, err := json.Marshal([]node.Attachment{attachment})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(n.stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(n.stateDir, "attachments.json"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	ownKey := sessions.AttachmentKey(attachment.InstanceURL, "dl-own")
	ownFile := filepath.Join(n.downloadDir, ownKey, "dl-keep", "movie.mkv")
	writeTestFile(t, ownFile, "own")
	goneKey := sessions.AttachmentKey(attachment.InstanceURL, "dl-gone")
	goneDir := filepath.Join(n.downloadDir, goneKey)
	writeTestFile(t, filepath.Join(goneDir, "dl-gone", "movie.mkv"), "gone")
	manager := n.newManager(t)
	n.startManager(t, manager)
	waitFor(t, "the session is open", func() bool {
		_, open := hub.counts()
		return open == 1
	})
	waitFor(t, "the gone downloader's directory is removed", func() bool {
		_, err := os.Lstat(goneDir)
		return os.IsNotExist(err)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	for _, sentinel := range []string{
		filepath.Join(n.downloadDir, "keep.txt"),
		filepath.Join(n.downloadDir, ".torrent", "keep.txt"),
		filepath.Join(outside, "keep.txt"),
		ownFile,
	} {
		if _, err := os.Stat(sentinel); err != nil {
			t.Fatalf("sentinel %s was removed: %v", sentinel, err)
		}
	}
}

func TestADetachRightAfterARejoinRemovesBothDirectories(t *testing.T) {
	n := newNode(t)
	hub := newClaimHub(t, "detach-rejoin", "dl-old", n.key)
	old := hub.attachment()
	if err := n.attachments.Save(old); err != nil {
		t.Fatal(err)
	}
	rejoined := old
	rejoined.DownloaderID = "dl-new"
	rejoined.SessionURL = claimSessionURL(hub, "dl-new")
	if err := n.attachments.Save(rejoined); err != nil {
		t.Fatal(err)
	}
	other := newClaimHub(t, "detach-rejoin-other", "dl-other", n.key)
	otherAttachment := other.attachment()
	otherAttachment.AttachmentID = "att-2"
	if err := n.attachments.Save(otherAttachment); err != nil {
		t.Fatal(err)
	}
	oldKey := sessions.AttachmentKey(hub.srv.URL, "dl-old")
	newKey := sessions.AttachmentKey(hub.srv.URL, "dl-new")
	otherKey := sessions.AttachmentKey(other.srv.URL, "dl-other")
	writeTestFile(t, filepath.Join(n.downloadDir, oldKey, "dl-shared", "movie.mkv"), "old")
	writeTestFile(t, filepath.Join(n.downloadDir, newKey, "dl-shared", "movie.mkv"), "new")
	otherFile := filepath.Join(n.downloadDir, otherKey, "dl-shared", "movie.mkv")
	writeTestFile(t, otherFile, "other exact")
	manager := n.newManager(t)
	if found, err := manager.Detach("att-1"); err != nil || !found {
		t.Fatalf("Detach = %v, %v, want true", found, err)
	}
	fresh := n.newManager(t)
	n.startManager(t, fresh)
	waitFor(t, "both directories are removed", func() bool {
		_, errOld := os.Lstat(filepath.Join(n.downloadDir, oldKey))
		_, errNew := os.Lstat(filepath.Join(n.downloadDir, newKey))
		return os.IsNotExist(errOld) && os.IsNotExist(errNew)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	if data, err := os.ReadFile(otherFile); err != nil || string(data) != "other exact" {
		t.Fatalf("the other attachment's file = %q, %v, want its exact bytes", data, err)
	}
}

func TestARefusalRightAfterARejoinRemovesBothDirectories(t *testing.T) {
	n := newNode(t)
	hub := newFakeHub(t, "refuse-rejoin", "dl-new", n.key)
	hub.refuse = http.StatusForbidden
	old := hub.attachment()
	old.DownloaderID = "dl-old"
	old.SessionURL = "ws" + strings.TrimPrefix(hub.srv.URL, "http") + "/api/downloaders/dl-old/session"
	if err := n.attachments.Save(old); err != nil {
		t.Fatal(err)
	}
	if err := n.attachments.Save(hub.attachment()); err != nil {
		t.Fatal(err)
	}
	oldKey := sessions.AttachmentKey(hub.srv.URL, "dl-old")
	newKey := sessions.AttachmentKey(hub.srv.URL, "dl-new")
	writeTestFile(t, filepath.Join(n.downloadDir, oldKey, "dl-shared", "movie.mkv"), "old")
	writeTestFile(t, filepath.Join(n.downloadDir, newKey, "dl-shared", "movie.mkv"), "new")
	n.run(t)
	waitFor(t, "both directories are removed", func() bool {
		_, errOld := os.Lstat(filepath.Join(n.downloadDir, oldKey))
		_, errNew := os.Lstat(filepath.Join(n.downloadDir, newKey))
		return os.IsNotExist(errOld) && os.IsNotExist(errNew)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	waitFor(t, "the attachment list is empty", func() bool {
		items, err := n.attachments.List()
		return err == nil && len(items) == 0
	})
}

func TestANodeThatReplacedADownloaderStopsWritingItsRecord(t *testing.T) {
	n := newNode(t)
	hub := newClaimHub(t, "quiet-record", "dl-new", n.key)
	old := hub.attachment()
	old.DownloaderID = "dl-old"
	old.SessionURL = claimSessionURL(hub, "dl-old")
	if err := n.attachments.Save(old); err != nil {
		t.Fatal(err)
	}
	if err := n.attachments.Save(hub.attachment()); err != nil {
		t.Fatal(err)
	}
	addPollTicker(t, n)
	oldKey := sessions.AttachmentKey(hub.srv.URL, "dl-old")
	writeTestFile(t, filepath.Join(n.downloadDir, oldKey, "dl-shared", "movie.mkv"), "old")
	logger := &messageCounter{}
	manager := n.newManagerWithLogger(t, logger)
	stop := n.startManagerWithStop(t, manager)
	waitFor(t, "the old directory is removed", func() bool {
		_, err := os.Lstat(filepath.Join(n.downloadDir, oldKey))
		return os.IsNotExist(err)
	})
	waitFor(t, "the detached record is cleared", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	waitFor(t, "the session is open", func() bool {
		_, open := hub.counts()
		return open == 1
	})
	recordPath := filepath.Join(n.stateDir, "detached.json")
	if err := os.Remove(recordPath); err != nil {
		t.Fatal(err)
	}
	baseline := logger.count("failed to initialize wsclient")
	waitFor(t, "at least five polls passed", func() bool {
		return logger.count("failed to initialize wsclient") >= baseline+5
	})
	if _, err := os.Stat(recordPath); !os.IsNotExist(err) {
		t.Fatalf("detached.json was recreated: %v", err)
	}
	if sessionsCount, open := hub.counts(); sessionsCount != 1 || open != 1 {
		t.Fatalf("hub sessions = %d open = %d, want 1 and 1", sessionsCount, open)
	}
	stop()
	restartedLogger := &messageCounter{}
	restarted := n.newManagerWithLogger(t, restartedLogger)
	n.startManager(t, restarted)
	waitFor(t, "the restarted node's session is open", func() bool {
		count, open := hub.counts()
		return count >= 2 && open == 1
	})
	restartedBaseline := restartedLogger.count("failed to initialize wsclient")
	waitFor(t, "at least five polls passed after the restart", func() bool {
		return restartedLogger.count("failed to initialize wsclient") >= restartedBaseline+5
	})
	if _, err := os.Stat(recordPath); !os.IsNotExist(err) {
		t.Fatalf("detached.json was recreated after the restart: %v", err)
	}
	if sessionsCount, open := hub.counts(); sessionsCount != 2 || open != 1 {
		t.Fatalf("hub sessions = %d open = %d, want 2 and 1", sessionsCount, open)
	}
}

func TestARefusalWithAnUnreadableAttachmentListDeletesNothing(t *testing.T) {
	n := newNode(t)
	var mu sync.Mutex
	dials := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		dials++
		mu.Unlock()
		if err := os.WriteFile(filepath.Join(n.stateDir, "attachments.json"), []byte("not json"), 0o644); err != nil {
			t.Errorf("overwrite attachments.json: %v", err)
		}
		http.Error(w, "refused", http.StatusForbidden)
	}))
	defer srv.Close()
	attachment := node.Attachment{
		InstanceURL:  srv.URL,
		DownloaderID: "dl-unreadable",
		SessionURL:   "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/downloaders/dl-unreadable/session",
		JoinedAt:     time.Now().UTC(),
		Source:       node.SourceManual,
	}
	if err := n.attachments.Save(attachment); err != nil {
		t.Fatal(err)
	}
	key := sessions.AttachmentKey(attachment.InstanceURL, attachment.DownloaderID)
	file := filepath.Join(n.downloadDir, key, "dl-left", "movie.mkv")
	writeTestFile(t, file, "left")

	logger := &messageCounter{}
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
		Logger:        slog.New(logger),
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
	n.startManager(t, manager)
	waitFor(t, "the failed drop is logged", func() bool {
		return logger.count("failed to drop the attachment") >= 1
	})
	baseline := logger.count("failed to read attachments")
	waitFor(t, "the node keeps polling with the unreadable list", func() bool {
		return logger.count("failed to read attachments") >= baseline+3
	})
	if data, err := os.ReadFile(file); err != nil || string(data) != "left" {
		t.Fatalf("the attachment's file = %q, %v, want it kept", data, err)
	}
	if keys, err := n.attachments.Detached(); err != nil || len(keys) != 0 {
		t.Fatalf("detached record = %v, %v, want empty", keys, err)
	}
	select {
	case got := <-n.revoked:
		t.Fatalf("OnRevoked was called: %+v", got)
	default:
	}
	mu.Lock()
	got := dials
	mu.Unlock()
	if got != 1 {
		t.Fatalf("session was dialled %d times, want 1", got)
	}
}
