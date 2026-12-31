package wsclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"runtime"
	"sync"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/coder/websocket"
)

const (
	defaultPingInterval   = 25 * time.Second
	defaultPongTimeout    = 10 * time.Second
	defaultInitialBackoff = 1 * time.Second
	defaultMaxBackoff     = 10 * time.Minute
	defaultWriteTimeout   = 15 * time.Second
	defaultWarnFailures   = 4
)

type Handler interface {
	OnWelcome(ctx context.Context, msg protocol.HubWelcome)
	OnTaskAssign(ctx context.Context, msg protocol.TaskAssign)
	OnTaskCancel(ctx context.Context, msg protocol.TaskControl)
	OnTaskAbort(ctx context.Context, msg protocol.TaskControl)
	OnTaskPause(ctx context.Context, msg protocol.TaskControl)
	OnTaskRefused(ctx context.Context, msg protocol.TaskControl)
	OnStreamWant(ctx context.Context, msg protocol.StreamWant)
	OnPermitResult(ctx context.Context, msg protocol.PermitResult)
	OnRPCRequest(ctx context.Context, req protocol.RpcRequest)
}

var ErrSessionRefused = errors.New("session refused")

type RefusedError struct {
	URL    string
	Status int
}

func (e *RefusedError) Error() string {
	return fmt.Sprintf("dial %s (status %d): %v", e.URL, e.Status, ErrSessionRefused)
}

func (e *RefusedError) Is(target error) bool { return target == ErrSessionRefused }

func RefusedStatus(err error) int {
	var refused *RefusedError
	if errors.As(err, &refused) {
		return refused.Status
	}
	return 0
}

type Config struct {
	SessionURL     string
	Authorize      func(ctx context.Context) (http.Header, error)
	AgentVersion   string
	AgentCommit    string
	Capabilities   []string
	HTTPClient     *http.Client
	PingInterval   time.Duration
	PongTimeout    time.Duration
	InitialBackoff time.Duration
	MaxBackoff     time.Duration
	WriteTimeout   time.Duration
	Logger         *slog.Logger

	SleepFn  func(ctx context.Context, d time.Duration) error
	JitterFn func() float64
}

type Client struct {
	cfg     Config
	handler Handler
	logger  *slog.Logger

	connMu  sync.RWMutex
	writeMu sync.Mutex
	conn    *websocket.Conn
}

func New(cfg Config, handler Handler) (*Client, error) {
	if cfg.SessionURL == "" {
		return nil, errors.New("SessionURL is required")
	}
	if cfg.Authorize == nil {
		return nil, errors.New("Authorize is required")
	}
	if handler == nil {
		return nil, errors.New("handler is required")
	}
	if cfg.PingInterval <= 0 {
		cfg.PingInterval = defaultPingInterval
	}
	if cfg.PongTimeout <= 0 {
		cfg.PongTimeout = defaultPongTimeout
	}
	if cfg.InitialBackoff <= 0 {
		cfg.InitialBackoff = defaultInitialBackoff
	}
	if cfg.MaxBackoff <= 0 {
		cfg.MaxBackoff = defaultMaxBackoff
	}
	if cfg.WriteTimeout <= 0 {
		cfg.WriteTimeout = defaultWriteTimeout
	}
	if len(cfg.Capabilities) == 0 {
		cfg.Capabilities = []string{
			protocol.SourceTypeMagnet,
			protocol.SourceTypeTorrentURL,
			protocol.SourceTypeHTTP,
			"multipart_upload",
			"content_range_upload",
			"upload_test",
		}
	}
	if cfg.AgentVersion == "" {
		cfg.AgentVersion = "dev"
	}
	if cfg.AgentCommit == "" {
		cfg.AgentCommit = "unknown"
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.SleepFn == nil {
		cfg.SleepFn = sleepWithContext
	}
	if cfg.JitterFn == nil {
		cfg.JitterFn = func() float64 {
			return 0.75 + rand.Float64()*0.5
		}
	}
	return &Client{
		cfg:     cfg,
		handler: handler,
		logger:  cfg.Logger,
	}, nil
}

func (c *Client) Run(ctx context.Context) error {
	backoff := c.cfg.InitialBackoff
	failures := 0
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		welcomed, err := c.runOnce(ctx)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, ErrSessionRefused) {
			return err
		}

		if welcomed {
			backoff = c.cfg.InitialBackoff
			failures = 0
		} else {
			failures++
		}

		delay := c.applyJitter(backoff)
		c.logReconnect(err, failures, delay)

		if sleepErr := c.cfg.SleepFn(ctx, delay); sleepErr != nil {
			return sleepErr
		}

		backoff = min(backoff*2, c.cfg.MaxBackoff)
	}
}

