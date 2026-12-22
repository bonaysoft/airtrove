package sessions

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
	"github.com/bonaysoft/airtrove/downloader/internal/hashcache"
	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/runner"
	"github.com/bonaysoft/airtrove/downloader/internal/wsclient"
)

const defaultPollInterval = 2 * time.Second

type Target struct {
	Key         string
	SessionURL  string
	InstanceURL string
	Source      string
	Authorize   func(ctx context.Context) (http.Header, error)
	Attachment  node.Attachment
}

type Config struct {
	Key           *node.Key
	Attachments   *node.Attachments
	DownloadDir   string
	ReportsDir    string
	PartSizeBytes int64
	Engine        runner.DownloadEngine
	Stream        runner.StreamEngine
	Uploader      runner.DirectUploader

	AgentVersion string
	AgentCommit  string
	PingInterval time.Duration
	PollInterval time.Duration
	Logger       *slog.Logger

	MaxConcurrentTasks int

	OnRevoked  func(attachment node.Attachment, status int)
	OnTaskEnd  func(attachment node.Attachment, end runner.TaskEnd)
	OnReleased func(attachment node.Attachment, downloadID, reason string)
	OnNotify   func(notification protocol.RpcNotification)

	Client func(*wsclient.Config)
}

type Manager struct {
	cfg    Config
	logger *slog.Logger
	gate   *runner.Gate

	mu         sync.Mutex
	running    map[string]*session
	refused    map[string]string
	heldAborts map[string][]heldAbort
	wg         sync.WaitGroup
	nudge      chan struct{}
}

type heldAbort struct {
	downloadID string
	reason     string
}

type session struct {
	target   Target
	identity string
	runner   *runner.Runner
	reports  *hashcache.Reporter
	cancel   context.CancelFunc
	done     chan struct{}
}

type TaskUsage struct {
	Attachment node.Attachment
	runner.TaskUsage
}

func New(cfg Config) (*Manager, error) {
	if cfg.Key == nil || cfg.Attachments == nil {
		return nil, errors.New("Key and Attachments are required")
	}
	if cfg.Engine == nil || cfg.Uploader == nil {
		return nil, errors.New("Engine and Uploader are required")
	}
	if strings.TrimSpace(cfg.DownloadDir) == "" {
		return nil, errors.New("DownloadDir is required")
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = defaultPollInterval
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Manager{
		cfg:        cfg,
		logger:     logger,
		gate:       runner.NewGate(cfg.MaxConcurrentTasks),
		running:    map[string]*session{},
		refused:    map[string]string{},
		heldAborts: map[string][]heldAbort{},
		nudge:      make(chan struct{}, 1),
	}, nil
}

func (m *Manager) Run(ctx context.Context) error {
	defer m.wg.Wait()
	ticker := time.NewTicker(m.cfg.PollInterval)
	defer ticker.Stop()
	waiting := false
	for {
		count, err := m.reconcile(ctx)
		if err != nil {
			m.logger.Error("failed to read attachments", "error", err)
		} else if count == 0 && !waiting {
			m.logger.Info("not joined to any instance yet; waiting for `downloader join` or AIRTROVE_URL + NODE_TOKEN")
			waiting = true
		} else if count > 0 {
			waiting = false
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		case <-m.nudge:
		}
	}
}

func (m *Manager) Nudge() {
	select {
	case m.nudge <- struct{}{}:
	default:
	}
}

func (m *Manager) Usage() []TaskUsage {
	m.mu.Lock()
	running := make([]*session, 0, len(m.running))
	for _, s := range m.running {
		running = append(running, s)
	}
	m.mu.Unlock()
	var out []TaskUsage
	for _, s := range running {
		for _, task := range s.runner.Usage() {
			out = append(out, TaskUsage{Attachment: s.target.Attachment, TaskUsage: task})
		}
	}
	return out
}

func (m *Manager) Downloads() []aria2.Download {
	var out []aria2.Download
	for _, s := range m.sessions() {
		out = append(out, s.runner.Downloads()...)
	}
	return out
}

func (m *Manager) StoppedTotal() int {
	total := 0
	for _, s := range m.sessions() {
		total += s.runner.StoppedTotal()
	}
	return total
}

func (m *Manager) DownloadDir() string {
	return m.cfg.DownloadDir
}

func (m *Manager) MaxConcurrentTasks() int {
	return m.gate.Cap()
}

func (m *Manager) Disk() (aria2.Disk, bool) {
	disk, err := aria2.DiskOf(m.cfg.DownloadDir)
	if err != nil {
		m.logger.Warn("cannot read the download directory's disk", "dir", m.cfg.DownloadDir, "error", err)
		return aria2.Disk{}, false
	}
	return disk, true
}

func (m *Manager) sessions() []*session {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*session, 0, len(m.running))
	for _, s := range m.running {
		out = append(out, s)
	}
	slices.SortFunc(out, func(a, b *session) int { return strings.Compare(a.target.Key, b.target.Key) })
	return out
}

var ErrUnknownAttachment = errors.New("no session for this attachment")

