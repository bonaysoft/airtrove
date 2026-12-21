package engine

import (
	"errors"
	"fmt"
	"time"
)

const (
	DefaultMetadataStall = time.Hour
	DefaultProgressStall = 6 * time.Hour
)

var (
	ErrTorrentStalled = errors.New("torrent stalled")
	ErrNoMetadata     = fmt.Errorf("%w: no metadata", ErrTorrentStalled)
)

type StallLimits struct {
	Metadata time.Duration
	Progress time.Duration
}

type stallWatch struct {
	limits StallLimits
	now    func() time.Time
	since  time.Time
	bytes  int64
}

func (w *stallWatch) reset(bytes int64) {
	w.since, w.bytes = w.now(), bytes
}

// [spec: downloads/tasks/progress/stalled-torrent-fails]
func (w *stallWatch) metadata() error {
	if w.now().Sub(w.since) < w.limits.Metadata {
		return nil
	}
	return fmt.Errorf("%w within %s", ErrNoMetadata, w.limits.Metadata)
}

// [spec: downloads/tasks/progress/stalled-torrent-fails]
func (w *stallWatch) progress(bytes int64, complete bool) error {
	now := w.now()
	if bytes > w.bytes || complete {
		w.since, w.bytes = now, max(bytes, w.bytes)
		return nil
	}
	if now.Sub(w.since) < w.limits.Progress {
		return nil
	}
	return fmt.Errorf("%w: no new bytes for %s", ErrTorrentStalled, w.limits.Progress)
}
