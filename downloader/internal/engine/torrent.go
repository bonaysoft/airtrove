package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	g "github.com/anacrolix/generics"
	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

type TorrentConfig struct {
	DownloadDir      string
	ListenPort       int
	Seed             SeedPolicy
	HTTPClient       *http.Client
	PollInterval     time.Duration
	ProgressInterval time.Duration
	Stall            StallLimits
	NowFn            func() time.Time
	Logger           *slog.Logger
	Configure        func(*torrent.ClientConfig)
}

type TorrentEngine struct {
	cfg    TorrentConfig
	log    *slog.Logger
	client *torrent.Client

	mu      sync.Mutex
	tasks   map[string]*torrentEntry
	seeding sync.WaitGroup
	closed  chan struct{}

	pieceBufs     sync.Pool
	focusLimit    time.Duration
	focusMaxLimit time.Duration
}

type torrentEntry struct {
	torrent *torrent.Torrent
	storage storage.ClientImplCloser
	dir     string

	mu          sync.Mutex
	prioritized map[int]bool
	newestBegin int
	hasNewest   bool
	resumeAt    time.Time
	nudgeStarts int
	nudgeDone   chan struct{}
	focus       *pieceFocus
}

func NewTorrent(cfg TorrentConfig) (*TorrentEngine, error) {
	if strings.TrimSpace(cfg.DownloadDir) == "" {
		return nil, errors.New("DownloadDir is required")
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = defaultPollInterval
	}
	if cfg.ProgressInterval <= 0 {
		cfg.ProgressInterval = defaultProgressInterval
	}
	if cfg.Stall.Metadata <= 0 {
		cfg.Stall.Metadata = DefaultMetadataStall
	}
	if cfg.Stall.Progress <= 0 {
		cfg.Stall.Progress = DefaultProgressStall
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 30 * time.Second}
	}
	if cfg.NowFn == nil {
		cfg.NowFn = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	stateDir := filepath.Join(cfg.DownloadDir, ".torrent")
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return nil, fmt.Errorf("create torrent state dir: %w", err)
	}
	clientCfg := torrent.NewDefaultClientConfig()
	clientCfg.DataDir = stateDir
	clientCfg.DefaultStorage = storage.NewFileOpts(storage.NewFileClientOpts{
		ClientBaseDir:   stateDir,
		PieceCompletion: storage.NewMapPieceCompletion(),
		DisableMmap:     true,
	})
	clientCfg.ListenPort = cfg.ListenPort
	clientCfg.Seed = cfg.Seed.Enabled()
	clientCfg.DisableWebtorrent = true
	clientCfg.Slogger = logger.With("component", "torrent")
	if cfg.Configure != nil {
		cfg.Configure(clientCfg)
	}
	client, err := torrent.NewClient(clientCfg)
	if err != nil {
		return nil, fmt.Errorf("start torrent client: %w", err)
	}
	return &TorrentEngine{
		cfg:    cfg,
		log:    logger,
		client: client,
		tasks:  map[string]*torrentEntry{},
		closed: make(chan struct{}),
		pieceBufs: sync.Pool{New: func() any {
			buf := make([]byte, 0, 1<<20)
			return &buf
		}},
		focusLimit:    seekFocusLimit,
		focusMaxLimit: seekFocusMaxLimit,
	}, nil
}

func (e *TorrentEngine) Download(ctx context.Context, req DownloadRequest, cb Callbacks) (*DownloadResult, error) {
	held, err := e.add(ctx, req)
	if err != nil {
		return nil, err
	}
	t := held.torrent
	progress := &torrentProgress{
		engine:   e,
		cb:       cb,
		throttle: throttle{interval: e.cfg.ProgressInterval, now: e.cfg.NowFn},
	}
	stall := &stallWatch{limits: e.cfg.Stall, now: e.cfg.NowFn}
	stall.reset(0)

	ticker := time.NewTicker(e.cfg.PollInterval)
	defer ticker.Stop()
	for waiting := true; waiting; {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-t.GotInfo():
			waiting = false
		case <-ticker.C:
			if err := stall.metadata(); err != nil {
				return nil, err
			}
			progress.report(t, false)
		}
	}
	if req.Resume {
		if err := t.VerifyDataContext(ctx); err != nil {
			return nil, fmt.Errorf("verify kept data: %w", err)
		}
	}
	if cb.OnMetadata != nil {
		cb.OnMetadata(torrentMetadata(t))
	}

	t.DownloadAll()
	progress.start(t)
	stall.reset(t.BytesCompleted())
	complete := t.Complete().On()
	for waiting := true; waiting; {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-complete:
			waiting = false
		case <-ticker.C:
			if err := stall.progress(t.BytesCompleted(), t.Complete().Bool()); err != nil {
				return nil, err
			}
			progress.report(t, false)
		}
	}
	progress.report(t, true)

	files, err := completedFiles(t, held.dir)
	if err != nil {
		return nil, err
	}
	return &DownloadResult{InfoHash: fullInfoHash(t), TotalBytes: t.Length(), Files: files}, nil
}