func (m *Manager) Claim(ctx context.Context, attachmentID, downloadID string) error {
	s := m.byAttachmentID(attachmentID)
	if s == nil {
		return ErrUnknownAttachment
	}
	return s.runner.Claim(ctx, downloadID)
}

func (m *Manager) Abort(attachmentID, downloadID, reason string) bool {
	if attachmentID == "" {
		return false
	}
	m.mu.Lock()
	for _, s := range m.running {
		a := s.target.Attachment
		if a.Source != node.SourceCloud || a.AttachmentID != attachmentID {
			continue
		}
		select {
		case <-s.done:
			continue
		default:
		}
		m.mu.Unlock()
		return s.runner.Abort(downloadID, reason)
	}
	if items, err := m.cfg.Attachments.List(); err == nil {
		for _, item := range items {
			if item.Source == node.SourceCloud && item.AttachmentID == attachmentID {
				m.heldAborts[attachmentID] = append(m.heldAborts[attachmentID], heldAbort{downloadID: downloadID, reason: reason})
				m.mu.Unlock()
				return true
			}
		}
	}
	m.mu.Unlock()
	return false
}

func (m *Manager) takeHeldAborts(attachment node.Attachment) []heldAbort {
	if attachment.Source != node.SourceCloud || attachment.AttachmentID == "" {
		return nil
	}
	held := m.heldAborts[attachment.AttachmentID]
	delete(m.heldAborts, attachment.AttachmentID)
	return held
}

func (m *Manager) Detach(attachmentID string) (bool, error) {
	s := m.byAttachmentID(attachmentID)
	if s != nil {
		s.runner.Detach()
	}
	m.mu.Lock()
	delete(m.heldAborts, attachmentID)
	m.mu.Unlock()
	found := false
	items, err := m.cfg.Attachments.List()
	if err != nil {
		return false, err
	}
	for _, item := range items {
		if attachmentID != "" && item.AttachmentID == attachmentID && item.Source == node.SourceCloud {
			found = true
			if err := m.cfg.Attachments.Drop(item); err != nil {
				return true, err
			}
		}
	}
	if s != nil {
		s.cancel()
	}
	return found || s != nil, nil
}

func (m *Manager) byAttachmentID(attachmentID string) *session {
	if attachmentID == "" {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.running {
		if a := s.target.Attachment; a.Source == node.SourceCloud && a.AttachmentID == attachmentID {
			return s
		}
	}
	return nil
}

func (m *Manager) Running() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	keys := make([]string, 0, len(m.running))
	for key, s := range m.running {
		select {
		case <-s.done:
		default:
			keys = append(keys, key)
		}
	}
	return keys
}

func (m *Manager) Busy() bool {
	m.mu.Lock()
	sessions := make([]*session, 0, len(m.running))
	for _, s := range m.running {
		sessions = append(sessions, s)
	}
	m.mu.Unlock()
	for _, s := range sessions {
		if s.runner.Busy() {
			return true
		}
	}
	return false
}

func (m *Manager) reconcile(ctx context.Context) (int, error) {
	targets, err := m.targets()
	if err != nil {
		return 0, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for key, s := range m.running {
		select {
		case <-s.done:
			delete(m.running, key)
			continue
		default:
		}
		if target, ok := targets[key]; !ok || identity(target) != s.identity {
			m.logger.Info("attachment removed or replaced; stopping its session", "instance", s.target.InstanceURL, "session", key)
			s.cancel()
			delete(m.running, key)
		}
	}
	for key, refusedIdentity := range m.refused {
		if target, ok := targets[key]; !ok || identity(target) != refusedIdentity {
			delete(m.refused, key)
		}
	}
	for key, target := range targets {
		if _, ok := m.running[key]; ok {
			continue
		}
		if _, ok := m.refused[key]; ok {
			continue
		}
		m.start(ctx, target)
	}
	return len(targets), nil
}

func (m *Manager) targets() (map[string]Target, error) {
	items, err := m.cfg.Attachments.List()
	if err != nil {
		return nil, err
	}
	targets := make(map[string]Target, len(items))
	for _, item := range items {
		target := AttachmentTarget(m.cfg.Key, item)
		targets[target.Key] = target
	}
	return targets, nil
}

func (m *Manager) start(parent context.Context, target Target) {
	ctx, cancel := context.WithCancel(parent)
	log := m.logger.With("instance", target.InstanceURL, "session", target.Key)
	runnerCfg := runner.Config{
		DownloadDir:   filepath.Join(m.cfg.DownloadDir, target.Key),
		Scope:         target.Key,
		Version:       m.cfg.AgentVersion,
		PartSizeBytes: m.cfg.PartSizeBytes,
		Logger:        log,
		Stream:        m.cfg.Stream,
		ClaimsOnly:    target.Source == node.SourceCloud,
		Gate:          m.gate,
	}
	s := &session{target: target, identity: identity(target), cancel: cancel, done: make(chan struct{})}
	s.reports = hashcache.NewReporter(hashcache.Config{
		Dir:    filepath.Join(m.cfg.ReportsDir, target.Key),
		Key:    m.cfg.Key,
		Logger: log,
	})
	runnerCfg.HashReports = s.reports
	attachment := target.Attachment
	if m.cfg.OnTaskEnd != nil {
		runnerCfg.OnTaskEnd = func(end runner.TaskEnd) { m.cfg.OnTaskEnd(attachment, end) }
	}
	runnerCfg.OnNotify = m.cfg.OnNotify
	if m.cfg.OnReleased != nil {
		runnerCfg.OnReleased = func(downloadID, reason string) { m.cfg.OnReleased(attachment, downloadID, reason) }
	}
	s.runner = runner.New(runnerCfg, m.cfg.Engine, m.cfg.Uploader)
	m.running[target.Key] = s
	held := m.takeHeldAborts(attachment)
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer close(s.done)
		defer cancel()
		for _, abort := range held {
			s.runner.Abort(abort.downloadID, abort.reason)
		}
		m.serve(ctx, s, log)
		m.discardReports(s, log)
	}()
}

