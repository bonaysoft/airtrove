package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

const (
	defaultPollInterval     = 1 * time.Second
	defaultProgressInterval = 10 * time.Second
	maxTorrentFetchBytes    = 16 * 1024 * 1024
)

type SourceError struct{ Err error }

func (e *SourceError) Error() string { return e.Err.Error() }

func (e *SourceError) Unwrap() error { return e.Err }

type DownloadRequest struct {
	DownloadID string
	SourceType string
	URI        string
	Dir        string
	Resume     bool
}

type Metadata struct {
	InfoHash    string
	TotalBytes  int64
	Name        string
	PieceLength int64
	PieceCount  int
	Files       []TorrentFile
}

type TorrentFile struct {
	Index  int
	Path   string
	Offset int64
	Length int64
}

type Progress struct {
	DownloadedBytes int64
	TotalBytes      int64
	DownloadBps     int64
}

type Callbacks struct {
	OnMetadata func(Metadata)
	OnProgress func(Progress)
}

type DownloadedFile struct {
	Path      string
	SizeBytes int64
	FileIndex *int
}

type DownloadResult struct {
	InfoHash   string
	TotalBytes int64
	Files      []DownloadedFile
}

type Engine interface {
	Download(ctx context.Context, req DownloadRequest, cb Callbacks) (*DownloadResult, error)
	Release(downloadID, dir string, archived bool)
	Pause(downloadID, dir string)
	Detail(downloadID string) (Detail, bool)
	Close() error
}

type Router struct {
	HTTP    Engine
	Torrent Engine
}

func (r *Router) engineFor(sourceType string) (Engine, error) {
	switch sourceType {
	case protocol.SourceTypeHTTP:
		return r.HTTP, nil
	case protocol.SourceTypeMagnet, protocol.SourceTypeTorrentURL:
		return r.Torrent, nil
	}
	return nil, fmt.Errorf("unsupported source type %q", sourceType)
}

func (r *Router) Download(ctx context.Context, req DownloadRequest, cb Callbacks) (*DownloadResult, error) {
	eng, err := r.engineFor(req.SourceType)
	if err != nil {
		return nil, err
	}
	return eng.Download(ctx, req, cb)
}

func (r *Router) Release(sourceType, downloadID, dir string, archived bool) {
	eng, err := r.engineFor(sourceType)
	if err != nil {
		_ = os.RemoveAll(dir)
		return
	}
	eng.Release(downloadID, dir, archived)
}

func (r *Router) Pause(sourceType, downloadID, dir string) {
	if eng, err := r.engineFor(sourceType); err == nil {
		eng.Pause(downloadID, dir)
	}
}

func (r *Router) Close() error {
	return errors.Join(r.HTTP.Close(), r.Torrent.Close())
}

type throttle struct {
	interval time.Duration
	now      func() time.Time
	last     time.Time
}

func (t *throttle) due() bool {
	now := t.now()
	if !t.last.IsZero() && now.Sub(t.last) < t.interval {
		return false
	}
	t.last = now
	return true
}
