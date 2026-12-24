package wsclient

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/poll"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/coder/websocket"
)

type testHandler struct {
	welcomes chan protocol.HubWelcome
	assigns  chan protocol.TaskAssign
	cancels  chan protocol.TaskControl
	aborts   chan protocol.TaskControl
	wants    chan protocol.StreamWant
	controls chan protocol.TaskControl
	rpcs     chan protocol.RpcRequest
}

func newTestHandler() *testHandler {
	return &testHandler{
		welcomes: make(chan protocol.HubWelcome, 8),
		assigns:  make(chan protocol.TaskAssign, 8),
		cancels:  make(chan protocol.TaskControl, 8),
		aborts:   make(chan protocol.TaskControl, 8),
		wants:    make(chan protocol.StreamWant, 8),
		controls: make(chan protocol.TaskControl, 8),
		rpcs:     make(chan protocol.RpcRequest, 8),
	}
}

func (h *testHandler) OnWelcome(_ context.Context, msg protocol.HubWelcome) { h.welcomes <- msg }
func (h *testHandler) OnTaskAssign(_ context.Context, msg protocol.TaskAssign) {
	h.assigns <- msg
}
func (h *testHandler) OnTaskCancel(_ context.Context, msg protocol.TaskControl) {
	h.cancels <- msg
}
func (h *testHandler) OnPermitResult(context.Context, protocol.PermitResult)   {}
func (h *testHandler) OnStreamWant(_ context.Context, msg protocol.StreamWant) { h.wants <- msg }
func (h *testHandler) OnRPCRequest(_ context.Context, req protocol.RpcRequest) { h.rpcs <- req }

func (h *testHandler) OnTaskAbort(_ context.Context, msg protocol.TaskControl) {
	h.aborts <- msg
}

func (h *testHandler) OnTaskPause(_ context.Context, msg protocol.TaskControl)   { h.controls <- msg }
func (h *testHandler) OnTaskRefused(_ context.Context, msg protocol.TaskControl) { h.controls <- msg }

