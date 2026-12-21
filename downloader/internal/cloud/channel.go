package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/runner"
	"github.com/bonaysoft/airtrove/downloader/internal/sessions"
)

const (
	defaultUsageInterval  = 15 * time.Second
	defaultPingInterval   = 25 * time.Second
	defaultPongTimeout    = 10 * time.Second
	defaultInitialBackoff = time.Second
	defaultMaxBackoff     = 60 * time.Second
	writeTimeout          = 15 * time.Second
	joinTimeout           = 60 * time.Second
	outboxLimit           = 4096
)

type Sessions interface {
	aria2.Source
	Claim(ctx context.Context, attachmentID, downloadID string) error
	Usage() []sessions.TaskUsage
	Abort(attachmentID, downloadID, reason string) bool
	Detach(attachmentID string) (bool, error)
	Nudge()
}

type Config struct {
	URL         string
	Token       string
	Key         *node.Key
	Attachments *node.Attachments
	NodeInfo    node.NodeInfo
	HTTPClient  *http.Client
	Logger      *slog.Logger

	UsageInterval  time.Duration
	PingInterval   time.Duration
	PongTimeout    time.Duration
	InitialBackoff time.Duration
	MaxBackoff     time.Duration
}

type Channel struct {
	cfg        Config
	sessionURL string
	logger     *slog.Logger

	mu       sync.Mutex
	outbox   [][]byte
	reported map[taskKey]runner.Usage
	kick     chan struct{}
	writeMu  sync.Mutex
	joins    sync.WaitGroup
	welcomed atomic.Bool
	live     atomic.Bool
}

type taskKey struct{ attachmentID, downloadID string }

func ParseConfig(cloudURL, nodeToken string) (Config, bool, error) {
	cloudURL, nodeToken = strings.TrimSpace(cloudURL), strings.TrimSpace(nodeToken)
	if cloudURL == "" && nodeToken == "" {
		return Config{}, false, nil
	}
	if cloudURL == "" || nodeToken == "" {
		return Config{}, false, errors.New("CLOUD_URL and NODE_TOKEN must be set together")
	}
	u, err := url.Parse(cloudURL)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return Config{}, false, fmt.Errorf("CLOUD_URL %q must be an http(s) URL", cloudURL)
	}
	return Config{URL: strings.TrimRight(cloudURL, "/"), Token: nodeToken}, true, nil
}