func (e *TorrentEngine) add(ctx context.Context, req DownloadRequest) (*torrentEntry, error) {
	if strings.TrimSpace(req.Dir) == "" {
		return nil, errors.New("download Dir is required")
	}
	e.mu.Lock()
	held := e.tasks[req.DownloadID]
	e.mu.Unlock()
	if held != nil {
		return held, nil
	}
	if err := os.MkdirAll(req.Dir, 0o755); err != nil {
		return nil, fmt.Errorf("create task dir: %w", err)
	}
	spec, err := e.spec(ctx, req)
	if err != nil {
		return nil, err
	}
	if _, held := e.client.Torrent(spec.InfoHash); held {
		return nil, fmt.Errorf("torrent %s is already held by another task on this node", spec.InfoHash.HexString())
	}
	files := storage.NewFileOpts(storage.NewFileClientOpts{
		ClientBaseDir:   req.Dir,
		PieceCompletion: storage.NewMapPieceCompletion(),
		UsePartFiles:    g.Some(false),
		DisableMmap:     true,
	})
	spec.Storage = files
	t, _, err := e.client.AddTorrentSpec(spec)
	if err != nil {
		_ = files.Close()
		return nil, err
	}
	held = &torrentEntry{torrent: t, storage: files, dir: req.Dir, prioritized: map[int]bool{}}
	e.mu.Lock()
	e.tasks[req.DownloadID] = held
	e.mu.Unlock()
	return held, nil
}

func (e *TorrentEngine) spec(ctx context.Context, req DownloadRequest) (*torrent.TorrentSpec, error) {
	uri := strings.TrimSpace(req.URI)
	if uri == "" {
		return nil, errors.New("download URI is required")
	}
	if isMagnet(uri) {
		return torrent.TorrentSpecFromMagnetUri(uri)
	}
	if req.SourceType != protocol.SourceTypeTorrentURL {
		return nil, fmt.Errorf("%s source is not a magnet link", req.SourceType)
	}
	data, magnet, err := e.fetchTorrentURL(ctx, uri)
	if err != nil {
		return nil, &SourceError{fmt.Errorf("fetch torrent_url: %w", err)}
	}
	if magnet != "" {
		return torrent.TorrentSpecFromMagnetUri(magnet)
	}
	mi, err := metainfo.Load(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("read torrent: %w", err)
	}
	return torrent.TorrentSpecFromMetaInfoErr(mi)
}

func (e *TorrentEngine) fetchTorrentURL(ctx context.Context, target string) (data []byte, magnet string, err error) {
	client := *e.cfg.HTTPClient
	client.CheckRedirect = func(r *http.Request, via []*http.Request) error {
		if isMagnet(r.URL.String()) {
			return http.ErrUseLastResponse
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		return nil
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, "", err
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		if loc := resp.Header.Get("Location"); isMagnet(loc) {
			return nil, loc, nil
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", fmt.Errorf("torrent URL returned HTTP %d", resp.StatusCode)
	}
	data, err = io.ReadAll(io.LimitReader(resp.Body, maxTorrentFetchBytes+1))
	if err != nil {
		return nil, "", err
	}
	if len(data) > maxTorrentFetchBytes {
		return nil, "", errors.New("torrent file exceeds 16 MiB limit")
	}
	return data, "", nil
}

func isMagnet(uri string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(uri)), "magnet:")
}