func (c *Client) logReconnect(err error, failures int, delay time.Duration) {
	if failures <= defaultWarnFailures {
		c.logger.Warn("websocket session disconnected, scheduling reconnect",
			"error", err,
			"retryIn", delay.String(),
		)
		return
	}
	c.logger.Debug("websocket session still unreachable; reconnecting quietly",
		"error", err,
		"failures", failures,
		"retryIn", delay.String(),
	)
}

func (c *Client) SendJSON(ctx context.Context, msg any) error {
	payload, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("marshal outbound message: %w", err)
	}
	return c.writeText(ctx, payload)
}

func (c *Client) writeText(ctx context.Context, payload []byte) error {
	c.connMu.RLock()
	conn := c.conn
	c.connMu.RUnlock()
	if conn == nil {
		return errors.New("websocket not connected")
	}

	writeCtx, cancel := context.WithTimeout(ctx, c.cfg.WriteTimeout)
	defer cancel()

	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return conn.Write(writeCtx, websocket.MessageText, payload)
}

func (c *Client) runOnce(ctx context.Context) (bool, error) {
	header, err := c.cfg.Authorize(ctx)
	if err != nil {
		return false, fmt.Errorf("authorize session: %w", err)
	}
	dialOpts := &websocket.DialOptions{
		HTTPClient: c.cfg.HTTPClient,
		HTTPHeader: header,
	}

	conn, resp, err := websocket.Dial(ctx, c.cfg.SessionURL, dialOpts)
	if err != nil {
		if resp != nil {
			if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
				return false, &RefusedError{URL: c.cfg.SessionURL, Status: resp.StatusCode}
			}
			return false, fmt.Errorf("dial %s (status %d): %w", c.cfg.SessionURL, resp.StatusCode, err)
		}
		return false, fmt.Errorf("dial %s: %w", c.cfg.SessionURL, err)
	}
	conn.SetReadLimit(4 * 1024 * 1024)

	hello := protocol.WorkerHello{
		Type:            protocol.TypeWorkerHello,
		ProtocolVersion: protocol.CurrentProtocolVersion,
		AgentVersion:    c.cfg.AgentVersion,
		AgentCommit:     c.cfg.AgentCommit,
		Capabilities:    c.cfg.Capabilities,
		Platform:        runtime.GOOS + "/" + runtime.GOARCH,
	}
	payload, err := json.Marshal(hello)
	if err != nil {
		_ = conn.Close(websocket.StatusInternalError, "send worker.hello")
		return false, fmt.Errorf("send worker.hello: %w", err)
	}
	c.writeMu.Lock()
	c.setConn(conn)
	writeCtx, cancelWrite := context.WithTimeout(ctx, c.cfg.WriteTimeout)
	err = conn.Write(writeCtx, websocket.MessageText, payload)
	cancelWrite()
	c.writeMu.Unlock()
	if err != nil {
		c.clearConn(conn)
		_ = conn.Close(websocket.StatusInternalError, "send worker.hello")
		return false, fmt.Errorf("send worker.hello: %w", err)
	}

	defer func() {
		c.clearConn(conn)
		if ctx.Err() != nil {
			_ = conn.CloseNow()
			return
		}
		_ = conn.Close(websocket.StatusNormalClosure, "shutdown")
	}()

	sessionCtx, cancelSession := context.WithCancel(ctx)
	defer cancelSession()

	pongCh := make(chan struct{}, 1)
	pingErrCh := make(chan error, 1)
	go func() {
		pingErrCh <- c.pingLoop(sessionCtx, pongCh)
	}()

	welcomed := false
	for {
		msgType, data, err := conn.Read(sessionCtx)
		if err != nil {
			cancelSession()
			select {
			case pingErr := <-pingErrCh:
				if pingErr != nil && ctx.Err() == nil {
					return welcomed, pingErr
				}
			default:
			}
			return welcomed, err
		}
		if msgType != websocket.MessageText {
			continue
		}

		text := string(data)
		if text == "pong" {
			select {
			case pongCh <- struct{}{}:
			default:
			}
			continue
		}
		if text == "ping" {
			_ = c.writeText(sessionCtx, []byte("pong"))
			continue
		}

		frame, err := protocol.Decode(protocol.InstanceToNodeFrames, data)
		if err != nil {
			c.logger.Warn("dropping a hub frame that breaks the channel schema", "error", err)
			continue
		}
		if frame.Type == protocol.TypeHubWelcome {
			welcomed = true
		}
		c.dispatch(ctx, frame)
	}
}