func New(cfg Config) (*Channel, error) {
	if cfg.URL == "" || cfg.Token == "" {
		return nil, errors.New("URL and Token are required")
	}
	if cfg.Key == nil || cfg.Attachments == nil {
		return nil, errors.New("Key and Attachments are required")
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = http.DefaultClient
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.UsageInterval <= 0 {
		cfg.UsageInterval = defaultUsageInterval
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
	return &Channel{
		cfg:        cfg,
		sessionURL: strings.TrimRight(cfg.URL, "/") + "/nodes/session",
		logger:     cfg.Logger.With("channel", "cloud"),
		reported:   map[taskKey]runner.Usage{},
		kick:       make(chan struct{}, 1),
	}, nil
}

func (c *Channel) Welcomed() bool {
	return c.welcomed.Load()
}

func (c *Channel) Revoked(attachment node.Attachment, status int) {
	if attachment.Source != node.SourceCloud || attachment.AttachmentID == "" {
		return
	}
	c.deliver(protocol.AttachmentRevoked{Type: protocol.TypeAttachmentRevoked, AttachmentID: attachment.AttachmentID, Status: status})
}

func (c *Channel) TaskEnded(attachment node.Attachment, end runner.TaskEnd) {
	if attachment.Source != node.SourceCloud || attachment.AttachmentID == "" {
		return
	}
	c.mu.Lock()
	delete(c.reported, taskKey{attachment.AttachmentID, end.DownloadID})
	c.mu.Unlock()
	report := usageReport(attachment.AttachmentID, end.DownloadID, end.Usage, !end.Paused)
	if end.Paused {
		report.State = protocol.TaskStatePaused
	}
	c.deliver(report)
}

func (c *Channel) Released(attachment node.Attachment, downloadID, reason string) {
	if attachment.Source != node.SourceCloud || attachment.AttachmentID == "" {
		return
	}
	c.release(attachment.AttachmentID, downloadID, reason)
}

func (c *Channel) release(attachmentID, downloadID, reason string) {
	c.logger.Info("releasing a started task", "attachmentId", attachmentID, "downloadId", downloadID, "reason", reason)
	c.deliver(protocol.TaskReleased{Type: protocol.TypeTaskReleased, AttachmentID: attachmentID, DownloadID: downloadID, Reason: protocol.TaskReleasedReason(reason)})
}

func (c *Channel) start(ctx context.Context, msg protocol.TaskStart, nodeSessions Sessions) {
	c.logger.Info("task started by the hosted-download service", "attachmentId", msg.AttachmentID, "downloadId", msg.DownloadID, "resume", msg.Resume)
	err := nodeSessions.Claim(ctx, msg.AttachmentID, msg.DownloadID)
	switch {
	case err == nil:
	case errors.Is(err, sessions.ErrUnknownAttachment):
		c.release(msg.AttachmentID, msg.DownloadID, protocol.ReleasedUnknownAttachment)
	default:
		c.logger.Warn("cannot claim the task from its instance", "downloadId", msg.DownloadID, "error", err)
		c.release(msg.AttachmentID, msg.DownloadID, protocol.ReleasedInstanceUnreachable)
	}
}

func (c *Channel) Run(ctx context.Context, sessions Sessions) error {
	defer c.joins.Wait()
	backoff := c.cfg.InitialBackoff
	for {
		welcomed, err := c.runOnce(ctx, sessions)
		if ctx.Err() != nil {
			return nil
		}
		if welcomed {
			backoff = c.cfg.InitialBackoff
		}
		delay := time.Duration(float64(backoff) * (0.75 + rand.Float64()*0.5))
		var refused *refusedError
		if errors.As(err, &refused) {
			c.logger.Error("the hosted-download service refused this node; check NODE_TOKEN", "status", refused.status, "retryIn", delay.String())
		} else {
			c.logger.Warn("hosted-download channel disconnected", "error", err, "retryIn", delay.String())
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(delay):
		}
		backoff = min(backoff*2, c.cfg.MaxBackoff)
	}
}

type refusedError struct{ status int }

func (e *refusedError) Error() string { return fmt.Sprintf("refused with HTTP %d", e.status) }

func (c *Channel) runOnce(ctx context.Context, sessions Sessions) (bool, error) {
	proof, err := c.cfg.Key.Proof(http.MethodGet, c.sessionURL, time.Now())
	if err != nil {
		return false, err
	}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+c.cfg.Token)
	header.Set("DPoP", proof)
	conn, resp, err := websocket.Dial(ctx, c.sessionURL, &websocket.DialOptions{HTTPClient: c.cfg.HTTPClient, HTTPHeader: header})
	if err != nil {
		if resp != nil && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
			return false, &refusedError{status: resp.StatusCode}
		}
		return false, fmt.Errorf("dial %s: %w", c.sessionURL, err)
	}
	conn.SetReadLimit(1 << 20)
	defer conn.CloseNow()

	hello, err := c.hello(sessions)
	if err != nil {
		return false, err
	}
	if err := c.write(ctx, conn, hello); err != nil {
		return false, fmt.Errorf("send node.hello: %w", err)
	}
	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	c.live.Store(true)
	defer c.live.Store(false)
	pong := make(chan struct{}, 1)
	errs := make(chan error, 2)
	go func() { errs <- c.keepalive(sessionCtx, conn, pong) }()
	go func() { errs <- c.send(sessionCtx, conn, sessions) }()

	welcomed := false
	for {
		_, data, err := conn.Read(sessionCtx)
		if err != nil {
			cancel()
			select {
			case loopErr := <-errs:
				if loopErr != nil && ctx.Err() == nil {
					return welcomed, loopErr
				}
			default:
			}
			return welcomed, err
		}
		switch string(data) {
		case "pong":
			select {
			case pong <- struct{}{}:
			default:
			}
			continue
		case "ping":
			_ = c.write(sessionCtx, conn, []byte("pong"))
			continue
		}
		frame, err := protocol.Decode(protocol.CloudToNodeFrames, data)
		if err != nil {
			c.logger.Warn("dropping a frame that breaks the channel schema", "error", err)
			continue
		}
		if frame.RPC {
			c.answer(sessionCtx, conn, data, sessions)
			continue
		}
		switch frame.Type {
		case protocol.TypeCloudWelcome:
			var msg protocol.CloudWelcome
			_ = json.Unmarshal(data, &msg)
			welcomed = true
			c.welcomed.Store(true)
			c.logger.Info("connected to the hosted-download service", "nodeId", msg.NodeID)
		case protocol.TypeJoinRequest:
			var msg protocol.JoinRequest
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("failed to decode join.request", "error", err)
				continue
			}
			c.joins.Add(1)
			go func() {
				defer c.joins.Done()
				c.join(ctx, msg, sessions)
			}()
		case protocol.TypeDetachRequest:
			var msg protocol.DetachRequest
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("failed to decode detach.request", "error", err)
				continue
			}
			found, err := sessions.Detach(msg.AttachmentID)
			if err != nil {
				c.logger.Error("failed to forget the attachment", "attachmentId", msg.AttachmentID, "error", err)
				continue
			}
			c.logger.Info("detached", "attachmentId", msg.AttachmentID, "found", found)
		case protocol.TypeTaskStart:
			var msg protocol.TaskStart
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("failed to decode task.start", "error", err)
				continue
			}
			c.joins.Add(1)
			go func() {
				defer c.joins.Done()
				c.start(ctx, msg, sessions)
			}()
		case protocol.TypeTaskAbort:
			var msg protocol.CloudTaskAbort
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("failed to decode task.abort", "error", err)
				continue
			}
			running := sessions.Abort(msg.AttachmentID, msg.DownloadID, msg.Reason)
			c.logger.Info("task aborted by the hosted-download service", "attachmentId", msg.AttachmentID, "downloadId", msg.DownloadID, "reason", msg.Reason, "running", running)
		default:
			c.logger.Debug("ignoring an unknown frame", "type", frame.Type)
		}
	}
}