func (m *Manager) discardReports(s *session, log *slog.Logger) {
	targets, err := m.targets()
	if err == nil {
		if _, kept := targets[s.target.Key]; kept {
			return
		}
		err = s.reports.Discard()
	}
	if err != nil {
		log.Warn("cannot drop the hash reports of a removed attachment", "error", err)
	}
}

type sessionHandler struct {
	*runner.Runner
	reports *hashcache.Reporter
}

func (h sessionHandler) OnWelcome(ctx context.Context, msg protocol.HubWelcome) {
	h.Runner.OnWelcome(ctx, msg)
	h.reports.OnWelcome()
}

func (h sessionHandler) OnPermitResult(_ context.Context, msg protocol.PermitResult) {
	h.reports.OnPermit(msg)
}

func (m *Manager) serve(ctx context.Context, s *session, log *slog.Logger) {
	target := s.target
	taskRunner := s.runner
	defer taskRunner.DropPaused()
	defer taskRunner.Wait()

	clientCfg := wsclient.Config{
		SessionURL:   target.SessionURL,
		Authorize:    target.Authorize,
		AgentVersion: m.cfg.AgentVersion,
		AgentCommit:  m.cfg.AgentCommit,
		PingInterval: m.cfg.PingInterval,
		Logger:       log,
	}
	if m.cfg.Client != nil {
		m.cfg.Client(&clientCfg)
	}
	client, err := wsclient.New(clientCfg, sessionHandler{Runner: taskRunner, reports: s.reports})
	if err != nil {
		log.Error("failed to initialize wsclient", "error", err)
		return
	}
	taskRunner.SetSender(client)
	log.Info("connecting", "sessionUrl", target.SessionURL, "source", target.Source)

	reporting, stopReporting := context.WithCancel(ctx)
	defer stopReporting()
	m.wg.Go(func() {
		s.reports.Run(reporting, func(ctx context.Context) error {
			return client.SendJSON(ctx, protocol.PermitRequest{Type: protocol.TypePermitRequest})
		})
	})

	err = client.Run(ctx)
	if ctx.Err() != nil {
		return
	}
	if errors.Is(err, wsclient.ErrSessionRefused) {
		m.refuse(s, wsclient.RefusedStatus(err), log)
		return
	}
	log.Error("session stopped", "error", err)
}

func (m *Manager) refuse(s *session, status int, log *slog.Logger) {
	m.markRefused(s)
	attachment := s.target.Attachment
	log.Error("the instance refused this node; dropping the attachment", "downloaderId", attachment.DownloaderID, "status", status)
	if err := m.cfg.Attachments.Drop(attachment); err != nil {
		log.Error("failed to drop the attachment", "error", err)
		return
	}
	if m.cfg.OnRevoked != nil {
		m.cfg.OnRevoked(attachment, status)
	}
}

func (m *Manager) markRefused(s *session) {
	m.mu.Lock()
	m.refused[s.target.Key] = s.identity
	m.mu.Unlock()
}

func AttachmentTarget(key *node.Key, attachment node.Attachment) Target {
	return Target{
		Key:         AttachmentKey(attachment.InstanceURL, attachment.DownloaderID),
		SessionURL:  attachment.SessionURL,
		InstanceURL: attachment.InstanceURL,
		Source:      attachment.Source,
		Attachment:  attachment,
		Authorize: func(context.Context) (http.Header, error) {
			proof, err := key.Proof(http.MethodGet, attachment.SessionURL, time.Now())
			if err != nil {
				return nil, err
			}
			header := http.Header{}
			header.Set("DPoP", proof)
			return header, nil
		},
	}
}

func AttachmentKey(instanceURL, downloaderID string) string {
	return safeName(instanceKey(instanceURL)) + "_" + safeName(downloaderID)
}

func identity(target Target) string {
	return target.SessionURL + "\n" + target.Attachment.DownloaderID
}

func instanceKey(instanceURL string) string {
	u := strings.ToLower(strings.TrimSpace(instanceURL))
	if _, rest, ok := strings.Cut(u, "://"); ok {
		u = rest
	}
	return strings.TrimRight(u, "/")
}

func safeName(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	name := strings.TrimLeft(b.String(), ".")
	if name == "" {
		return "-"
	}
	return name
}