func TestClientConnectsHelloPingPongAndTaskSignaling(t *testing.T) {
	var authHeader atomic.Value
	var pingCount atomic.Int32
	inboundEvents := make(chan protocol.TaskMetadata, 4)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader.Store(r.Header.Get("Authorization"))
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")

		ctx := r.Context()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var hello protocol.WorkerHello
		if err := json.Unmarshal(data, &hello); err != nil || hello.Type != protocol.TypeWorkerHello {
			return
		}

		welcome, _ := json.Marshal(protocol.HubWelcome{
			Type:         protocol.TypeHubWelcome,
			DownloaderID: "dl-agent-1",
			ServerTime:   1700000000000,
		})
		_ = conn.Write(ctx, websocket.MessageText, welcome)

		assign, _ := json.Marshal(protocol.TaskAssign{
			Type:        protocol.TypeTaskAssign,
			DownloadID:  "task-1",
			StorageID:   "storage-1",
			UploadToken: "upl_123",
			Resource: protocol.TaskResource{
				SourceType: protocol.SourceTypeMagnet,
				URI:        "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
			},
		})
		_ = conn.Write(ctx, websocket.MessageText, assign)

		cancelMsg, _ := json.Marshal(protocol.TaskControl{
			Type:       protocol.TypeTaskCancel,
			DownloadID: "task-1",
			Reason:     "user requested",
		})
		_ = conn.Write(ctx, websocket.MessageText, cancelMsg)

		abortMsg, _ := json.Marshal(protocol.TaskControl{
			Type:       protocol.TypeTaskAbort,
			DownloadID: "task-2",
			Reason:     "quota exceeded",
		})
		_ = conn.Write(ctx, websocket.MessageText, abortMsg)

		for _, control := range []protocol.TaskControl{
			{Type: protocol.TypeTaskPause, DownloadID: "task-3"},
			{Type: protocol.TypeTaskRefused, DownloadID: "task-4", Reason: "rerouted"},
		} {
			data, _ := json.Marshal(control)
			_ = conn.Write(ctx, websocket.MessageText, data)
		}

		wantMsg, _ := json.Marshal(protocol.StreamWant{
			Type:       protocol.TypeStreamWant,
			DownloadID: "task-1",
			FileIdx:    2,
			Offset:     1 << 20,
			Length:     32 << 20,
		})
		_ = conn.Write(ctx, websocket.MessageText, wantMsg)

		for {
			_, frame, err := conn.Read(ctx)
			if err != nil {
				return
			}
			if string(frame) == "ping" {
				pingCount.Add(1)
				_ = conn.Write(ctx, websocket.MessageText, []byte("pong"))
				continue
			}
			var meta protocol.TaskMetadata
			if err := json.Unmarshal(frame, &meta); err == nil && meta.Type == protocol.TypeTaskMetadata {
				inboundEvents <- meta
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/downloaders/dl-agent-1/session"
	h := newTestHandler()
	client, err := New(Config{
		SessionURL:     wsURL,
		Authorize:      bearer("agt_secret"),
		AgentVersion:   "1.0.0",
		PingInterval:   30 * time.Millisecond,
		PongTimeout:    500 * time.Millisecond,
		InitialBackoff: 10 * time.Millisecond,
		MaxBackoff:     50 * time.Millisecond,
		JitterFn:       func() float64 { return 1.0 },
	}, h)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()

	select {
	case w := <-h.welcomes:
		if w.DownloaderID != "dl-agent-1" {
			t.Fatalf("unexpected welcome: %+v", w)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for hub.welcome")
	}

	if got := authHeader.Load(); got != "Bearer agt_secret" {
		t.Fatalf("Authorization header = %v, want Bearer agt_secret", got)
	}

	select {
	case a := <-h.assigns:
		if a.DownloadID != "task-1" || a.UploadToken != "upl_123" {
			t.Fatalf("unexpected assign: %+v", a)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for task.assign")
	}

	select {
	case cMsg := <-h.cancels:
		if cMsg.DownloadID != "task-1" {
			t.Fatalf("unexpected cancel: %+v", cMsg)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for task.cancel")
	}

	select {
	case aMsg := <-h.aborts:
		if aMsg.DownloadID != "task-2" {
			t.Fatalf("unexpected abort: %+v", aMsg)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for task.abort")
	}

	for _, want := range []protocol.TaskControl{
		{Type: protocol.TypeTaskPause, DownloadID: "task-3"},
		{Type: protocol.TypeTaskRefused, DownloadID: "task-4", Reason: "rerouted"},
	} {
		select {
		case got := <-h.controls:
			if got != want {
				t.Fatalf("control frame = %+v, want %+v", got, want)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for %s", want.Type)
		}
	}

	select {
	case w := <-h.wants:
		if w != (protocol.StreamWant{Type: protocol.TypeStreamWant, DownloadID: "task-1", FileIdx: 2, Offset: 1 << 20, Length: 32 << 20}) {
			t.Fatalf("unexpected stream.want: %+v", w)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stream.want")
	}

	if err := client.SendJSON(ctx, protocol.TaskMetadata{
		Type:       protocol.TypeTaskMetadata,
		DownloadID: "task-1",
		InfoHash:   "abcdef",
		TotalBytes: 1024,
	}); err != nil {
		t.Fatalf("SendJSON: %v", err)
	}

	select {
	case meta := <-inboundEvents:
		if meta.InfoHash != "abcdef" || meta.TotalBytes != 1024 {
			t.Fatalf("unexpected metadata received by hub: %+v", meta)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for task.metadata on hub")
	}

	poll.Require(t, 2*time.Second, "at least one ping frame", func() bool { return pingCount.Load() > 0 })

	cancel()
	<-runDone
}

func TestClientExponentialBackoffReconnect(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		if n < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		ctx := r.Context()
		_, _, _ = conn.Read(ctx)
		welcome, _ := json.Marshal(protocol.HubWelcome{
			Type:         protocol.TypeHubWelcome,
			DownloaderID: "dl-reconnect",
		})
		_ = conn.Write(ctx, websocket.MessageText, welcome)
		<-ctx.Done()
	}))
	defer srv.Close()

	var sleepMu sync.Mutex
	var sleeps []time.Duration
	var authorizations atomic.Int32

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/downloaders/dl-reconnect/session"
	h := newTestHandler()
	client, err := New(Config{
		SessionURL: wsURL,
		Authorize: func(context.Context) (http.Header, error) {
			authorizations.Add(1)
			return http.Header{"Dpop": []string{"proof"}}, nil
		},
		InitialBackoff: 100 * time.Millisecond,
		MaxBackoff:     500 * time.Millisecond,
		JitterFn:       func() float64 { return 1.0 },
		SleepFn: func(_ context.Context, d time.Duration) error {
			sleepMu.Lock()
			sleeps = append(sleeps, d)
			sleepMu.Unlock()
			return nil
		},
	}, h)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- client.Run(ctx) }()

	select {
	case w := <-h.welcomes:
		if w.DownloaderID != "dl-reconnect" {
			t.Fatalf("unexpected welcome: %+v", w)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for reconnect welcome")
	}

	cancel()
	<-done

	sleepMu.Lock()
	defer sleepMu.Unlock()
	if len(sleeps) < 2 {
		t.Fatalf("expected at least 2 backoff sleeps, got %v", sleeps)
	}
	if sleeps[0] != 100*time.Millisecond || sleeps[1] != 200*time.Millisecond {
		t.Fatalf("expected exponential backoff [100ms, 200ms], got %v", sleeps)
	}
	if got := authorizations.Load(); got < 3 {
		t.Fatalf("Authorize calls = %d, want one per dial (>= 3)", got)
	}
}

func TestClientStopsWhenTheSessionIsRefused(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		}))
		client, err := New(Config{
			SessionURL: "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/downloaders/dl/session",
			Authorize:  bearer("revoked"),
			SleepFn: func(context.Context, time.Duration) error {
				t.Fatal("a refused session must not be retried")
				return nil
			},
		}, newTestHandler())
		if err != nil {
			t.Fatalf("New: %v", err)
		}
		if err := client.Run(context.Background()); !errors.Is(err, ErrSessionRefused) || RefusedStatus(err) != status {
			t.Fatalf("status %d: Run error = %v, want ErrSessionRefused with its status", status, err)
		}
		srv.Close()
	}
}

func TestNewRequiresAuthorize(t *testing.T) {
	if _, err := New(Config{SessionURL: "ws://x"}, newTestHandler()); err == nil {
		t.Fatal("New without Authorize succeeded")
	}
}

type countingHandler struct {
	mu    sync.Mutex
	warns int
}

func (h *countingHandler) Enabled(_ context.Context, level slog.Level) bool {
	return level >= slog.LevelDebug
}
func (h *countingHandler) Handle(_ context.Context, r slog.Record) error {
	if r.Level == slog.LevelWarn {
		h.mu.Lock()
		h.warns++
		h.mu.Unlock()
	}
	return nil
}
func (h *countingHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *countingHandler) WithGroup(string) slog.Handler      { return h }

// [spec: downloads/nodes/reconnect-backoff]
func TestClientBacksOffAndQuietsPersistentFailures(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	var sleepMu sync.Mutex
	var sleeps []time.Duration
	handler := &countingHandler{}
	logger := slog.New(handler)

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/downloaders/dl-dead/session"
	client, err := New(Config{
		SessionURL:     wsURL,
		Authorize:      bearer("agt_secret"),
		InitialBackoff: 10 * time.Millisecond,
		MaxBackoff:     80 * time.Millisecond,
		JitterFn:       func() float64 { return 1.0 },
		Logger:         logger,
		SleepFn: func(_ context.Context, d time.Duration) error {
			sleepMu.Lock()
			sleeps = append(sleeps, d)
			sleepMu.Unlock()
			return nil
		},
	}, newTestHandler())
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- client.Run(ctx) }()

	poll.Require(t, 5*time.Second, "at least eight failed attempts", func() bool {
		sleepMu.Lock()
		defer sleepMu.Unlock()
		return len(sleeps) >= 8
	})
	cancel()
	<-done

	sleepMu.Lock()
	got := append([]time.Duration(nil), sleeps...)
	sleepMu.Unlock()
	want := []time.Duration{10, 20, 40, 80, 80, 80, 80, 80}
	for i := range want {
		if got[i] != want[i]*time.Millisecond {
			t.Fatalf("backoff = %v, want %v", got, []time.Duration{10 * time.Millisecond, 20 * time.Millisecond, 40 * time.Millisecond, 80 * time.Millisecond, 80 * time.Millisecond, 80 * time.Millisecond, 80 * time.Millisecond, 80 * time.Millisecond})
		}
	}

	handler.mu.Lock()
	warns := handler.warns
	handler.mu.Unlock()
	if warns != defaultWarnFailures {
		t.Fatalf("WARN logs = %d, want exactly %d before the failure is treated as persistent", warns, defaultWarnFailures)
	}
}

func bearer(token string) func(context.Context) (http.Header, error) {
	return func(context.Context) (http.Header, error) {
		return http.Header{"Authorization": []string{"Bearer " + token}}, nil
	}
}

func TestRefusedStatusIsZeroForOtherErrors(t *testing.T) {
	if got := RefusedStatus(errors.New("dial failed")); got != 0 {
		t.Fatalf("RefusedStatus = %d", got)
	}
}

func TestClientDropsFramesThatBreakTheSchemaAndGreetsWithItsProtocolVersion(t *testing.T) {
	hellos := make(chan map[string]any, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		ctx := r.Context()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var hello map[string]any
		_ = json.Unmarshal(data, &hello)
		hellos <- hello
		for _, frame := range []string{
			`{"type":"hub.welcome","downloaderId":"dl-agent-1","serverTime":1700000000000}`,
			`not json`,
			`{"type":"task.assign","downloadId":"task-broken"}`,
			`{"type":"task.cancel"}`,
			`{"type":"task.cancel","downloadId":42}`,
			`{"type":"stream.want","downloadId":"task-1","fileIdx":"one","offset":0,"length":1}`,
			`{"jsonrpc":"2.0","method":"aria2.tellStatus"}`,
			`{"jsonrpc":"1.0","id":"q0","method":"aria2.tellStatus"}`,
			`{"type":"task.cancel","downloadId":"task-ok","futureField":true}`,
			`{"jsonrpc":"2.0","id":"q1","method":"aria2.getGlobalStat","params":["token:x"]}`,
		} {
			_ = conn.Write(ctx, websocket.MessageText, []byte(frame))
		}
		<-ctx.Done()
	}))
	defer srv.Close()

	h := newTestHandler()
	client, err := New(Config{
		SessionURL: "ws" + strings.TrimPrefix(srv.URL, "http"),
		Authorize:  bearer("agt"),
		JitterFn:   func() float64 { return 1 },
	}, h)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = client.Run(ctx) }()

	hello := <-hellos
	if hello["protocolVersion"] != float64(protocol.CurrentProtocolVersion) {
		t.Fatalf("worker.hello = %v, want protocolVersion %d", hello, protocol.CurrentProtocolVersion)
	}
	select {
	case w := <-h.welcomes:
		if w.ProtocolVersion != 0 {
			t.Fatalf("a welcome without a version decoded as %d", w.ProtocolVersion)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a pre-RPC instance's welcome was not accepted")
	}
	select {
	case c := <-h.cancels:
		if c.DownloadID != "task-ok" {
			t.Fatalf("a frame that breaks the schema reached the node: %+v", c)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the valid task.cancel did not arrive")
	}
	select {
	case req := <-h.rpcs:
		if string(req.ID) != `"q1"` || req.Method != "aria2.getGlobalStat" {
			t.Fatalf("unexpected RPC request %+v", req)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the valid RPC request did not arrive")
	}
	if len(h.assigns) != 0 || len(h.wants) != 0 || len(h.cancels) != 0 || len(h.rpcs) != 0 {
		t.Fatalf("frames that break the schema reached the node: %d assigns, %d wants, %d cancels, %d rpcs", len(h.assigns), len(h.wants), len(h.cancels), len(h.rpcs))
	}
}

// [spec: downloads/nodes/version-and-commit-shown]
func TestClientHelloReportsTheCommitBesideTheVersion(t *testing.T) {
	hellos := make(chan protocol.WorkerHello, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		ctx := r.Context()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var hello protocol.WorkerHello
		_ = json.Unmarshal(data, &hello)
		hellos <- hello
		welcome, _ := json.Marshal(protocol.HubWelcome{
			Type:         protocol.TypeHubWelcome,
			DownloaderID: "dl-agent-1",
			ServerTime:   1700000000000,
		})
		_ = conn.Write(ctx, websocket.MessageText, welcome)
		<-ctx.Done()
	}))
	defer srv.Close()

	client, err := New(Config{
		SessionURL:   "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/downloaders/dl-agent-1/session",
		Authorize:    bearer("agt_secret"),
		AgentVersion: "1.2.0",
		AgentCommit:  "abc1234",
		JitterFn:     func() float64 { return 1.0 },
	}, newTestHandler())
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- client.Run(ctx) }()

	select {
	case hello := <-hellos:
		if hello.AgentVersion != "1.2.0" || hello.AgentCommit != "abc1234" {
			t.Fatalf("worker.hello = %+v, want agentVersion 1.2.0 and agentCommit abc1234", hello)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for worker.hello")
	}
	cancel()
	<-done
}