// [spec: downloads/hosted/cloud-told-of-finished-download]
func (c *Channel) Notify(notification protocol.RpcNotification) {
	if c.live.Load() {
		c.deliver(notification)
	}
}

// [spec: downloads/hosted/cloud-reads-every-download]
// [spec: downloads/hosted/cloud-write-refused]
func (c *Channel) answer(ctx context.Context, conn *websocket.Conn, data []byte, sessions Sessions) {
	var req protocol.RpcRequest
	if err := json.Unmarshal(data, &req); err != nil {
		c.logger.Warn("failed to decode an RPC request", "error", err)
		return
	}
	server := &aria2.Server{Source: sessions, Version: c.cfg.NodeInfo.AgentVersion, SessionID: aria2.GID(c.cfg.Key.Thumbprint())}
	c.joins.Add(1)
	go func() {
		defer c.joins.Done()
		out, err := json.Marshal(server.Respond(req))
		if err != nil {
			c.logger.Error("failed to encode an RPC response", "method", req.Method, "error", err)
			return
		}
		if err := c.write(ctx, conn, out); err != nil {
			c.logger.Debug("failed to send an RPC response", "method", req.Method, "error", err)
		}
	}()
}

func (c *Channel) hello(sessions Sessions) ([]byte, error) {
	items, err := c.cfg.Attachments.List()
	if err != nil {
		return nil, err
	}
	listed := []protocol.CloudAttachment{}
	for _, item := range items {
		if item.Source == node.SourceCloud && item.AttachmentID != "" {
			listed = append(listed, protocol.CloudAttachment{AttachmentID: item.AttachmentID, InstanceURL: item.InstanceURL, DownloaderID: item.DownloaderID})
		}
	}
	active := []protocol.CloudActiveTask{}
	if sessions != nil {
		for _, task := range sessions.Usage() {
			a := task.Attachment
			if a.Source == node.SourceCloud && a.AttachmentID != "" && task.DownloadID != "" {
				active = append(active, protocol.CloudActiveTask{AttachmentID: a.AttachmentID, DownloadID: task.DownloadID})
			}
		}
	}
	return json.Marshal(protocol.NodeHello{
		Type:              protocol.TypeNodeHello,
		ProtocolVersion:   protocol.CurrentProtocolVersion,
		NodeKeyThumbprint: c.cfg.Key.Thumbprint(),
		AgentVersion:      c.cfg.NodeInfo.AgentVersion,
		AgentCommit:       c.cfg.NodeInfo.AgentCommit,
		Platform:          c.cfg.NodeInfo.Platform,
		Attachments:       listed,
		ActiveTasks:       active,
	})
}

func (c *Channel) join(ctx context.Context, req protocol.JoinRequest, sessions Sessions) {
	log := c.logger.With("attachmentId", req.AttachmentID, "instance", req.InstanceURL)
	result := protocol.JoinResult{Type: protocol.TypeJoinResult, RequestID: req.RequestID, AttachmentID: req.AttachmentID}
	joinCtx, cancel := context.WithTimeout(ctx, joinTimeout)
	defer cancel()
	attachment, err := node.JoinCloud(joinCtx, c.cfg.HTTPClient, c.cfg.Key, req.InstanceURL, req.JoinURL, req.JoinCode, req.AttachmentID, c.cfg.NodeInfo, time.Now())
	if err == nil {
		err = c.cfg.Attachments.Save(attachment)
	}
	if err != nil {
		log.Error("join requested by the hosted-download service failed", "error", err)
		result.Error = err.Error()
	} else {
		log.Info("joined at the hosted-download service's request", "downloaderId", attachment.DownloaderID)
		result.OK = true
		result.DownloaderID = attachment.DownloaderID
		sessions.Nudge()
	}
	c.deliver(result)
}