func (c *Client) dispatch(ctx context.Context, frame protocol.Frame) {
	if frame.RPC {
		var req protocol.RpcRequest
		if decode(c.logger, frame, &req) {
			c.handler.OnRPCRequest(ctx, req)
		}
		return
	}
	switch frame.Type {
	case protocol.TypeHubWelcome:
		var msg protocol.HubWelcome
		if decode(c.logger, frame, &msg) {
			c.logger.Info("connected to DownloaderHub",
				"downloaderId", msg.DownloaderID,
				"serverTime", msg.ServerTime,
				"protocolVersion", msg.ProtocolVersion,
			)
			c.handler.OnWelcome(ctx, msg)
		}
	case protocol.TypeHubError:
		var msg protocol.HubError
		if decode(c.logger, frame, &msg) {
			c.logger.Warn("received hub.error", "detail", msg.Detail)
		}
	case protocol.TypeTaskAssign:
		var msg protocol.TaskAssign
		if decode(c.logger, frame, &msg) {
			c.handler.OnTaskAssign(ctx, msg)
		}
	case protocol.TypeStreamWant:
		var msg protocol.StreamWant
		if decode(c.logger, frame, &msg) {
			c.handler.OnStreamWant(ctx, msg)
		}
	case protocol.TypePermitResult:
		var msg protocol.PermitResult
		if decode(c.logger, frame, &msg) {
			c.handler.OnPermitResult(ctx, msg)
		}
	case protocol.TypeTaskCancel, protocol.TypeTaskAbort, protocol.TypeTaskPause, protocol.TypeTaskRefused:
		var msg protocol.TaskControl
		if !decode(c.logger, frame, &msg) {
			return
		}
		switch frame.Type {
		case protocol.TypeTaskCancel:
			c.handler.OnTaskCancel(ctx, msg)
		case protocol.TypeTaskAbort:
			c.handler.OnTaskAbort(ctx, msg)
		case protocol.TypeTaskPause:
			c.handler.OnTaskPause(ctx, msg)
		default:
			c.handler.OnTaskRefused(ctx, msg)
		}
	default:
		c.logger.Debug("ignoring a hub message the node does not handle", "type", frame.Type)
	}
}

func decode(logger *slog.Logger, frame protocol.Frame, into any) bool {
	if err := json.Unmarshal(frame.Raw, into); err != nil {
		logger.Warn("failed to decode a hub frame", "type", frame.Type, "error", err)
		return false
	}
	return true
}

func (c *Client) pingLoop(ctx context.Context, pongCh <-chan struct{}) error {
	ticker := time.NewTicker(c.cfg.PingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			select {
			case <-pongCh:
			default:
			}
			if err := c.writeText(ctx, []byte("ping")); err != nil {
				return fmt.Errorf("send ping: %w", err)
			}
			timer := time.NewTimer(c.cfg.PongTimeout)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil
			case <-pongCh:
				timer.Stop()
			case <-timer.C:
				return fmt.Errorf("pong timeout after %s", c.cfg.PongTimeout)
			}
		}
	}
}

func (c *Client) applyJitter(d time.Duration) time.Duration {
	if c.cfg.JitterFn == nil {
		return d
	}
	scaled := time.Duration(float64(d) * c.cfg.JitterFn())
	if scaled <= 0 {
		return d
	}
	return scaled
}

func (c *Client) setConn(conn *websocket.Conn) {
	c.connMu.Lock()
	c.conn = conn
	c.connMu.Unlock()
}

func (c *Client) clearConn(conn *websocket.Conn) {
	c.connMu.Lock()
	if c.conn == conn {
		c.conn = nil
	}
	c.connMu.Unlock()
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