type helloGatedConn struct {
	net.Conn
	release <-chan struct{}
	writes  atomic.Int32
}

func (c *helloGatedConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	if c.writes.Add(1) == 2 && err == nil {
		<-c.release
	}
	return n, err
}

type welcomeCancellingHandler struct {
	*testHandler
	cancel context.CancelFunc
}

func (h *welcomeCancellingHandler) OnWelcome(context.Context, protocol.HubWelcome) { h.cancel() }

// [spec: downloads/hosted/node-runs-only-given-tasks]
func TestClientShutsDownPromptlyWhenCancelledBeforeItsReadWaits(t *testing.T) {
	releaseServer := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		ctx := r.Context()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var hello protocol.WorkerHello
		if json.Unmarshal(data, &hello) != nil || hello.Type != protocol.TypeWorkerHello {
			return
		}
		welcome, _ := json.Marshal(protocol.HubWelcome{
			Type:         protocol.TypeHubWelcome,
			DownloaderID: "dl-agent-1",
			ServerTime:   1700000000000,
		})
		_ = conn.Write(ctx, websocket.MessageText, welcome)
		<-releaseServer
	}))
	defer srv.Close()
	defer close(releaseServer)

	const trials = 16
	for i := range trials {
		ctx, cancel := context.WithCancel(context.Background())
		client, err := New(Config{
			SessionURL: "ws" + strings.TrimPrefix(srv.URL, "http"),
			Authorize:  bearer("agt_secret"),
		}, &welcomeCancellingHandler{testHandler: newTestHandler(), cancel: cancel})
		if err != nil {
			cancel()
			t.Fatalf("New: %v", err)
		}

		runDone := make(chan error, 1)
		go func() { runDone <- client.Run(ctx) }()

		select {
		case err := <-runDone:
			cancel()
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("trial %d: Run = %v, want context.Canceled", i, err)
			}
		case <-time.After(time.Second):
			cancel()
			t.Fatalf("trial %d: Run did not return promptly after its context was cancelled", i)
		}
	}
}

