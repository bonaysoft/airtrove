package engine

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/poll"
)

type testClock struct {
	mu    sync.Mutex
	now   time.Time
	reads int
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reads++
	return c.now
}

func (c *testClock) polled(t *testing.T) {
	t.Helper()
	c.mu.Lock()
	want := c.reads + 6
	c.mu.Unlock()
	poll.Require(t, 10*time.Second, "the engine polls the task", func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.reads >= want
	})
}

func (c *testClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func newClockedEngine(t *testing.T, clock *testClock, stall StallLimits) *TorrentEngine {
	t.Helper()
	e, err := NewTorrent(TorrentConfig{
		DownloadDir:      t.TempDir(),
		PollInterval:     10 * time.Millisecond,
		ProgressInterval: 10 * time.Millisecond,
		Stall:            stall,
		NowFn:            clock.Now,
		Configure:        offline,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = e.Close() })
	return e
}

type running struct {
	done     chan error
	metadata chan struct{}
}

func startDownload(t *testing.T, ctx context.Context, e *TorrentEngine, clock *testClock, req DownloadRequest) running {
	t.Helper()
	r := running{done: make(chan error, 1), metadata: make(chan struct{})}
	go func() {
		_, err := e.Download(ctx, req, Callbacks{
			OnMetadata: func(Metadata) { close(r.metadata) },
			OnProgress: func(Progress) {},
		})
		r.done <- err
	}()
	clock.polled(t)
	return r
}

func (r running) stillRunning(t *testing.T, when string) {
	t.Helper()
	select {
	case err := <-r.done:
		t.Fatalf("%s: the download ended with %v, want it still running", when, err)
	case <-time.After(150 * time.Millisecond):
	}
}

func (r running) stalled(t *testing.T, want string) {
	t.Helper()
	select {
	case err := <-r.done:
		if !errors.Is(err, ErrTorrentStalled) || !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %v, want a stall saying %q", err, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("the download never failed for stalling (%s)", want)
	}
}

// [spec: downloads/tasks/progress/stalled-torrent-fails]
func TestTorrentWithoutMetadataFailsAfterTheLimit(t *testing.T) {
	sw := newSwarm(t)
	clock := &testClock{now: testModTime}
	e := newClockedEngine(t, clock, StallLimits{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dl := startDownload(t, ctx, e, clock, DownloadRequest{DownloadID: "task-nm", SourceType: "magnet", URI: sw.magnet, Dir: filepath.Join(t.TempDir(), "task-nm")})

	clock.Advance(59 * time.Minute)
	dl.stillRunning(t, "59 minutes without metadata")
	clock.Advance(time.Minute)
	dl.stalled(t, "torrent stalled: no metadata within 1h0m0s")
}

// [spec: downloads/tasks/progress/stalled-torrent-fails]
func TestTorrentWithoutNewBytesFailsAfterTheLimit(t *testing.T) {
	sw := newSwarm(t)
	clock := &testClock{now: testModTime}
	e := newClockedEngine(t, clock, StallLimits{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dl := startDownload(t, ctx, e, clock, DownloadRequest{DownloadID: "task-nb", SourceType: "torrent_url", URI: sw.url, Dir: filepath.Join(t.TempDir(), "task-nb")})
	select {
	case <-dl.metadata:
	case <-time.After(10 * time.Second):
		t.Fatal("the torrent file gave no metadata")
	}
	clock.polled(t)

	clock.Advance(5*time.Hour + 59*time.Minute)
	dl.stillRunning(t, "under six hours without a byte")
	clock.Advance(time.Minute)
	dl.stalled(t, "torrent stalled: no new bytes for 6h0m0s")
}

// [spec: downloads/tasks/progress/stalled-torrent-fails]
func TestTorrentStallLimitsAreConfigurable(t *testing.T) {
	sw := newSwarm(t)
	clock := &testClock{now: testModTime}
	e := newClockedEngine(t, clock, StallLimits{Metadata: 3 * time.Hour, Progress: time.Hour})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dl := startDownload(t, ctx, e, clock, DownloadRequest{DownloadID: "task-cfg", SourceType: "magnet", URI: sw.magnet, Dir: filepath.Join(t.TempDir(), "task-cfg")})

	clock.Advance(2 * time.Hour)
	dl.stillRunning(t, "past the default but under the configured metadata limit")
	clock.Advance(time.Hour)
	dl.stalled(t, "no metadata within 3h0m0s")

	defaults := newClockedEngine(t, clock, StallLimits{})
	if defaults.cfg.Stall != (StallLimits{Metadata: time.Hour, Progress: 6 * time.Hour}) {
		t.Fatalf("default limits = %+v, want 1h and 6h", defaults.cfg.Stall)
	}
}

// [spec: downloads/tasks/progress/stalled-torrent-fails]
func TestTorrentPausedTimeDoesNotCountTowardTheLimit(t *testing.T) {
	sw := newSwarm(t)
	clock := &testClock{now: testModTime}
	e := newClockedEngine(t, clock, StallLimits{})
	dir := filepath.Join(t.TempDir(), "task-p")
	req := DownloadRequest{DownloadID: "task-p", SourceType: "magnet", URI: sw.magnet, Dir: dir}

	ctx, pause := context.WithCancel(context.Background())
	dl := startDownload(t, ctx, e, clock, req)
	clock.Advance(50 * time.Minute)
	dl.stillRunning(t, "before the pause")
	pause()
	if err := <-dl.done; !errors.Is(err, context.Canceled) {
		t.Fatalf("paused download ended with %v", err)
	}
	e.Pause("task-p", dir)
	clock.Advance(48 * time.Hour)

	req.Resume = true
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	resumed := startDownload(t, ctx, e, clock, req)
	resumed.stillRunning(t, "right after resuming from two days paused")
	clock.Advance(50 * time.Minute)
	resumed.stillRunning(t, "50 minutes after resuming")
	clock.Advance(10 * time.Minute)
	resumed.stalled(t, "no metadata within 1h0m0s")
}

// [spec: downloads/tasks/progress/stalled-torrent-fails]
func TestStallWatchSparesSlowAndCompleteTorrents(t *testing.T) {
	clock := &testClock{now: testModTime}
	w := &stallWatch{limits: StallLimits{Metadata: time.Hour, Progress: 6 * time.Hour}, now: clock.Now}
	w.reset(0)
	for bytes := int64(1); bytes <= 10; bytes++ {
		clock.Advance(5*time.Hour + 59*time.Minute)
		if err := w.progress(bytes, false); err != nil {
			t.Fatalf("a slow torrent gaining a byte every ~6h failed after %d bytes: %v", bytes, err)
		}
	}
	clock.Advance(6 * time.Hour)
	if err := w.progress(10, false); !errors.Is(err, ErrTorrentStalled) {
		t.Fatalf("no new byte for 6h: err = %v", err)
	}

	w.reset(100)
	clock.Advance(30 * 24 * time.Hour)
	if err := w.progress(100, true); err != nil {
		t.Fatalf("a torrent with every byte in, its files being stored, failed: %v", err)
	}
}

// [spec: downloads/tasks/progress/failure-coded]
func TestStallWatchTellsMissingMetadataFromStalledBytes(t *testing.T) {
	clock := &testClock{now: testModTime}
	w := &stallWatch{limits: StallLimits{Metadata: time.Hour, Progress: time.Hour}, now: clock.Now}
	w.reset(0)
	clock.Advance(time.Hour)
	if err := w.metadata(); !errors.Is(err, ErrNoMetadata) || err.Error() != "torrent stalled: no metadata within 1h0m0s" {
		t.Fatalf("no metadata for an hour: err = %v", err)
	}
	if err := w.progress(0, false); !errors.Is(err, ErrTorrentStalled) || errors.Is(err, ErrNoMetadata) {
		t.Fatalf("no new bytes for an hour: err = %v, want a stall that is not missing metadata", err)
	}
}
