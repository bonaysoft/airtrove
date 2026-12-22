package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/coder/websocket"

	"github.com/bonaysoft/airtrove/downloader/internal/cloud"
	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/poll"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/sessions"
	"github.com/bonaysoft/airtrove/downloader/internal/wsclient"
)

const (
	testNodeToken    = "node-token-1"
	testJoinCode     = "akj_cloud"
	testDownloaderID = "dl-node-1"
	servicePath      = "/v1/hosted-download"
)

type frame map[string]any

func (f frame) str(name string) string { s, _ := f[name].(string); return s }
func (f frame) num(name string) int64  { n, _ := f[name].(float64); return int64(n) }
func (f frame) flag(name string) bool  { b, _ := f[name].(bool); return b }

type recorder struct {
	mu     sync.Mutex
	frames []frame
}

func (r *recorder) add(data []byte) {
	var f frame
	if json.Unmarshal(data, &f) != nil {
		return
	}
	r.mu.Lock()
	r.frames = append(r.frames, f)
	r.mu.Unlock()
}

func (r *recorder) wait(t *testing.T, what string, match func(frame) bool) frame {
	t.Helper()
	var found frame
	poll.Require(t, 15*time.Second, what, func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, f := range r.frames {
			if match(f) {
				found = f
				return true
			}
		}
		return false
	})
	return found
}

func (r *recorder) all(match func(frame) bool) []frame {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []frame
	for _, f := range r.frames {
		if match(f) {
			out = append(out, f)
		}
	}
	return out
}

type fakeTask struct {
	id          string
	content     []byte
	magnet      string
	refuseClaim string
	chunkDelay  time.Duration
	holdUpload  bool
}

type fakeInstance struct {
	t     *testing.T
	srv   *httptest.Server
	tasks map[string]*fakeTask
	order []string

	assignOnConnect bool
	downloaderID    string

	frames   recorder
	released chan struct{}

	mu            sync.Mutex
	joinedKey     string
	conn          *websocket.Conn
	connCtx       context.Context
	offline       bool
	refusedDials  int
	sourceHits    map[string]int
	stored        map[string][]byte
	completed     map[string]bool
	canceled      map[string]bool
	uploadStarted map[string]bool
}