func torrentMetadata(t *torrent.Torrent) Metadata {
	files := make([]TorrentFile, 0, len(t.Files()))
	for index, file := range t.Files() {
		files = append(files, TorrentFile{Index: index, Path: file.Path(), Offset: file.Offset(), Length: file.Length()})
	}
	return Metadata{
		InfoHash:    t.InfoHash().HexString(),
		TotalBytes:  t.Length(),
		Name:        t.Name(),
		PieceLength: t.Info().PieceLength,
		PieceCount:  t.NumPieces(),
		Files:       files,
	}
}

func fullInfoHash(t *torrent.Torrent) string {
	if t.Info().HasV1() {
		return t.InfoHash().HexString()
	}
	sum := sha256.Sum256(t.Metainfo().InfoBytes)
	return hex.EncodeToString(sum[:])
}

func completedFiles(t *torrent.Torrent, dir string) ([]DownloadedFile, error) {
	var out []DownloadedFile
	for index, file := range t.Files() {
		if strings.Contains(file.FileInfo().Attr, "p") || file.Length() <= 0 {
			continue
		}
		path := filepath.Join(dir, filepath.FromSlash(file.Path()))
		info, err := os.Stat(path)
		if err != nil {
			return nil, fmt.Errorf("completed torrent file: %w", err)
		}
		out = append(out, DownloadedFile{Path: path, SizeBytes: info.Size(), FileIndex: &index})
	}
	return out, nil
}

func (e *TorrentEngine) Release(downloadID, dir string, archived bool) {
	e.mu.Lock()
	held := e.tasks[downloadID]
	if held == nil || !archived || !e.cfg.Seed.Enabled() || e.isClosed() {
		delete(e.tasks, downloadID)
		e.mu.Unlock()
		e.drop(held, dir)
		return
	}
	e.seeding.Add(1)
	e.mu.Unlock()
	go func() {
		defer e.seeding.Done()
		e.seed(downloadID, held)
		e.mu.Lock()
		delete(e.tasks, downloadID)
		e.mu.Unlock()
		e.drop(held, dir)
	}()
}

func (e *TorrentEngine) Pause(downloadID, _ string) {
	e.mu.Lock()
	held := e.tasks[downloadID]
	delete(e.tasks, downloadID)
	e.mu.Unlock()
	e.drop(held, "")
}

func (e *TorrentEngine) Holds(downloadID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.tasks[downloadID] != nil
}

func (e *TorrentEngine) drop(held *torrentEntry, dir string) {
	if held != nil {
		held.torrent.Drop()
		_ = held.storage.Close()
	}
	if dir != "" {
		_ = os.RemoveAll(dir)
	}
}

func (e *TorrentEngine) Close() error {
	e.mu.Lock()
	select {
	case <-e.closed:
		e.mu.Unlock()
		return nil
	default:
		close(e.closed)
	}
	e.mu.Unlock()
	e.seeding.Wait()

	e.mu.Lock()
	held := e.tasks
	e.tasks = map[string]*torrentEntry{}
	e.mu.Unlock()
	for _, entry := range held {
		e.drop(entry, entry.dir)
	}
	return errors.Join(e.client.Close()...)
}

func (e *TorrentEngine) isClosed() bool {
	select {
	case <-e.closed:
		return true
	default:
		return false
	}
}

type torrentProgress struct {
	engine      *TorrentEngine
	cb          Callbacks
	throttle    throttle
	total       int64
	lastAt      time.Time
	lastBytes   int64
	hasBaseline bool
}

func (p *torrentProgress) start(t *torrent.Torrent) {
	p.total = t.Length()
	p.lastAt, p.lastBytes, p.hasBaseline = p.engine.cfg.NowFn(), t.BytesCompleted(), true
}

func (p *torrentProgress) report(t *torrent.Torrent, final bool) {
	if p.cb.OnProgress == nil || (!p.throttle.due() && !final) {
		return
	}
	completed := t.BytesCompleted()
	out := Progress{DownloadedBytes: completed, TotalBytes: p.total}
	if final {
		out.DownloadedBytes = max(completed, p.total)
	} else if p.hasBaseline {
		now := p.engine.cfg.NowFn()
		if elapsed := now.Sub(p.lastAt).Seconds(); elapsed > 0 {
			out.DownloadBps = int64(float64(max(0, completed-p.lastBytes)) / elapsed)
		}
		p.lastAt, p.lastBytes = now, completed
	}
	p.cb.OnProgress(out)
}