// [spec: downloads/hosted/node-runs-only-given-tasks]
func TestClientSendsWhatIsAskedWhileItsHelloIsBeingWritten(t *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseHello := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseHello()

	firsts := make(chan string, 1)
	seconds := make(chan struct {
		Type       string `json:"type"`
		DownloadID string `json:"downloadId"`
	}, 1)
	releaseServer := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		ctx := r.Context()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var first struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(data, &first)
		firsts <- first.Type

		_, data, err = conn.Read(ctx)
		if err != nil {
			return
		}
		var second struct {
			Type       string `json:"type"`
			DownloadID string `json:"downloadId"`
		}
		_ = json.Unmarshal(data, &second)
		seconds <- second
		<-releaseServer
	}))
	defer srv.Close()
	defer close(releaseServer)

	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := (&net.Dialer{}).DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &helloGatedConn{Conn: conn, release: release}, nil
		},
	}
	defer transport.CloseIdleConnections()

	client, err := New(Config{
		SessionURL: "ws" + strings.TrimPrefix(srv.URL, "http"),
		Authorize:  bearer("agt_secret"),
		HTTPClient: &http.Client{Transport: transport},
		JitterFn:   func() float64 { return 1.0 },
	}, newTestHandler())
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	defer func() {
		releaseHello()
		cancel()
		select {
		case <-runDone:
		case <-time.After(5 * time.Second):
			t.Error("Run did not return")
		}
	}()
	go func() { runDone <- client.Run(ctx) }()

	select {
	case got := <-firsts:
		if got != protocol.TypeWorkerHello {
			t.Fatalf("first frame = %q, want %q", got, protocol.TypeWorkerHello)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for worker.hello")
	}

	sendResult := make(chan error, 1)
	go func() {
		sendResult <- client.SendJSON(ctx, protocol.TaskControl{
			Type:       protocol.TypeTaskClaim,
			DownloadID: "dl-early",
		})
	}()

	select {
	case err := <-sendResult:
		t.Fatalf("SendJSON returned before the hello write finished: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	releaseHello()

	select {
	case err := <-sendResult:
		if err != nil {
			t.Fatalf("SendJSON after the hello: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for SendJSON to return")
	}

	select {
	case second := <-seconds:
		if second.Type != protocol.TypeTaskClaim || second.DownloadID != "dl-early" {
			t.Fatalf("second frame = %+v, want task.claim for dl-early", second)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for task.claim")
	}
}

func TestClientSendsNothingBeforeItsHello(t *testing.T) {
	const connections = 20
	firsts := make(chan string, connections)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		ctx := r.Context()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var frame struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(data, &frame)
		firsts <- frame.Type
		welcome, _ := json.Marshal(protocol.HubWelcome{Type: protocol.TypeHubWelcome, DownloaderID: "dl-hello-first"})
		_ = conn.Write(ctx, websocket.MessageText, welcome)
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := newTestHandler()
	go func() {
		for {
			select {
			case <-h.welcomes:
			case <-ctx.Done():
				return
			}
		}
	}()
	client, err := New(Config{
		SessionURL:     "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/downloaders/dl-hello-first/session",
		Authorize:      bearer("agt_secret"),
		InitialBackoff: time.Millisecond,
		MaxBackoff:     2 * time.Millisecond,
		WriteTimeout:   5 * time.Millisecond,
		JitterFn:       func() float64 { return 1.0 },
		SleepFn:        func(context.Context, time.Duration) error { return nil },
	}, h)
	if err != nil {
		t.Fatal(err)
	}
	var senders sync.WaitGroup
	for range 4 {
		senders.Add(1)
		go func() {
			defer senders.Done()
			for ctx.Err() == nil {
				_ = client.SendJSON(ctx, protocol.TaskControl{
					Type:       protocol.TypeTaskAbort,
					DownloadID: "task-1",
					Reason:     "pause_expired",
				})
			}
		}()
	}
	done := make(chan error, 1)
	go func() { done <- client.Run(ctx) }()

	for i := 0; i < connections; i++ {
		select {
		case got := <-firsts:
			if got != protocol.TypeWorkerHello {
				t.Fatalf("connection %d: first frame = %q, want %q", i+1, got, protocol.TypeWorkerHello)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for connection %d", i+1)
		}
	}
	cancel()
	senders.Wait()
	<-done
}