func newFakeInstance(t *testing.T, tasks ...*fakeTask) *fakeInstance {
	t.Helper()
	inst := &fakeInstance{
		t:             t,
		tasks:         map[string]*fakeTask{},
		stored:        map[string][]byte{},
		completed:     map[string]bool{},
		canceled:      map[string]bool{},
		uploadStarted: map[string]bool{},
		sourceHits:    map[string]int{},
		released:      make(chan struct{}),
	}
	for _, task := range tasks {
		inst.tasks[task.id] = task
		inst.order = append(inst.order, task.id)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/downloaders/joins", inst.join)
	mux.HandleFunc("GET /api/downloaders/{id}/session", inst.session)
	mux.HandleFunc("GET /source/{id}", inst.source)
	mux.HandleFunc("PUT /api/downloads/{id}/manifest", inst.manifest)
	mux.HandleFunc("PUT /storage/{id}", inst.storage)
	mux.HandleFunc("PUT /api/downloads/{id}/uploads/{upload}/completion", inst.completion)
	mux.HandleFunc("PUT /api/downloads/{id}/uploads/{upload}/cancellation", inst.cancellation)
	inst.srv = httptest.NewServer(mux)
	t.Cleanup(inst.srv.Close)
	t.Cleanup(func() { close(inst.released) })
	return inst
}

func (inst *fakeInstance) joinURL() string { return inst.srv.URL + "/api/downloaders/joins" }

func (inst *fakeInstance) join(w http.ResponseWriter, r *http.Request) {
	var body struct {
		JoinCode string `json:"joinCode"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	claims := readProof(r.Header.Get("DPoP"))
	if body.JoinCode != testJoinCode || claims.htu != inst.joinURL() || claims.htm != http.MethodPost {
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"type": "https://app.test/problems/invalid-join-code", "detail": "the join code is not valid"})
		return
	}
	inst.mu.Lock()
	inst.joinedKey = claims.thumbprint
	inst.mu.Unlock()
	id := inst.currentDownloaderID()
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"downloaderId":      id,
		"sessionUrl":        "ws" + strings.TrimPrefix(inst.srv.URL, "http") + "/api/downloaders/" + id + "/session",
		"nodeKeyThumbprint": claims.thumbprint,
	})
}

func (inst *fakeInstance) currentDownloaderID() string {
	inst.mu.Lock()
	defer inst.mu.Unlock()
	if inst.downloaderID != "" {
		return inst.downloaderID
	}
	return testDownloaderID
}

func (inst *fakeInstance) session(w http.ResponseWriter, r *http.Request) {
	inst.mu.Lock()
	joined, offline := inst.joinedKey, inst.offline
	if offline {
		inst.refusedDials++
	}
	inst.mu.Unlock()
	if offline {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return
	}
	if joined == "" || readProof(r.Header.Get("DPoP")).thumbprint != joined {
		http.Error(w, "invalid-node-proof", http.StatusUnauthorized)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	ctx := r.Context()
	if _, _, err := conn.Read(ctx); err != nil {
		return
	}
	send := func(msg any) {
		data, _ := json.Marshal(msg)
		_ = conn.Write(ctx, websocket.MessageText, data)
	}
	send(protocol.HubWelcome{Type: protocol.TypeHubWelcome, DownloaderID: inst.currentDownloaderID(), ServerTime: time.Now().UnixMilli()})
	if inst.assignOnConnect {
		for _, id := range inst.order {
			send(inst.assignment(id))
		}
	}
	inst.mu.Lock()
	inst.conn, inst.connCtx = conn, ctx
	inst.mu.Unlock()
	defer func() {
		inst.mu.Lock()
		if inst.conn == conn {
			inst.conn = nil
		}
		inst.mu.Unlock()
	}()
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if string(data) == "ping" {
			_ = conn.Write(ctx, websocket.MessageText, []byte("pong"))
			continue
		}
		inst.frames.add(data)
		var claim protocol.TaskControl
		if json.Unmarshal(data, &claim) == nil && claim.Type == protocol.TypeTaskClaim {
			send(inst.answerClaim(claim.DownloadID))
		}
	}
}

func (inst *fakeInstance) answerClaim(id string) any {
	task := inst.tasks[id]
	switch {
	case task == nil:
		return protocol.TaskControl{Type: protocol.TypeTaskRefused, DownloadID: id, Reason: "not_found"}
	case task.refuseClaim != "":
		return protocol.TaskControl{Type: protocol.TypeTaskRefused, DownloadID: id, Reason: task.refuseClaim}
	}
	return inst.assignment(id)
}

func (inst *fakeInstance) assignment(id string) protocol.TaskAssign {
	base := inst.srv.URL + "/api/downloads/" + id
	resource := protocol.TaskResource{SourceType: protocol.SourceTypeHTTP, URI: inst.srv.URL + "/source/" + id}
	if task := inst.tasks[id]; task != nil && task.magnet != "" {
		resource = protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: task.magnet}
	}
	return protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    id,
		UploadToken:   "upload-token",
		ManifestURL:   base + "/manifest",
		UploadBaseURL: base + "/uploads",
		Resource:      resource,
	}
}

func (inst *fakeInstance) waitSession(t *testing.T) {
	t.Helper()
	waitUntil(t, "the node's session is open", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.conn != nil })
	})
}

func (inst *fakeInstance) send(t *testing.T, msg any) {
	t.Helper()
	inst.mu.Lock()
	conn, ctx := inst.conn, inst.connCtx
	inst.mu.Unlock()
	if conn == nil {
		t.Fatal("the node has no open session")
	}
	data, _ := json.Marshal(msg)
	if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
		t.Fatalf("send %T: %v", msg, err)
	}
}

func (inst *fakeInstance) goOffline() {
	inst.mu.Lock()
	inst.offline = true
	conn := inst.conn
	inst.mu.Unlock()
	if conn != nil {
		_ = conn.Close(websocket.StatusGoingAway, "offline")
	}
}

func (inst *fakeInstance) goOnline() {
	inst.mu.Lock()
	inst.offline = false
	inst.mu.Unlock()
}

func (inst *fakeInstance) revoke() {
	inst.mu.Lock()
	inst.joinedKey = ""
	conn := inst.conn
	inst.mu.Unlock()
	if conn != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, "revoked")
	}
}

func (inst *fakeInstance) source(w http.ResponseWriter, r *http.Request) {
	task := inst.tasks[r.PathValue("id")]
	if task == nil {
		http.NotFound(w, r)
		return
	}
	inst.mu.Lock()
	inst.sourceHits[task.id]++
	inst.mu.Unlock()
	w.Header().Set("Content-Length", fmt.Sprint(len(task.content)))
	const chunk = 4096
	for off := 0; off < len(task.content); off += chunk {
		_, _ = w.Write(task.content[off:min(off+chunk, len(task.content))])
		if task.chunkDelay > 0 {
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
				return
			case <-time.After(task.chunkDelay):
			}
		}
	}
}

func (inst *fakeInstance) manifest(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req protocol.ManifestRequest
	_ = json.NewDecoder(r.Body).Decode(&req)
	files := make([]protocol.ManifestEntry, 0, len(req.Files))
	for _, f := range req.Files {
		files = append(files, protocol.ManifestEntry{SourcePath: f.Path, Upload: protocol.UploadSession{
			ID: "up-" + id, DownloadID: id, ObjectKey: "media/" + id, TotalBytes: f.SizeBytes,
			PartSizeBytes: f.SizeBytes, PartCount: 1, Status: protocol.UploadStatusOpen, UploadMode: protocol.UploadModeMultipart,
			Parts: []protocol.UploadPartGrant{{PartNumber: 1, URL: inst.srv.URL + "/storage/" + id, Method: http.MethodPut, ExpiresAt: time.Now().Add(time.Hour).UnixMilli()}},
		}})
	}
	_ = json.NewEncoder(w).Encode(protocol.ManifestResponse{Files: files})
}

func (inst *fakeInstance) storage(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	inst.mu.Lock()
	inst.uploadStarted[id] = true
	inst.mu.Unlock()
	if task := inst.tasks[id]; task != nil && task.holdUpload {
		select {
		case <-r.Context().Done():
		case <-inst.released:
		}
		return
	}
	data, _ := io.ReadAll(r.Body)
	inst.mu.Lock()
	inst.stored[id] = data
	inst.mu.Unlock()
	w.Header().Set("ETag", `"etag"`)
}

func (inst *fakeInstance) completion(w http.ResponseWriter, r *http.Request) {
	inst.mu.Lock()
	inst.completed[r.PathValue("id")] = true
	inst.mu.Unlock()
	_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: r.PathValue("upload"), Status: protocol.UploadStatusCompleted})
}

func (inst *fakeInstance) cancellation(w http.ResponseWriter, r *http.Request) {
	inst.mu.Lock()
	inst.canceled[r.PathValue("id")] = true
	inst.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (inst *fakeInstance) state(check func(inst *fakeInstance) bool) bool {
	inst.mu.Lock()
	defer inst.mu.Unlock()
	return check(inst)
}

type fakeService struct {
	t      *testing.T
	srv    *httptest.Server
	frames recorder

	mu       sync.Mutex
	conns    int
	current  *websocket.Conn
	ctx      context.Context
	hellos   []protocol.NodeHello
	refusals int
}

func newFakeService(t *testing.T) *fakeService {
	t.Helper()
	s := &fakeService{t: t}
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+servicePath+"/nodes/session", s.session)
	s.srv = httptest.NewServer(mux)
	t.Cleanup(s.srv.Close)
	return s
}

func (s *fakeService) url() string { return s.srv.URL + servicePath }

func (s *fakeService) session(w http.ResponseWriter, r *http.Request) {
	claims := readProof(r.Header.Get("DPoP"))
	if r.Header.Get("Authorization") != "Bearer "+testNodeToken || claims.htm != http.MethodGet ||
		claims.htu != s.srv.URL+servicePath+"/nodes/session" || claims.thumbprint == "" {
		s.mu.Lock()
		s.refusals++
		s.mu.Unlock()
		http.Error(w, "invalid node token or proof", http.StatusUnauthorized)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	ctx := r.Context()
	_, data, err := conn.Read(ctx)
	if err != nil {
		return
	}
	var hello protocol.NodeHello
	if json.Unmarshal(data, &hello) != nil || hello.Type != protocol.TypeNodeHello || hello.NodeKeyThumbprint != claims.thumbprint {
		_ = conn.Close(websocket.StatusPolicyViolation, "expected node.hello from the proof's key")
		return
	}
	s.mu.Lock()
	s.conns++
	s.hellos = append(s.hellos, hello)
	s.current = conn
	s.ctx = ctx
	s.mu.Unlock()
	welcome, _ := json.Marshal(protocol.CloudWelcome{Type: protocol.TypeCloudWelcome, NodeID: "node-1", ServerTime: time.Now().UnixMilli()})
	_ = conn.Write(ctx, websocket.MessageText, welcome)
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if string(data) == "ping" {
			_ = conn.Write(ctx, websocket.MessageText, []byte("pong"))
			continue
		}
		s.frames.add(data)
	}
}

func (s *fakeService) waitHello(t *testing.T, n int) protocol.NodeHello {
	t.Helper()
	waitUntil(t, fmt.Sprintf("node.hello #%d", n), func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.hellos) >= n
	})
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hellos[n-1]
}

func (s *fakeService) send(t *testing.T, msg any) {
	t.Helper()
	data, _ := json.Marshal(msg)
	s.mu.Lock()
	conn, ctx := s.current, s.ctx
	s.mu.Unlock()
	if conn == nil {
		t.Fatal("the node has no open channel")
	}
	if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
		t.Fatalf("send %T: %v", msg, err)
	}
}

func (s *fakeService) drop() {
	s.mu.Lock()
	conn := s.current
	s.current = nil
	s.mu.Unlock()
	if conn != nil {
		_ = conn.Close(websocket.StatusGoingAway, "restart")
	}
}

type proofClaims struct{ thumbprint, htm, htu string }

func readProof(proof string) proofClaims {
	parts := strings.Split(proof, ".")
	if len(parts) != 3 {
		return proofClaims{}
	}
	var header struct {
		JWK node.PublicJWK `json:"jwk"`
	}
	var claims struct {
		HTM string `json:"htm"`
		HTU string `json:"htu"`
	}
	rawHeader, _ := base64.RawURLEncoding.DecodeString(parts[0])
	rawClaims, _ := base64.RawURLEncoding.DecodeString(parts[1])
	if json.Unmarshal(rawHeader, &header) != nil || json.Unmarshal(rawClaims, &claims) != nil {
		return proofClaims{}
	}
	return proofClaims{thumbprint: thumbprint(header.JWK), htm: claims.HTM, htu: claims.HTU}
}

type runningNode struct {
	cfg         nodeConfig
	attachments *node.Attachments
}

func startNode(t *testing.T, service *fakeService, extra func(*nodeConfig)) *runningNode {
	t.Helper()
	cfg := nodeConfig{
		StateDir:          t.TempDir(),
		DownloadDir:       t.TempDir(),
		UploadConcurrency: 2,
		PartSizeBytes:     8 << 20,
		ProgressInterval:  10 * time.Millisecond,
		PingInterval:      time.Second,
		tuneSessions: func(c *sessions.Config) {
			c.PollInterval = 20 * time.Millisecond
			c.Client = func(w *wsclient.Config) {
				w.InitialBackoff = 10 * time.Millisecond
				w.MaxBackoff = 50 * time.Millisecond
			}
		},
		tuneCloud: func(c *cloud.Config) {
			c.UsageInterval = 30 * time.Millisecond
			c.InitialBackoff = 10 * time.Millisecond
			c.MaxBackoff = 50 * time.Millisecond
		},
		tuneTorrent: func(c *torrent.ClientConfig) {
			c.NoDHT = true
			c.DisableTrackers = true
			c.DisablePEX = true
			c.NoDefaultPortForwarding = true
			c.DisableIPv6 = true
			c.ListenHost = func(string) string { return "127.0.0.1" }
			c.ListenPort = 0
		},
	}
	if service != nil {
		parsed, ok, err := cloud.ParseConfig(service.url(), testNodeToken)
		if err != nil || !ok {
			t.Fatalf("cloud config: ok=%v err=%v", ok, err)
		}
		cfg.Cloud = &parsed
	}
	if extra != nil {
		extra(&cfg)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- serve(ctx, cfg, slog.New(slog.NewTextHandler(io.Discard, nil))) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("serve: %v", err)
			}
		case <-time.After(15 * time.Second):
			t.Error("the node did not stop")
		}
	})
	return &runningNode{cfg: cfg, attachments: node.OpenAttachments(cfg.StateDir)}
}

func startStoppableNode(t *testing.T, service *fakeService, extra func(*nodeConfig)) (*runningNode, func()) {
	t.Helper()
	cfg := nodeConfig{
		StateDir:          t.TempDir(),
		DownloadDir:       t.TempDir(),
		UploadConcurrency: 2,
		PartSizeBytes:     8 << 20,
		ProgressInterval:  10 * time.Millisecond,
		PingInterval:      time.Second,
		tuneSessions: func(c *sessions.Config) {
			c.PollInterval = 20 * time.Millisecond
			c.Client = func(w *wsclient.Config) {
				w.InitialBackoff = 10 * time.Millisecond
				w.MaxBackoff = 50 * time.Millisecond
			}
		},
		tuneCloud: func(c *cloud.Config) {
			c.UsageInterval = 30 * time.Millisecond
			c.InitialBackoff = 10 * time.Millisecond
			c.MaxBackoff = 50 * time.Millisecond
		},
		tuneTorrent: func(c *torrent.ClientConfig) {
			c.NoDHT = true
			c.DisableTrackers = true
			c.DisablePEX = true
			c.NoDefaultPortForwarding = true
			c.DisableIPv6 = true
			c.ListenHost = func(string) string { return "127.0.0.1" }
			c.ListenPort = 0
		},
	}
	if service != nil {
		parsed, ok, err := cloud.ParseConfig(service.url(), testNodeToken)
		if err != nil || !ok {
			t.Fatalf("cloud config: ok=%v err=%v", ok, err)
		}
		cfg.Cloud = &parsed
	}
	if extra != nil {
		extra(&cfg)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- serve(ctx, cfg, slog.New(slog.NewTextHandler(io.Discard, nil))) }()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			select {
			case err := <-done:
				if err != nil {
					t.Errorf("serve: %v", err)
				}
			case <-time.After(15 * time.Second):
				t.Error("the node did not stop")
			}
		})
	}
	t.Cleanup(stop)
	return &runningNode{cfg: cfg, attachments: node.OpenAttachments(cfg.StateDir)}, stop
}

func writeBytes(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func runJoinCommand(t *testing.T, stateDir, instanceURL, joinCode string) error {
	t.Helper()
	cmd := newRootCmd()
	cmd.SetArgs([]string{"join", "--state-dir", stateDir, instanceURL, joinCode})
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	return cmd.Execute()
}

func dirHasBytes(dir string) bool {
	found := false
	_ = filepath.Walk(dir, func(_ string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() && info.Size() > 0 {
			found = true
		}
		return nil
	})
	return found
}

func joinThroughService(t *testing.T, service *fakeService, inst *fakeInstance, requestID, joinCode string) frame {
	t.Helper()
	service.send(t, protocol.JoinRequest{
		Type:         protocol.TypeJoinRequest,
		RequestID:    requestID,
		AttachmentID: "att-1",
		InstanceURL:  inst.srv.URL,
		JoinURL:      inst.joinURL(),
		JoinCode:     joinCode,
	})
	return service.frames.wait(t, "join.result "+requestID, func(f frame) bool {
		return f.str("type") == protocol.TypeJoinResult && f.str("requestId") == requestID
	})
}

func startTask(t *testing.T, service *fakeService, inst *fakeInstance, downloadID string, resume bool) {
	t.Helper()
	inst.waitSession(t)
	service.send(t, protocol.TaskStart{Type: protocol.TypeTaskStart, AttachmentID: "att-1", DownloadID: downloadID, Resume: resume})
}

func usageOf(downloadID string, final bool) func(frame) bool {
	return func(f frame) bool {
		return f.str("type") == protocol.TypeUsageReport && f.str("downloadId") == downloadID && f.flag("final") == final
	}
}

func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	poll.Require(t, 15*time.Second, what, cond)
}

// [spec: downloads/hosted/node-joins-on-request]
func TestCloudJoinRequestJoinsTheInstanceAndServesItsDownloads(t *testing.T) {
	content := bytes.Repeat([]byte("joined movie bytes\n"), 4096)
	inst := newFakeInstance(t, &fakeTask{id: "dl-join", content: content})
	service := newFakeService(t)
	n := startNode(t, service, nil)

	if hello := service.waitHello(t, 1); len(hello.Attachments) != 0 {
		t.Fatalf("first node.hello lists %+v, want no attachments yet", hello.Attachments)
	}

	refused := joinThroughService(t, service, inst, "req-bad", "akj_wrong")
	if refused.flag("ok") || !strings.Contains(refused.str("error"), "invalid-join-code") || refused.str("attachmentId") != "att-1" {
		t.Fatalf("join.result for a refused code = %v, want ok=false with the instance's error", refused)
	}

	result := joinThroughService(t, service, inst, "req-1", testJoinCode)
	if !result.flag("ok") || result.str("downloaderId") != testDownloaderID || result.str("attachmentId") != "att-1" {
		t.Fatalf("join.result = %v, want ok with the downloader id", result)
	}
	saved, ok, err := n.attachments.ForInstance(inst.srv.URL)
	if err != nil || !ok || saved.Source != node.SourceCloud || saved.AttachmentID != "att-1" || saved.DownloaderID != testDownloaderID {
		t.Fatalf("saved attachment = %+v ok=%v err=%v, want a cloud attachment att-1", saved, ok, err)
	}

	startTask(t, service, inst, "dl-join", false)
	waitUntil(t, "the instance's download is archived", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.completed["dl-join"] })
	})
	if got := inst.state(func(i *fakeInstance) bool { return bytes.Equal(i.stored["dl-join"], content) }); !got {
		t.Fatal("the instance's storage did not get the download's bytes")
	}
	final := service.frames.wait(t, "the final usage.report", usageOf("dl-join", true))
	if final.str("attachmentId") != "att-1" || final.num("downloadedBytes") != int64(len(content)) || final.num("uploadedBytes") != int64(len(content)) {
		t.Fatalf("final usage.report = %v, want %d bytes down and up", final, len(content))
	}

	service.drop()
	hello := service.waitHello(t, 2)
	want := protocol.CloudAttachment{AttachmentID: "att-1", InstanceURL: inst.srv.URL, DownloaderID: testDownloaderID}
	if len(hello.Attachments) != 1 || hello.Attachments[0] != want {
		t.Fatalf("node.hello after reconnect lists %+v, want [%+v]", hello.Attachments, want)
	}
}

// [spec: downloads/hosted/stopped-with-reason]
func TestCloudServiceMetersTasksAndAbortsOne(t *testing.T) {
	metered := bytes.Repeat([]byte("m"), 48*4096)
	aborted := bytes.Repeat([]byte("a"), 16*4096)
	inst := newFakeInstance(t,
		&fakeTask{id: "dl-meter", content: metered, chunkDelay: 15 * time.Millisecond},
		&fakeTask{id: "dl-abort", content: aborted, holdUpload: true},
	)
	service := newFakeService(t)
	n := startNode(t, service, nil)
	service.waitHello(t, 1)
	if result := joinThroughService(t, service, inst, "req-1", testJoinCode); !result.flag("ok") {
		t.Fatalf("join.result = %v", result)
	}
	startTask(t, service, inst, "dl-meter", false)
	startTask(t, service, inst, "dl-abort", false)

	running := service.frames.wait(t, "a usage.report while dl-meter runs", func(f frame) bool {
		return usageOf("dl-meter", false)(f) && f.num("downloadedBytes") > 0 && f.num("downloadedBytes") < int64(len(metered))
	})
	if running.str("attachmentId") != "att-1" || running.str("state") != protocol.TaskStateRunning {
		t.Fatalf("usage.report = %v, want attachment att-1 in state running", running)
	}
	final := service.frames.wait(t, "the final usage.report of dl-meter", usageOf("dl-meter", true))
	if final.num("downloadedBytes") != int64(len(metered)) || final.num("uploadedBytes") != int64(len(metered)) || final.num("totalBytes") != int64(len(metered)) {
		t.Fatalf("final usage.report = %v, want %d bytes down, up and total", final, len(metered))
	}
	var last int64
	for _, f := range service.frames.all(usageOf("dl-meter", false)) {
		if f.num("downloadedBytes") < last {
			t.Fatalf("usage counters went down: %v after %d", f, last)
		}
		last = f.num("downloadedBytes")
	}

	waitUntil(t, "dl-abort is uploading", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.uploadStarted["dl-abort"] })
	})
	service.send(t, protocol.CloudTaskAbort{Type: protocol.TypeTaskAbort, AttachmentID: "att-1", DownloadID: "dl-abort", Reason: "quota_exceeded"})

	told := inst.frames.wait(t, "task.abort at the instance", func(f frame) bool {
		return f.str("type") == protocol.TypeTaskAbort && f.str("downloadId") == "dl-abort"
	})
	if told.str("reason") != "quota_exceeded" {
		t.Fatalf("task.abort at the instance = %v, want reason quota_exceeded", told)
	}
	abortedFinal := service.frames.wait(t, "the final usage.report of dl-abort", usageOf("dl-abort", true))
	if abortedFinal.num("downloadedBytes") != int64(len(aborted)) {
		t.Fatalf("final usage.report of the aborted task = %v, want %d bytes down", abortedFinal, len(aborted))
	}
	waitUntil(t, "the open upload is canceled", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.canceled["dl-abort"] })
	})
	if inst.state(func(i *fakeInstance) bool { return i.completed["dl-abort"] }) {
		t.Fatal("the aborted task completed its upload")
	}
	taskDir := filepath.Join(n.cfg.DownloadDir, sessions.AttachmentKey(inst.srv.URL, testDownloaderID), "dl-abort")
	waitUntil(t, "the aborted task's files are removed", func() bool {
		_, err := os.Stat(taskDir)
		return os.IsNotExist(err)
	})
	if failed := inst.frames.all(func(f frame) bool { return f.str("type") == protocol.TypeTaskFailed }); len(failed) != 0 {
		t.Fatalf("the instance got task.failed %v, want only task.abort", failed)
	}
}

func TestCloudDetachRequestForgetsTheAttachmentWithoutTellingTheInstance(t *testing.T) {
	inst := newFakeInstance(t, &fakeTask{id: "dl-detach", content: bytes.Repeat([]byte("d"), 16*4096), holdUpload: true})
	service := newFakeService(t)
	n := startNode(t, service, nil)
	service.waitHello(t, 1)
	if result := joinThroughService(t, service, inst, "req-1", testJoinCode); !result.flag("ok") {
		t.Fatalf("join.result = %v", result)
	}
	startTask(t, service, inst, "dl-detach", false)
	waitUntil(t, "dl-detach is uploading", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.uploadStarted["dl-detach"] })
	})

	service.send(t, protocol.DetachRequest{Type: protocol.TypeDetachRequest, AttachmentID: "att-1"})
	service.frames.wait(t, "the final usage.report of dl-detach", usageOf("dl-detach", true))
	waitUntil(t, "the attachment is forgotten", func() bool {
		items, err := n.attachments.List()
		return err == nil && len(items) == 0
	})
	if got := inst.frames.all(func(f frame) bool {
		t := f.str("type")
		return t == protocol.TypeTaskAbort || t == protocol.TypeTaskCancel || t == protocol.TypeTaskFailed
	}); len(got) != 0 {
		t.Fatalf("the instance was told %v, want nothing", got)
	}
}

func TestRevokedCloudAttachmentIsReported(t *testing.T) {
	service := newFakeService(t)
	revokedInstance := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "node-key-revoked", http.StatusForbidden)
	}))
	defer revokedInstance.Close()
	n := startNode(t, service, func(cfg *nodeConfig) {
		attachments := node.OpenAttachments(cfg.StateDir)
		for _, a := range []node.Attachment{
			{InstanceURL: revokedInstance.URL, DownloaderID: "dl-cloud", SessionURL: "ws" + strings.TrimPrefix(revokedInstance.URL, "http") + "/s", Source: node.SourceCloud, AttachmentID: "att-revoked"},
		} {
			if err := attachments.Save(a); err != nil {
				t.Fatal(err)
			}
		}
	})
	revoked := service.frames.wait(t, "attachment.revoked", func(f frame) bool { return f.str("type") == protocol.TypeAttachmentRevoked })
	if revoked.str("attachmentId") != "att-revoked" || revoked.num("status") != http.StatusForbidden {
		t.Fatalf("attachment.revoked = %v, want att-revoked with 403", revoked)
	}
	waitUntil(t, "the revoked attachment is dropped", func() bool {
		items, err := n.attachments.List()
		return err == nil && len(items) == 0
	})
}

type recordingTransport struct {
	next  http.RoundTripper
	mu    sync.Mutex
	hosts map[string]int
}

func (r *recordingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	r.mu.Lock()
	r.hosts[req.URL.Host]++
	r.mu.Unlock()
	return r.next.RoundTrip(req)
}

// [spec: downloads/nodes/no-cloud-without-config]
func TestNodeWithoutCloudConfigNeverContactsACloud(t *testing.T) {
	setEnv(t, nil)
	if cfg, err := parseNodeConfig(nil); err != nil || cfg.Cloud != nil {
		t.Fatalf("no CLOUD_URL: cloud = %+v err=%v, want no channel", cfg.Cloud, err)
	}
	for _, vars := range []map[string]string{{"NODE_TOKEN": "t"}, {"CLOUD_URL": "https://cloud.example/v1/hosted-download"}, {"CLOUD_URL": "ftp://x", "NODE_TOKEN": "t"}} {
		setEnv(t, vars)
		if _, err := parseNodeConfig(nil); err == nil {
			t.Errorf("%v: want a configuration error", vars)
		}
	}
	setEnv(t, map[string]string{"CLOUD_URL": "https://cloud.example/v1/hosted-download/", "NODE_TOKEN": "t"})
	if cfg, err := parseNodeConfig(nil); err != nil ||
		cfg.Cloud == nil || cfg.Cloud.URL != "https://cloud.example/v1/hosted-download" || cfg.Cloud.Token != "t" {
		t.Fatalf("CLOUD_URL and NODE_TOKEN: cloud = %+v err=%v", cfg.Cloud, err)
	}
	setEnv(t, nil)

	recording := &recordingTransport{next: http.DefaultTransport, hosts: map[string]int{}}
	http.DefaultTransport = recording
	t.Cleanup(func() { http.DefaultTransport = recording.next })

	content := bytes.Repeat([]byte("local movie bytes\n"), 4096)
	inst := newFakeInstance(t, &fakeTask{id: "dl-local", content: content, chunkDelay: 2 * time.Millisecond})
	inst.assignOnConnect = true
	metered := true
	startNode(t, nil, func(cfg *nodeConfig) {
		cfg.Join = &joinConfig{InstanceURL: inst.srv.URL, Token: testJoinCode}
		tune := cfg.tuneSessions
		cfg.tuneSessions = func(c *sessions.Config) {
			tune(c)
			metered = c.OnTaskEnd != nil
		}
	})
	waitUntil(t, "the download is archived", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.completed["dl-local"] })
	})

	if metered {
		t.Error("the node meters its tasks without a hosted-download channel")
	}
	instanceHost := mustHost(t, inst.srv.URL)
	recording.mu.Lock()
	defer recording.mu.Unlock()
	for host, count := range recording.hosts {
		if host != instanceHost {
			t.Errorf("the node made %d requests to %s, want none outside the instance", count, host)
		}
	}
	if recording.hosts[instanceHost] == 0 {
		t.Fatal("the node made no requests to the instance")
	}
}

func mustHost(t *testing.T, raw string) string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u.Host
}

// [spec: downloads/hosted/node-reports-active-tasks]
func TestNodeHelloReportsActiveTasksAndItsProtocolVersion(t *testing.T) {
	service := newFakeService(t)
	startNode(t, service, nil)

	hello := service.waitHello(t, 1)
	if hello.ActiveTasks == nil || len(hello.ActiveTasks) != 0 {
		t.Fatalf("node.hello activeTasks = %#v, want empty non-nil slice []", hello.ActiveTasks)
	}
	if hello.ProtocolVersion != protocol.CurrentProtocolVersion {
		t.Fatalf("node.hello protocolVersion = %d, want %d", hello.ProtocolVersion, protocol.CurrentProtocolVersion)
	}
}

// [spec: downloads/hosted/abort-delivered-on-reconnect]
func TestCloudAbortWhileInstanceOfflineIsDeliveredOnReconnect(t *testing.T) {
	aborted := bytes.Repeat([]byte("a"), 16*4096)
	inst := newFakeInstance(t, &fakeTask{id: "dl-abort-offline", content: aborted, holdUpload: true})
	service := newFakeService(t)
	n := startNode(t, service, nil)
	service.waitHello(t, 1)
	if result := joinThroughService(t, service, inst, "req-1", testJoinCode); !result.flag("ok") {
		t.Fatalf("join.result = %v", result)
	}
	startTask(t, service, inst, "dl-abort-offline", false)
	waitUntil(t, "dl-abort-offline is uploading", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.uploadStarted["dl-abort-offline"] })
	})

	inst.goOffline()
	waitUntil(t, "the instance session is down", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.conn == nil && i.refusedDials > 0 })
	})

	service.send(t, protocol.CloudTaskAbort{
		Type:         protocol.TypeTaskAbort,
		AttachmentID: "att-1",
		DownloadID:   "dl-abort-offline",
		Reason:       "quota_exceeded",
	})
	service.frames.wait(t, "the final usage.report of dl-abort-offline", usageOf("dl-abort-offline", true))
	taskDir := filepath.Join(n.cfg.DownloadDir, sessions.AttachmentKey(inst.srv.URL, testDownloaderID), "dl-abort-offline")
	waitUntil(t, "the aborted task's files are removed", func() bool {
		_, err := os.Stat(taskDir)
		return os.IsNotExist(err)
	})

	inst.goOnline()
	inst.waitSession(t)
	told := inst.frames.wait(t, "task.abort at the instance after reconnect", func(f frame) bool {
		return f.str("type") == protocol.TypeTaskAbort && f.str("downloadId") == "dl-abort-offline"
	})
	if told.str("reason") != "quota_exceeded" {
		t.Fatalf("task.abort at the instance = %v, want reason quota_exceeded", told)
	}
}

// [spec: downloads/nodes/version-and-commit-shown]
func TestNodeHelloReportsTheCommitBesideTheVersion(t *testing.T) {
	service := newFakeService(t)
	startNode(t, service, func(c *nodeConfig) {
		tune := c.tuneCloud
		c.tuneCloud = func(cc *cloud.Config) {
			tune(cc)
			cc.NodeInfo.AgentVersion = "1.2.0"
			cc.NodeInfo.AgentCommit = "abc1234"
		}
	})

	hello := service.waitHello(t, 1)
	if hello.AgentVersion != "1.2.0" || hello.AgentCommit != "abc1234" {
		t.Fatalf("node.hello = %+v, want agentVersion 1.2.0 and agentCommit abc1234", hello)
	}
}

// [spec: downloads/hosted/abort-after-node-killed]
func TestKilledNodeDeletesAnExpiredPausedDownloadAndKeepsTheOther(t *testing.T) {
	const size = 4 << 20
	const pieceLength = 64 << 10
	seed := newLoopbackSeeder(t, size, pieceLength, 1<<20)
	inst := newFakeInstance(t, &fakeTask{id: "dl-kept", magnet: seed.magnet})
	service := newFakeService(t)
	var attachDir string
	var keptPath string
	startNode(t, service, func(cfg *nodeConfig) {
		key, err := node.LoadOrCreateKey(cfg.StateDir)
		if err != nil {
			t.Fatal(err)
		}
		inst.mu.Lock()
		inst.joinedKey = key.Thumbprint()
		inst.mu.Unlock()
		if err := node.OpenAttachments(cfg.StateDir).Save(node.Attachment{
			InstanceURL:  inst.srv.URL,
			DownloaderID: testDownloaderID,
			SessionURL:   "ws" + strings.TrimPrefix(inst.srv.URL, "http") + "/api/downloaders/" + testDownloaderID + "/session",
			JoinedAt:     time.Now().UTC(),
			Source:       node.SourceCloud,
			AttachmentID: "att-1",
		}); err != nil {
			t.Fatal(err)
		}
		attachDir = filepath.Join(cfg.DownloadDir, sessions.AttachmentKey(inst.srv.URL, testDownloaderID))
		expired := filepath.Join(attachDir, "dl-expired")
		if err := os.MkdirAll(expired, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(expired, "movie.mkv"), []byte("expired bytes"), 0o644); err != nil {
			t.Fatal(err)
		}
		kept := filepath.Join(attachDir, "dl-kept")
		if err := os.MkdirAll(kept, 0o755); err != nil {
			t.Fatal(err)
		}
		keptPath = filepath.Join(kept, seed.name)
		if err := os.WriteFile(keptPath, seed.content[:len(seed.content)/2], 0o644); err != nil {
			t.Fatal(err)
		}
	})
	service.waitHello(t, 1)
	service.send(t, protocol.CloudTaskAbort{
		Type:         protocol.TypeTaskAbort,
		AttachmentID: "att-1",
		DownloadID:   "dl-expired",
		Reason:       "pause_expired",
	})
	waitUntil(t, "dl-expired's files are removed", func() bool {
		_, err := os.Stat(filepath.Join(attachDir, "dl-expired"))
		return os.IsNotExist(err)
	})
	told := inst.frames.wait(t, "task.abort at the instance", func(f frame) bool {
		return f.str("type") == protocol.TypeTaskAbort && f.str("downloadId") == "dl-expired"
	})
	if told.str("reason") != "pause_expired" {
		t.Fatalf("task.abort at the instance = %v, want reason pause_expired", told)
	}
	if data, err := os.ReadFile(keptPath); err != nil || !bytes.Equal(data, seed.content[:len(seed.content)/2]) {
		t.Fatalf("dl-kept's file = %d bytes err=%v, want its first half unchanged", len(data), err)
	}
	if got := service.frames.all(func(f frame) bool {
		return f.str("type") == protocol.TypeUsageReport && f.str("downloadId") == "dl-expired"
	}); len(got) != 0 {
		t.Fatalf("usage.report for dl-expired = %v, want none", got)
	}
	sentBefore := seed.sent()
	complete := seed.completePieceBytes(keptPath)
	startTask(t, service, inst, "dl-kept", true)
	waitUntil(t, "the resumed download is archived", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.completed["dl-kept"] })
	})
	if !inst.state(func(i *fakeInstance) bool { return bytes.Equal(i.stored["dl-kept"], seed.content) }) {
		t.Fatal("the storage did not get the torrent's bytes")
	}
	if sent := seed.sent() - sentBefore; sent > int64(size)-complete {
		t.Fatalf("the seeder sent %d bytes after the resume, want at most %d", sent, int64(size)-complete)
	}
	if got := inst.frames.all(func(f frame) bool {
		return f.str("type") == protocol.TypeTaskAbort && f.str("downloadId") == "dl-expired"
	}); len(got) != 1 {
		t.Fatalf("task.abort frames for dl-expired = %d, want 1", len(got))
	}
	if got := service.frames.all(func(f frame) bool {
		return f.str("type") == protocol.TypeUsageReport && f.str("downloadId") == "dl-expired"
	}); len(got) != 0 {
		t.Fatalf("usage.report for dl-expired = %v, want none", got)
	}
}

// [spec: downloads/hosted/detach-after-node-killed]
func TestDetachAfterAKillRemovesEverythingOfThatAttachment(t *testing.T) {
	instA := newFakeInstance(t)
	instB := newFakeInstance(t)
	service := newFakeService(t)
	stateDir := t.TempDir()
	downloadDir := t.TempDir()
	attA := node.Attachment{
		InstanceURL:  instA.srv.URL,
		DownloaderID: testDownloaderID,
		SessionURL:   "ws" + strings.TrimPrefix(instA.srv.URL, "http") + "/api/downloaders/" + testDownloaderID + "/session",
		JoinedAt:     time.Now().UTC(),
		Source:       node.SourceCloud,
		AttachmentID: "att-1",
	}
	attB := node.Attachment{
		InstanceURL:  instB.srv.URL,
		DownloaderID: testDownloaderID,
		SessionURL:   "ws" + strings.TrimPrefix(instB.srv.URL, "http") + "/api/downloaders/" + testDownloaderID + "/session",
		JoinedAt:     time.Now().UTC(),
		Source:       node.SourceCloud,
		AttachmentID: "att-2",
	}
	store := node.OpenAttachments(stateDir)
	for _, item := range []node.Attachment{attA, attB} {
		if err := store.Save(item); err != nil {
			t.Fatal(err)
		}
	}
	keyA := sessions.AttachmentKey(attA.InstanceURL, attA.DownloaderID)
	keyB := sessions.AttachmentKey(attB.InstanceURL, attB.DownloaderID)
	fileA1 := filepath.Join(downloadDir, keyA, "dl-shared", "movie.mkv")
	fileA2 := filepath.Join(downloadDir, keyA, "dl-other", "movie.mkv")
	fileB := filepath.Join(downloadDir, keyB, "dl-shared", "movie.mkv")
	contentB := []byte("att-2's exact bytes")
	writeBytes(t, fileA1, []byte("att-1 shared"))
	writeBytes(t, fileA2, []byte("att-1 other"))
	writeBytes(t, fileB, contentB)

	extra := func(cfg *nodeConfig) {
		cfg.StateDir = stateDir
		cfg.DownloadDir = downloadDir
		key, err := node.LoadOrCreateKey(cfg.StateDir)
		if err != nil {
			t.Fatal(err)
		}
		for _, inst := range []*fakeInstance{instA, instB} {
			inst.mu.Lock()
			inst.joinedKey = key.Thumbprint()
			inst.mu.Unlock()
		}
	}
	n, stop := startStoppableNode(t, service, extra)
	service.waitHello(t, 1)
	service.send(t, protocol.DetachRequest{Type: protocol.TypeDetachRequest, AttachmentID: "att-1"})
	waitUntil(t, "att-1's directory is removed", func() bool {
		_, err := os.Lstat(filepath.Join(downloadDir, keyA))
		return os.IsNotExist(err)
	})
	waitUntil(t, "att-1 is gone from the attachments file", func() bool {
		items, err := n.attachments.List()
		return err == nil && len(items) == 1 && items[0].AttachmentID == "att-2"
	})
	if data, err := os.ReadFile(fileB); err != nil || !bytes.Equal(data, contentB) {
		t.Fatalf("att-2's file = %q, %v, want its exact bytes", data, err)
	}
	if got := instA.frames.all(func(f frame) bool {
		typ := f.str("type")
		return typ == protocol.TypeTaskAbort || typ == protocol.TypeTaskCancel || typ == protocol.TypeTaskFailed
	}); len(got) != 0 {
		t.Fatalf("att-1's instance was told %v, want nothing about its tasks", got)
	}

	stop()
	_, _ = startStoppableNode(t, service, extra)
	hello := service.waitHello(t, 2)
	want := protocol.CloudAttachment{AttachmentID: "att-2", InstanceURL: instB.srv.URL, DownloaderID: testDownloaderID}
	if len(hello.Attachments) != 1 || hello.Attachments[0] != want {
		t.Fatalf("node.hello after restart lists %+v, want only %+v", hello.Attachments, want)
	}
	if _, err := os.Lstat(filepath.Join(downloadDir, keyA)); !os.IsNotExist(err) {
		t.Fatalf("att-1's directory exists after restart: %v", err)
	}
	if data, err := os.ReadFile(fileB); err != nil || !bytes.Equal(data, contentB) {
		t.Fatalf("att-2's file after restart = %q, %v, want its exact bytes", data, err)
	}
}

func TestDetachOfARunningNodeRemovesItsDownloads(t *testing.T) {
	pausedContent := bytes.Repeat([]byte("p"), 64*4096)
	uploadContent := bytes.Repeat([]byte("u"), 16*4096)
	inst := newFakeInstance(t,
		&fakeTask{id: "dl-paused", content: pausedContent, chunkDelay: 10 * time.Millisecond},
		&fakeTask{id: "dl-upload", content: uploadContent, holdUpload: true},
	)
	service := newFakeService(t)
	n := startNode(t, service, nil)
	service.waitHello(t, 1)
	if result := joinThroughService(t, service, inst, "req-1", testJoinCode); !result.flag("ok") {
		t.Fatalf("join.result = %v", result)
	}
	startTask(t, service, inst, "dl-paused", false)
	inst.frames.wait(t, "some of dl-paused downloaded", func(f frame) bool {
		return f.str("type") == protocol.TypeTaskProgress && f.str("downloadId") == "dl-paused" && f.num("downloadedBytes") > 0
	})
	inst.send(t, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "dl-paused"})
	inst.frames.wait(t, "task.paused", func(f frame) bool {
		return f.str("type") == protocol.TypeTaskPaused && f.str("downloadId") == "dl-paused"
	})
	service.frames.wait(t, "the paused usage.report of dl-paused", func(f frame) bool {
		return f.str("type") == protocol.TypeUsageReport && f.str("downloadId") == "dl-paused" && f.str("state") == protocol.TaskStatePaused
	})
	dir := filepath.Join(n.cfg.DownloadDir, sessions.AttachmentKey(inst.srv.URL, testDownloaderID))
	pausedDir := filepath.Join(dir, "dl-paused")
	waitUntil(t, "dl-paused has data on disk", func() bool {
		entries, err := os.ReadDir(pausedDir)
		if err != nil || len(entries) == 0 {
			return false
		}
		info, err := entries[0].Info()
		return err == nil && info.Size() > 0
	})
	startTask(t, service, inst, "dl-upload", false)
	waitUntil(t, "dl-upload is uploading", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.uploadStarted["dl-upload"] })
	})

	service.send(t, protocol.DetachRequest{Type: protocol.TypeDetachRequest, AttachmentID: "att-1"})
	service.frames.wait(t, "the final usage.report of dl-paused", usageOf("dl-paused", true))
	service.frames.wait(t, "the final usage.report of dl-upload", usageOf("dl-upload", true))
	waitUntil(t, "the attachment's directory is removed", func() bool {
		_, err := os.Stat(dir)
		return os.IsNotExist(err)
	})
	if got := inst.frames.all(func(f frame) bool {
		typ := f.str("type")
		return typ == protocol.TypeTaskAbort || typ == protocol.TypeTaskCancel || typ == protocol.TypeTaskFailed
	}); len(got) != 0 {
		t.Fatalf("the instance was told %v, want nothing", got)
	}
}

func TestDetachKeepsATorrentSeedingUntilItsLimit(t *testing.T) {
	const size = 4 << 20
	const pieceLength = 64 << 10
	seed := newLoopbackSeeder(t, size, pieceLength, 1<<20)
	inst := newFakeInstance(t, &fakeTask{id: "dl-torrent", magnet: seed.magnet})
	service := newFakeService(t)
	var keyDir string
	var leftDir string
	var torrentFile string
	n := startNode(t, service, func(cfg *nodeConfig) {
		cfg.Seed = engine.SeedPolicy{Time: 2 * time.Second}
		key := sessions.AttachmentKey(inst.srv.URL, testDownloaderID)
		keyDir = filepath.Join(cfg.DownloadDir, key)
		leftDir = filepath.Join(keyDir, "dl-left")
		torrentFile = filepath.Join(keyDir, "dl-torrent", seed.name)
		writeBytes(t, filepath.Join(leftDir, "movie.mkv"), []byte("left"))
	})
	service.waitHello(t, 1)
	if result := joinThroughService(t, service, inst, "req-1", testJoinCode); !result.flag("ok") {
		t.Fatalf("join.result = %v", result)
	}
	startTask(t, service, inst, "dl-torrent", false)
	waitUntil(t, "the torrent is archived", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.completed["dl-torrent"] })
	})
	service.frames.wait(t, "the final usage.report of dl-torrent", usageOf("dl-torrent", true))
	if _, err := os.Stat(torrentFile); err != nil {
		t.Fatalf("the archived torrent's file is not kept while seeding: %v", err)
	}

	service.send(t, protocol.DetachRequest{Type: protocol.TypeDetachRequest, AttachmentID: "att-1"})
	waitUntil(t, "the leftover directory is removed", func() bool {
		_, err := os.Stat(leftDir)
		return os.IsNotExist(err)
	})
	if _, err := os.Stat(torrentFile); err != nil {
		t.Fatalf("the seeding torrent's file was removed before its limit: %v", err)
	}
	waitUntil(t, "the seeding torrent's directory is removed at its limit", func() bool {
		_, err := os.Stat(keyDir)
		return os.IsNotExist(err)
	})
	waitUntil(t, "the detached record lists nothing", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
}

// [spec: downloads/nodes/refused-after-kill]
func TestRefusalAfterAKillRemovesEverythingOfThatAttachment(t *testing.T) {
	instA := newFakeInstance(t)
	instB := newFakeInstance(t)
	service := newFakeService(t)
	stateDir := t.TempDir()
	downloadDir := t.TempDir()
	attA := node.Attachment{
		InstanceURL:  instA.srv.URL,
		DownloaderID: testDownloaderID,
		SessionURL:   "ws" + strings.TrimPrefix(instA.srv.URL, "http") + "/api/downloaders/" + testDownloaderID + "/session",
		JoinedAt:     time.Now().UTC(),
		Source:       node.SourceCloud,
		AttachmentID: "att-1",
	}
	attB := node.Attachment{
		InstanceURL:  instB.srv.URL,
		DownloaderID: testDownloaderID,
		SessionURL:   "ws" + strings.TrimPrefix(instB.srv.URL, "http") + "/api/downloaders/" + testDownloaderID + "/session",
		JoinedAt:     time.Now().UTC(),
		Source:       node.SourceCloud,
		AttachmentID: "att-2",
	}
	store := node.OpenAttachments(stateDir)
	for _, item := range []node.Attachment{attA, attB} {
		if err := store.Save(item); err != nil {
			t.Fatal(err)
		}
	}
	keyA := sessions.AttachmentKey(attA.InstanceURL, attA.DownloaderID)
	keyB := sessions.AttachmentKey(attB.InstanceURL, attB.DownloaderID)
	writeBytes(t, filepath.Join(downloadDir, keyA, "dl-shared", "movie.mkv"), []byte("att-1 shared"))
	writeBytes(t, filepath.Join(downloadDir, keyA, "dl-other", "movie.mkv"), []byte("att-1 other"))
	fileB := filepath.Join(downloadDir, keyB, "dl-shared", "movie.mkv")
	contentB := []byte("att-2's exact bytes")
	writeBytes(t, fileB, contentB)

	extra := func(cfg *nodeConfig) {
		cfg.StateDir = stateDir
		cfg.DownloadDir = downloadDir
		key, err := node.LoadOrCreateKey(cfg.StateDir)
		if err != nil {
			t.Fatal(err)
		}
		instB.mu.Lock()
		instB.joinedKey = key.Thumbprint()
		instB.mu.Unlock()
	}
	n, stop := startStoppableNode(t, service, extra)
	service.waitHello(t, 1)
	revoked := service.frames.wait(t, "attachment.revoked", func(f frame) bool {
		return f.str("type") == protocol.TypeAttachmentRevoked
	})
	if revoked.str("attachmentId") != "att-1" || revoked.num("status") != http.StatusUnauthorized {
		t.Fatalf("attachment.revoked = %v, want att-1 with 401", revoked)
	}
	waitUntil(t, "att-1's directory is removed", func() bool {
		_, err := os.Lstat(filepath.Join(downloadDir, keyA))
		return os.IsNotExist(err)
	})
	waitUntil(t, "att-1 is gone from the attachments file", func() bool {
		items, err := n.attachments.List()
		return err == nil && len(items) == 1 && items[0].AttachmentID == "att-2"
	})
	waitUntil(t, "the detached record lists nothing", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	if got := service.frames.all(func(f frame) bool {
		return f.str("type") == protocol.TypeAttachmentRevoked
	}); len(got) != 1 {
		t.Fatalf("attachment.revoked frames = %v, want one", got)
	}
	if data, err := os.ReadFile(fileB); err != nil || !bytes.Equal(data, contentB) {
		t.Fatalf("att-2's file = %q, %v, want its exact bytes", data, err)
	}

	stop()
	_, _ = startStoppableNode(t, service, extra)
	hello := service.waitHello(t, 2)
	want := protocol.CloudAttachment{AttachmentID: "att-2", InstanceURL: instB.srv.URL, DownloaderID: testDownloaderID}
	if len(hello.Attachments) != 1 || hello.Attachments[0] != want {
		t.Fatalf("node.hello after restart lists %+v, want only %+v", hello.Attachments, want)
	}
	if _, err := os.Lstat(filepath.Join(downloadDir, keyA)); !os.IsNotExist(err) {
		t.Fatalf("att-1's directory exists after restart: %v", err)
	}
	if data, err := os.ReadFile(fileB); err != nil || !bytes.Equal(data, contentB) {
		t.Fatalf("att-2's file after restart = %q, %v, want its exact bytes", data, err)
	}
}

func TestRefusalOfARunningNodeRemovesItsDownloads(t *testing.T) {
	pausedContent := bytes.Repeat([]byte("p"), 64*4096)
	activeContent := bytes.Repeat([]byte("a"), 256*4096)
	inst := newFakeInstance(t,
		&fakeTask{id: "dl-paused", content: pausedContent, chunkDelay: 10 * time.Millisecond},
		&fakeTask{id: "dl-active", content: activeContent, chunkDelay: 100 * time.Millisecond},
	)
	service := newFakeService(t)
	n := startNode(t, service, nil)
	service.waitHello(t, 1)
	if result := joinThroughService(t, service, inst, "req-1", testJoinCode); !result.flag("ok") {
		t.Fatalf("join.result = %v", result)
	}
	startTask(t, service, inst, "dl-paused", false)
	inst.frames.wait(t, "some of dl-paused downloaded", func(f frame) bool {
		return f.str("type") == protocol.TypeTaskProgress && f.str("downloadId") == "dl-paused" && f.num("downloadedBytes") > 0
	})
	inst.send(t, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "dl-paused"})
	inst.frames.wait(t, "task.paused", func(f frame) bool {
		return f.str("type") == protocol.TypeTaskPaused && f.str("downloadId") == "dl-paused"
	})
	service.frames.wait(t, "the paused usage.report of dl-paused", func(f frame) bool {
		return f.str("type") == protocol.TypeUsageReport && f.str("downloadId") == "dl-paused" && f.str("state") == protocol.TaskStatePaused
	})
	dir := filepath.Join(n.cfg.DownloadDir, sessions.AttachmentKey(inst.srv.URL, testDownloaderID))
	hasData := func(taskDir string) bool {
		entries, err := os.ReadDir(taskDir)
		if err != nil || len(entries) == 0 {
			return false
		}
		info, err := entries[0].Info()
		return err == nil && info.Size() > 0
	}
	waitUntil(t, "dl-paused has data on disk", func() bool {
		return hasData(filepath.Join(dir, "dl-paused"))
	})
	startTask(t, service, inst, "dl-active", false)
	waitUntil(t, "dl-active has data on disk", func() bool {
		return hasData(filepath.Join(dir, "dl-active"))
	})

	inst.revoke()
	service.frames.wait(t, "the final usage.report of dl-paused", usageOf("dl-paused", true))
	service.frames.wait(t, "the final usage.report of dl-active", usageOf("dl-active", true))
	revoked := service.frames.wait(t, "attachment.revoked", func(f frame) bool {
		return f.str("type") == protocol.TypeAttachmentRevoked
	})
	if revoked.str("attachmentId") != "att-1" || revoked.num("status") != http.StatusUnauthorized {
		t.Fatalf("attachment.revoked = %v, want att-1 with 401", revoked)
	}
	waitUntil(t, "the attachment list is empty", func() bool {
		items, err := n.attachments.List()
		return err == nil && len(items) == 0
	})
	waitUntil(t, "the attachment's directory is removed", func() bool {
		_, err := os.Stat(dir)
		return os.IsNotExist(err)
	})
	if got := inst.frames.all(func(f frame) bool {
		typ := f.str("type")
		return typ == protocol.TypeTaskAbort || typ == protocol.TypeTaskCancel || typ == protocol.TypeTaskFailed
	}); len(got) != 0 {
		t.Fatalf("the instance was told %v, want nothing", got)
	}
	if got := service.frames.all(func(f frame) bool {
		return f.str("type") == protocol.TypeAttachmentRevoked
	}); len(got) != 1 {
		t.Fatalf("attachment.revoked frames = %v, want one", got)
	}
}

func TestRefusalKeepsATorrentSeedingUntilItsLimit(t *testing.T) {
	const size = 4 << 20
	const pieceLength = 64 << 10
	seed := newLoopbackSeeder(t, size, pieceLength, 1<<20)
	inst := newFakeInstance(t, &fakeTask{id: "dl-torrent", magnet: seed.magnet})
	service := newFakeService(t)
	var keyDir string
	var leftDir string
	var torrentFile string
	n := startNode(t, service, func(cfg *nodeConfig) {
		cfg.Seed = engine.SeedPolicy{Time: 2 * time.Second}
		key := sessions.AttachmentKey(inst.srv.URL, testDownloaderID)
		keyDir = filepath.Join(cfg.DownloadDir, key)
		leftDir = filepath.Join(keyDir, "dl-left")
		torrentFile = filepath.Join(keyDir, "dl-torrent", seed.name)
		writeBytes(t, filepath.Join(leftDir, "movie.mkv"), []byte("left"))
	})
	service.waitHello(t, 1)
	if result := joinThroughService(t, service, inst, "req-1", testJoinCode); !result.flag("ok") {
		t.Fatalf("join.result = %v", result)
	}
	startTask(t, service, inst, "dl-torrent", false)
	waitUntil(t, "the torrent is archived", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.completed["dl-torrent"] })
	})
	service.frames.wait(t, "the final usage.report of dl-torrent", usageOf("dl-torrent", true))
	if _, err := os.Stat(torrentFile); err != nil {
		t.Fatalf("the archived torrent's file is not kept while seeding: %v", err)
	}

	inst.revoke()
	service.frames.wait(t, "attachment.revoked", func(f frame) bool {
		return f.str("type") == protocol.TypeAttachmentRevoked && f.str("attachmentId") == "att-1" && f.num("status") == http.StatusUnauthorized
	})
	waitUntil(t, "the leftover directory is removed", func() bool {
		_, err := os.Stat(leftDir)
		return os.IsNotExist(err)
	})
	if _, err := os.Stat(torrentFile); err != nil {
		t.Fatalf("the seeding torrent's file was removed before its limit: %v", err)
	}
	waitUntil(t, "the seeding torrent's directory is removed at its limit", func() bool {
		_, err := os.Stat(keyDir)
		return os.IsNotExist(err)
	})
	waitUntil(t, "the detached record lists nothing", func() bool {
		keys, err := n.attachments.Detached()
		return err == nil && len(keys) == 0
	})
}

// [spec: downloads/nodes/joined-again-as-new]
func TestJoiningAgainAsANewDownloaderRemovesTheOldDownloads(t *testing.T) {
	content := bytes.Repeat([]byte("r"), 64*4096)
	inst := newFakeInstance(t, &fakeTask{id: "dl-rejoin", content: content, chunkDelay: 10 * time.Millisecond})
	inst.assignOnConnect = true
	inst.downloaderID = "dl-old"
	stateDir := t.TempDir()
	downloadDir := t.TempDir()
	if err := runJoinCommand(t, stateDir, inst.srv.URL, testJoinCode); err != nil {
		t.Fatalf("first join: %v", err)
	}
	oldKey := sessions.AttachmentKey(inst.srv.URL, "dl-old")
	oldDir := filepath.Join(downloadDir, oldKey)
	extra := func(cfg *nodeConfig) {
		cfg.StateDir = stateDir
		cfg.DownloadDir = downloadDir
	}
	running, stop := startStoppableNode(t, nil, extra)
	waitUntil(t, "the old download has data on disk", func() bool {
		return dirHasBytes(filepath.Join(oldDir, "dl-rejoin"))
	})
	inst.mu.Lock()
	inst.downloaderID = "dl-new"
	inst.mu.Unlock()
	if err := runJoinCommand(t, stateDir, inst.srv.URL, testJoinCode); err != nil {
		t.Fatalf("second join: %v", err)
	}
	waitUntil(t, "the old downloader's directory is removed", func() bool {
		_, err := os.Lstat(oldDir)
		return os.IsNotExist(err)
	})
	items, err := running.attachments.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].DownloaderID != "dl-new" {
		t.Fatalf("attachments = %+v, want only dl-new", items)
	}
	waitUntil(t, "the download is archived through the new downloader", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.completed["dl-rejoin"] })
	})
	if !inst.state(func(i *fakeInstance) bool { return bytes.Equal(i.stored["dl-rejoin"], content) }) {
		t.Fatal("the storage did not get the whole download through the new downloader")
	}
	stop()
	waitUntil(t, "the old sessions are closed", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.conn == nil })
	})
	_, stopAgain := startStoppableNode(t, nil, extra)
	waitUntil(t, "the restarted node's session is open", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.conn != nil })
	})
	if _, err := os.Lstat(oldDir); !os.IsNotExist(err) {
		t.Fatalf("the old downloader's directory exists after restart: %v", err)
	}
	stopAgain()
}

// [spec: downloads/nodes/joined-again-as-new]
func TestJoiningAgainAfterAKillRemovesTheOldDownloads(t *testing.T) {
	instA := newFakeInstance(t)
	instB := newFakeInstance(t)
	stateDir := t.TempDir()
	downloadDir := t.TempDir()
	instA.downloaderID = "dl-old"
	instB.downloaderID = "dl-b"
	if err := runJoinCommand(t, stateDir, instA.srv.URL, testJoinCode); err != nil {
		t.Fatalf("join A: %v", err)
	}
	if err := runJoinCommand(t, stateDir, instB.srv.URL, testJoinCode); err != nil {
		t.Fatalf("join B: %v", err)
	}
	keyAOld := sessions.AttachmentKey(instA.srv.URL, "dl-old")
	keyB := sessions.AttachmentKey(instB.srv.URL, "dl-b")
	fileA1 := filepath.Join(downloadDir, keyAOld, "dl-shared", "movie.mkv")
	fileA2 := filepath.Join(downloadDir, keyAOld, "dl-other", "movie.mkv")
	fileB := filepath.Join(downloadDir, keyB, "dl-shared", "movie.mkv")
	writeBytes(t, fileA1, []byte("A old shared"))
	writeBytes(t, fileA2, []byte("A old other"))
	contentB := []byte("B exact bytes")
	writeBytes(t, fileB, contentB)
	instA.mu.Lock()
	instA.downloaderID = "dl-new"
	instA.mu.Unlock()
	if err := runJoinCommand(t, stateDir, instA.srv.URL, testJoinCode); err != nil {
		t.Fatalf("rejoin A: %v", err)
	}
	if _, err := os.Stat(fileA1); err != nil {
		t.Fatalf("A's old file is gone before the node starts: %v", err)
	}
	if _, err := os.Stat(fileA2); err != nil {
		t.Fatalf("A's old other file is gone before the node starts: %v", err)
	}
	if data, err := os.ReadFile(fileB); err != nil || !bytes.Equal(data, contentB) {
		t.Fatalf("B's file before the node starts = %q, %v, want its exact bytes", data, err)
	}
	extra := func(cfg *nodeConfig) {
		cfg.StateDir = stateDir
		cfg.DownloadDir = downloadDir
	}
	_, stop := startStoppableNode(t, nil, extra)
	waitUntil(t, "A's old directory is removed", func() bool {
		_, err := os.Lstat(filepath.Join(downloadDir, keyAOld))
		return os.IsNotExist(err)
	})
	if data, err := os.ReadFile(fileB); err != nil || !bytes.Equal(data, contentB) {
		t.Fatalf("B's file = %q, %v, want its exact bytes", data, err)
	}
	stop()
	waitUntil(t, "the old sessions are closed", func() bool {
		return instA.state(func(i *fakeInstance) bool { return i.conn == nil }) &&
			instB.state(func(i *fakeInstance) bool { return i.conn == nil })
	})
	_, stopAgain := startStoppableNode(t, nil, extra)
	waitUntil(t, "both restarted sessions are open", func() bool {
		return instA.state(func(i *fakeInstance) bool { return i.conn != nil }) &&
			instB.state(func(i *fakeInstance) bool { return i.conn != nil })
	})
	if _, err := os.Lstat(filepath.Join(downloadDir, keyAOld)); !os.IsNotExist(err) {
		t.Fatalf("A's old directory exists after restart: %v", err)
	}
	if data, err := os.ReadFile(fileB); err != nil || !bytes.Equal(data, contentB) {
		t.Fatalf("B's file after restart = %q, %v, want its exact bytes", data, err)
	}
	stopAgain()
}

// [spec: downloads/nodes/joined-again-as-new]
func TestAFailedRejoinKeepsTheOldDownloads(t *testing.T) {
	inst := newFakeInstance(t)
	inst.downloaderID = "dl-old"
	stateDir := t.TempDir()
	downloadDir := t.TempDir()
	if err := runJoinCommand(t, stateDir, inst.srv.URL, testJoinCode); err != nil {
		t.Fatalf("join: %v", err)
	}
	key := sessions.AttachmentKey(inst.srv.URL, "dl-old")
	file := filepath.Join(downloadDir, key, "dl-shared", "movie.mkv")
	content := []byte("old exact bytes")
	writeBytes(t, file, content)
	before, err := os.ReadFile(filepath.Join(stateDir, "attachments.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := runJoinCommand(t, stateDir, inst.srv.URL, "akj_wrong"); err == nil {
		t.Fatal("join with a wrong code succeeded")
	}
	after, err := os.ReadFile(filepath.Join(stateDir, "attachments.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(after, before) {
		t.Fatalf("attachments.json changed after a failed join:\n%s\nwant:\n%s", after, before)
	}
	extra := func(cfg *nodeConfig) {
		cfg.StateDir = stateDir
		cfg.DownloadDir = downloadDir
	}
	running, stop := startStoppableNode(t, nil, extra)
	inst.waitSession(t)
	if data, err := os.ReadFile(file); err != nil || !bytes.Equal(data, content) {
		t.Fatalf("the attachment's file = %q, %v, want its exact bytes", data, err)
	}
	keys, err := running.attachments.Detached()
	if err != nil || len(keys) != 0 {
		t.Fatalf("detached record = %v, %v, want empty", keys, err)
	}
	stop()
}

// [spec: downloads/nodes/joined-again-as-new]
func TestARejoinKeepsATorrentSeedingUntilItsLimit(t *testing.T) {
	const size = 4 << 20
	const pieceLength = 64 << 10
	seed := newLoopbackSeeder(t, size, pieceLength, 1<<20)
	inst := newFakeInstance(t, &fakeTask{id: "dl-torrent", magnet: seed.magnet})
	inst.downloaderID = "dl-old"
	stateDir := t.TempDir()
	downloadDir := t.TempDir()
	if err := runJoinCommand(t, stateDir, inst.srv.URL, testJoinCode); err != nil {
		t.Fatalf("join: %v", err)
	}
	key := sessions.AttachmentKey(inst.srv.URL, "dl-old")
	keyDir := filepath.Join(downloadDir, key)
	leftDir := filepath.Join(keyDir, "dl-left")
	torrentFile := filepath.Join(keyDir, "dl-torrent", seed.name)
	writeBytes(t, filepath.Join(leftDir, "movie.mkv"), []byte("left"))
	extra := func(cfg *nodeConfig) {
		cfg.StateDir = stateDir
		cfg.DownloadDir = downloadDir
		cfg.Seed = engine.SeedPolicy{Time: 2 * time.Second}
	}
	running, stop := startStoppableNode(t, nil, extra)
	inst.waitSession(t)
	inst.send(t, inst.assignment("dl-torrent"))
	waitUntil(t, "the torrent is archived", func() bool {
		return inst.state(func(i *fakeInstance) bool { return i.completed["dl-torrent"] })
	})
	if _, err := os.Stat(torrentFile); err != nil {
		t.Fatalf("the archived torrent's file is not kept while seeding: %v", err)
	}
	inst.mu.Lock()
	inst.downloaderID = "dl-new"
	inst.mu.Unlock()
	if err := runJoinCommand(t, stateDir, inst.srv.URL, testJoinCode); err != nil {
		t.Fatalf("rejoin: %v", err)
	}
	waitUntil(t, "the leftover directory is removed", func() bool {
		_, err := os.Stat(leftDir)
		return os.IsNotExist(err)
	})
	if _, err := os.Stat(torrentFile); err != nil {
		t.Fatalf("the seeding torrent's file was removed before its limit: %v", err)
	}
	waitUntil(t, "the seeding torrent's directory is removed at its limit", func() bool {
		_, err := os.Stat(keyDir)
		return os.IsNotExist(err)
	})
	waitUntil(t, "the detached record lists nothing", func() bool {
		keys, err := running.attachments.Detached()
		return err == nil && len(keys) == 0
	})
	stop()
}