func (c *Channel) deliver(msg any) {
	data, err := json.Marshal(msg)
	if err != nil {
		c.logger.Error("failed to encode a frame", "error", err)
		return
	}
	c.mu.Lock()
	if len(c.outbox) >= outboxLimit {
		c.logger.Warn("dropping the oldest undelivered frame; the channel has been down too long")
		c.outbox = c.outbox[1:]
	}
	c.outbox = append(c.outbox, data)
	c.mu.Unlock()
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

func (c *Channel) send(ctx context.Context, conn *websocket.Conn, sessions Sessions) error {
	ticker := time.NewTicker(c.cfg.UsageInterval)
	defer ticker.Stop()
	for {
		if err := c.flush(ctx, conn); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-c.kick:
		case <-ticker.C:
			if err := c.reportUsage(ctx, conn, sessions); err != nil {
				return err
			}
		}
	}
}

func (c *Channel) flush(ctx context.Context, conn *websocket.Conn) error {
	for {
		c.mu.Lock()
		if len(c.outbox) == 0 {
			c.mu.Unlock()
			return nil
		}
		next := c.outbox[0]
		c.mu.Unlock()
		if err := c.write(ctx, conn, next); err != nil {
			return err
		}
		c.mu.Lock()
		if len(c.outbox) > 0 {
			c.outbox = c.outbox[1:]
		}
		c.mu.Unlock()
	}
}

func (c *Channel) reportUsage(ctx context.Context, conn *websocket.Conn, sessions Sessions) error {
	tasks := sessions.Usage()
	defer c.forgetEnded(tasks)
	for _, task := range tasks {
		a := task.Attachment
		if a.Source != node.SourceCloud || a.AttachmentID == "" {
			continue
		}
		key := taskKey{a.AttachmentID, task.DownloadID}
		c.mu.Lock()
		last, seen := c.reported[key]
		c.mu.Unlock()
		moved := task.Usage.DownloadedBytes != last.DownloadedBytes || task.Usage.UploadedBytes != last.UploadedBytes
		if seen && !moved || !seen && task.Usage.DownloadedBytes == 0 && task.Usage.UploadedBytes == 0 {
			continue
		}
		data, err := json.Marshal(usageReport(a.AttachmentID, task.DownloadID, task.Usage, false))
		if err != nil {
			return err
		}
		if err := c.write(ctx, conn, data); err != nil {
			return err
		}
		c.mu.Lock()
		c.reported[key] = task.Usage
		c.mu.Unlock()
	}
	return nil
}

func (c *Channel) forgetEnded(running []sessions.TaskUsage) {
	keep := make(map[taskKey]bool, len(running))
	for _, task := range running {
		keep[taskKey{task.Attachment.AttachmentID, task.DownloadID}] = true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for key := range c.reported {
		if !keep[key] {
			delete(c.reported, key)
		}
	}
}

func (c *Channel) keepalive(ctx context.Context, conn *websocket.Conn, pong <-chan struct{}) error {
	ticker := time.NewTicker(c.cfg.PingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
		select {
		case <-pong:
		default:
		}
		if err := c.write(ctx, conn, []byte("ping")); err != nil {
			return fmt.Errorf("send ping: %w", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-pong:
		case <-time.After(c.cfg.PongTimeout):
			return fmt.Errorf("pong timeout after %s", c.cfg.PongTimeout)
		}
	}
}

func (c *Channel) write(ctx context.Context, conn *websocket.Conn, data []byte) error {
	writeCtx, cancel := context.WithTimeout(ctx, writeTimeout)
	defer cancel()
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return conn.Write(writeCtx, websocket.MessageText, data)
}

func usageReport(attachmentID, downloadID string, usage runner.Usage, final bool) protocol.UsageReport {
	return protocol.UsageReport{
		Type:            protocol.TypeUsageReport,
		AttachmentID:    attachmentID,
		DownloadID:      downloadID,
		DownloadedBytes: usage.DownloadedBytes,
		UploadedBytes:   usage.UploadedBytes,
		TotalBytes:      usage.TotalBytes,
		State:           protocol.TaskStateRunning,
		Final:           final,
	}
}
