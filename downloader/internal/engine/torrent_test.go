package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
	"github.com/bonaysoft/airtrove/downloader/internal/poll"
)

const testPieceLength = 16 << 10

var testModTime = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

type swarm struct {
	seeder   *torrent.Client
	url      string
	magnet   string
	files    map[string][]byte
	infoHash string
}

func offline(cfg *torrent.ClientConfig) {
	cfg.NoDHT = true
	cfg.DisableTrackers = true
	cfg.DisablePEX = true
	cfg.DisableIPv6 = true
	cfg.ListenHost = func(string) string { return "127.0.0.1" }
	cfg.ListenPort = 0
}

func newSwarm(t *testing.T) swarm {
	t.Helper()
	seedDir := t.TempDir()
	root := filepath.Join(seedDir, "Show")
	files := map[string][]byte{
		"E01.mkv": bytes.Repeat([]byte("first episode "), 9000),
		"E02.mkv": bytes.Repeat([]byte("second episode "), 7000),
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(root, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	info := metainfo.Info{PieceLength: testPieceLength}
	if err := info.BuildFromFilePath(root); err != nil {
		t.Fatal(err)
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	mi := metainfo.MetaInfo{InfoBytes: infoBytes}
	var buf bytes.Buffer
	if err := mi.Write(&buf); err != nil {
		t.Fatal(err)
	}

	cfg := torrent.NewDefaultClientConfig()
	offline(cfg)
	cfg.Seed = true
	cfg.DataDir = seedDir
	seeder, err := torrent.NewClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { seeder.Close() })
	spec, err := torrent.TorrentSpecFromMetaInfoErr(&mi)
	if err != nil {
		t.Fatal(err)
	}
	spec.Storage = storage.NewFile(seedDir)
	seeded, _, err := seeder.AddTorrentSpec(spec)
	if err != nil {
		t.Fatal(err)
	}
	if err := seeded.VerifyData(); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(buf.Bytes())
	}))
	t.Cleanup(server.Close)
	magnet, err := mi.MagnetV2()
	if err != nil {
		t.Fatal(err)
	}
	return swarm{
		seeder:   seeder,
		url:      server.URL + "/show.torrent",
		magnet:   magnet.String(),
		files:    files,
		infoHash: mi.HashInfoBytes().HexString(),
	}
}

func newTestEngine(t *testing.T, seed SeedPolicy) *TorrentEngine {
	t.Helper()
	e := openTestEngine(t, seed)
	t.Cleanup(func() { _ = e.Close() })
	return e
}

func openTestEngine(t *testing.T, seed SeedPolicy) *TorrentEngine {
	t.Helper()
	e, err := NewTorrent(TorrentConfig{
		DownloadDir:      t.TempDir(),
		Seed:             seed,
		PollInterval:     20 * time.Millisecond,
		ProgressInterval: 20 * time.Millisecond,
		Configure:        offline,
	})
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func connectWhenAdded(ctx context.Context, e *TorrentEngine, sw swarm, downloadID string) {
	go func() {
		if poll.Until(ctx, func() bool { return heldTask(e, downloadID) != nil }) {
			heldTask(e, downloadID).torrent.AddClientPeer(sw.seeder)
		}
	}()
}

func heldTask(e *TorrentEngine, downloadID string) *torrentEntry {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.tasks[downloadID]
}

type recorded struct {
	mu       sync.Mutex
	metadata []Metadata
	progress []Progress
}

func (r *recorded) callbacks() Callbacks {
	return Callbacks{
		OnMetadata: func(m Metadata) { r.mu.Lock(); r.metadata = append(r.metadata, m); r.mu.Unlock() },
		OnProgress: func(p Progress) { r.mu.Lock(); r.progress = append(r.progress, p); r.mu.Unlock() },
	}
}

func assertDownloaded(t *testing.T, sw swarm, dir string, res *DownloadResult, rec *recorded) {
	t.Helper()
	if res.InfoHash != sw.infoHash || res.TotalBytes != 231000 {
		t.Fatalf("result = %+v", res)
	}
	if len(res.Files) != 2 {
		t.Fatalf("files = %+v", res.Files)
	}
	for _, file := range res.Files {
		rel, _ := filepath.Rel(dir, file.Path)
		want := sw.files[filepath.Base(file.Path)]
		got, err := os.ReadFile(file.Path)
		if filepath.Dir(rel) != "Show" || err != nil || !bytes.Equal(got, want) || file.SizeBytes != int64(len(want)) {
			t.Fatalf("file %s (rel %s) does not match the seeded one: err=%v", file.Path, rel, err)
		}
	}
	rec.mu.Lock()
	defer rec.mu.Unlock()
	if len(rec.metadata) != 1 {
		t.Fatalf("metadata = %+v", rec.metadata)
	}
	meta := rec.metadata[0]
	pieces := int((231000 + testPieceLength - 1) / testPieceLength)
	if meta.InfoHash != sw.infoHash || meta.TotalBytes != 231000 || meta.Name != "Show" ||
		meta.PieceLength != testPieceLength || meta.PieceCount != pieces || len(meta.Files) != 2 {
		t.Fatalf("metadata = %+v", meta)
	}
	if meta.Files[0].Index != 0 || meta.Files[0].Offset != 0 || meta.Files[1].Index != 1 ||
		meta.Files[1].Offset != meta.Files[0].Length || meta.Files[0].Length+meta.Files[1].Length != 231000 {
		t.Fatalf("metadata files = %+v", meta.Files)
	}
	last := rec.progress[len(rec.progress)-1]
	if last != (Progress{DownloadedBytes: 231000, TotalBytes: 231000}) {
		t.Fatalf("final progress = %+v", last)
	}
}

func TestTorrentDownloadsTorrentURL(t *testing.T) {
	sw := newSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	connectWhenAdded(ctx, e, sw, "task-1")
	dir := filepath.Join(t.TempDir(), "task-1")
	rec := &recorded{}
	res, err := e.Download(ctx, DownloadRequest{DownloadID: "task-1", SourceType: "torrent_url", URI: sw.url, Dir: dir}, rec.callbacks())
	if err != nil {
		t.Fatal(err)
	}
	assertDownloaded(t, sw, dir, res, rec)

	e.Release("task-1", dir, true)
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("without seeding the task dir is removed at once: %v", err)
	}
	if _, err := e.PrioritizeRange("task-1", 0, 0, 1); err != ErrTorrentNotHeld {
		t.Fatalf("released torrent is still held: %v", err)
	}
}

func TestTorrentDownloadsMagnet(t *testing.T) {
	sw := newSwarm(t)
	e := openTestEngine(t, SeedPolicy{})
	clientLockPoisoned := false
	t.Cleanup(func() {
		if !clientLockPoisoned {
			_ = e.Close()
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	connectWhenAdded(ctx, e, sw, "task-m")
	dir := filepath.Join(t.TempDir(), "task-m")
	rec := &recorded{}
	res, err := e.Download(ctx, DownloadRequest{DownloadID: "task-m", SourceType: "magnet", URI: sw.magnet, Dir: dir}, rec.callbacks())
	if err != nil {
		t.Fatal(err)
	}
	assertDownloaded(t, sw, dir, res, rec)

	first := rec.metadata[0].Files[0]
	firstBytes := sw.files[filepath.Base(first.Path)]
	piece, err := e.ReadPiece("task-m", 0)
	if err != nil || !bytes.Equal(piece, firstBytes[:testPieceLength]) {
		t.Fatalf("piece 0 = %d bytes, err %v", len(piece), err)
	}
	lastIndex := rec.metadata[0].PieceCount - 1
	last, err := e.ReadPiece("task-m", lastIndex)
	if err != nil || int64(len(last)) != 231000-int64(lastIndex)*testPieceLength {
		t.Fatalf("last piece = %d bytes, err %v", len(last), err)
	}
	if _, err := e.ReadPiece("task-unknown", 0); !errors.Is(err, ErrTorrentNotHeld) {
		t.Fatalf("unknown task: %v", err)
	}

	invalid := lastIndex + 1
	defer func() {
		if caught := recover(); caught != nil {
			// workaround: https://github.com/bonaysoft/airtrove/issues/561
			clientLockPoisoned = true
			t.Fatalf("ReadPiece(%d) panicked instead of rejecting an out-of-range piece: %v", invalid, caught)
		}
	}()
	if data, err := e.ReadPiece("task-m", invalid); len(data) != 0 || err == nil {
		t.Fatalf("ReadPiece(%d) returned %d bytes, err %v, want an out-of-range error", invalid, len(data), err)
	}
}

func TestTorrentURLRedirectingToMagnet(t *testing.T) {
	sw := newSwarm(t)
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, sw.magnet, http.StatusFound)
	}))
	t.Cleanup(redirect.Close)
	e := newTestEngine(t, SeedPolicy{})
	held, err := e.add(context.Background(), DownloadRequest{DownloadID: "task-r", SourceType: "torrent_url", URI: redirect.URL, Dir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if held.torrent.InfoHash().HexString() != sw.infoHash {
		t.Fatalf("infohash = %s", held.torrent.InfoHash().HexString())
	}
}

func TestTorrentDownloadsFromWebSeed(t *testing.T) {
	payload := bytes.Repeat([]byte("big buck bunny "), 20_000)
	server, _ := servePayload(t, payload, nil)
	info := metainfo.Info{Name: "Big.Buck.Bunny.2008.mkv", PieceLength: testPieceLength, Length: int64(len(payload))}
	if err := info.GeneratePieces(func(metainfo.FileInfo) (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(payload)), nil
	}); err != nil {
		t.Fatal(err)
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	mi := metainfo.MetaInfo{InfoBytes: infoBytes, UrlList: []string{server.URL + "/files/Big.Buck.Bunny.2008.mkv"}}
	var buf bytes.Buffer
	if err := mi.Write(&buf); err != nil {
		t.Fatal(err)
	}
	torrentServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(buf.Bytes()) }))
	t.Cleanup(torrentServer.Close)

	e := newTestEngine(t, SeedPolicy{})
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	dir := filepath.Join(t.TempDir(), "task-ws")
	res, err := e.Download(ctx, DownloadRequest{DownloadID: "task-ws", SourceType: "torrent_url", URI: torrentServer.URL, Dir: dir}, Callbacks{})
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "Big.Buck.Bunny.2008.mkv"))
	if err != nil || !bytes.Equal(got, payload) || len(res.Files) != 1 {
		t.Fatalf("web seed download differs: err=%v files=%+v", err, res.Files)
	}
}

func TestTorrentCanceledDownloadIsReleasedUnarchived(t *testing.T) {
	sw := newSwarm(t)
	e := newTestEngine(t, SeedPolicy{Time: time.Hour})
	ctx, cancel := context.WithCancel(context.Background())
	dir := filepath.Join(t.TempDir(), "task-c")
	done := make(chan error, 1)
	go func() {
		_, err := e.Download(ctx, DownloadRequest{DownloadID: "task-c", SourceType: "magnet", URI: sw.magnet, Dir: dir}, Callbacks{})
		done <- err
	}()
	poll.Require(t, 10*time.Second, "the engine holds task-c", func() bool { return heldTask(e, "task-c") != nil })
	cancel()
	if err := <-done; err != context.Canceled {
		t.Fatalf("err = %v", err)
	}
	e.Release("task-c", dir, false)
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("a canceled task never seeds: %v", err)
	}
}

func TestTorrentHeldByAnotherTaskIsRefused(t *testing.T) {
	sw := newSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	firstDir := filepath.Join(t.TempDir(), "a")
	go func() {
		_, _ = e.Download(ctx, DownloadRequest{DownloadID: "instance-a/task", SourceType: "magnet", URI: sw.magnet, Dir: firstDir}, Callbacks{})
	}()
	poll.Require(t, 10*time.Second, "the engine holds instance-a/task", func() bool { return heldTask(e, "instance-a/task") != nil })
	_, err := e.Download(ctx, DownloadRequest{DownloadID: "instance-b/task", SourceType: "magnet", URI: sw.magnet, Dir: filepath.Join(t.TempDir(), "b")}, Callbacks{})
	if err == nil || !strings.Contains(err.Error(), "already held by another task") {
		t.Fatalf("err = %v, want the second task refused", err)
	}
	cancel()
	e.Release("instance-a/task", firstDir, false)
}

func TestTorrentSeedsArchivedTorrentUntilPolicyIsReached(t *testing.T) {
	sw := newSwarm(t)
	e := newTestEngine(t, SeedPolicy{Time: 300 * time.Millisecond})
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	connectWhenAdded(ctx, e, sw, "task-s")
	dir := filepath.Join(t.TempDir(), "task-s")
	if _, err := e.Download(ctx, DownloadRequest{DownloadID: "task-s", SourceType: "torrent_url", URI: sw.url, Dir: dir}, Callbacks{}); err != nil {
		t.Fatal(err)
	}
	e.Release("task-s", dir, true)
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("a seeding torrent keeps its files: %v", err)
	}
	poll.Require(t, 10*time.Second, "the files are removed once the seed time passed", func() bool {
		_, err := os.Stat(dir)
		return os.IsNotExist(err)
	})
	e.mu.Lock()
	_, still := e.tasks["task-s"]
	e.mu.Unlock()
	if still {
		t.Fatal("torrent is still held after seeding finished")
	}
}

func TestTorrentCloseStopsSeedingAndRemovesFiles(t *testing.T) {
	sw := newSwarm(t)
	e := newTestEngine(t, SeedPolicy{Ratio: 100})
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	connectWhenAdded(ctx, e, sw, "task-x")
	dir := filepath.Join(t.TempDir(), "task-x")
	if _, err := e.Download(ctx, DownloadRequest{DownloadID: "task-x", SourceType: "torrent_url", URI: sw.url, Dir: dir}, Callbacks{}); err != nil {
		t.Fatal(err)
	}
	e.Release("task-x", dir, true)
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("close leaves seeding files: %v", err)
	}
}

func TestTorrentRedownloadDoesNotSeeStalePieceCompletion(t *testing.T) {
	sw := newSwarm(t)
	var logBuf bytes.Buffer
	var logMu sync.Mutex
	logger := slog.New(slog.NewTextHandler(lockedWriter{mu: &logMu, w: &logBuf}, &slog.HandlerOptions{Level: slog.LevelWarn}))
	prevLogger := slog.Default()
	slog.SetDefault(logger)
	t.Cleanup(func() { slog.SetDefault(prevLogger) })
	e, err := NewTorrent(TorrentConfig{
		DownloadDir:      t.TempDir(),
		PollInterval:     20 * time.Millisecond,
		ProgressInterval: 20 * time.Millisecond,
		Logger:           logger,
		Configure:        offline,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = e.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	dir1 := filepath.Join(t.TempDir(), "task-1")
	connectWhenAdded(ctx, e, sw, "task-1")
	rec1 := &recorded{}
	res1, err := e.Download(ctx, DownloadRequest{DownloadID: "task-1", SourceType: "torrent_url", URI: sw.url, Dir: dir1}, rec1.callbacks())
	if err != nil {
		t.Fatal(err)
	}
	assertDownloaded(t, sw, dir1, res1, rec1)
	e.Release("task-1", dir1, true)

	dir2 := filepath.Join(t.TempDir(), "task-2")
	held, err := e.add(ctx, DownloadRequest{DownloadID: "task-2", SourceType: "torrent_url", URI: sw.url, Dir: dir2})
	if err != nil {
		t.Fatal(err)
	}
	if got := held.torrent.BytesCompleted(); got != 0 {
		t.Fatalf("BytesCompleted after re-adding into fresh dir = %d, want 0", got)
	}
	for i := range held.torrent.NumPieces() {
		if held.torrent.PieceState(i).Complete {
			t.Fatalf("piece %d marked complete in fresh dir", i)
		}
	}
	logMu.Lock()
	logged := logBuf.String()
	logMu.Unlock()
	if strings.Contains(logged, "piece marked as complete") {
		t.Fatalf("saw stale piece completion warning when re-adding into fresh dir:\n%s", logged)
	}

	held.torrent.AddClientPeer(sw.seeder)
	rec2 := &recorded{}
	res2, err := e.Download(ctx, DownloadRequest{DownloadID: "task-2", SourceType: "torrent_url", URI: sw.url, Dir: dir2}, rec2.callbacks())
	if err != nil {
		t.Fatal(err)
	}
	assertDownloaded(t, sw, dir2, res2, rec2)
	e.Release("task-2", dir2, true)
}

type lockedWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (l lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

func TestTorrentDisableWebtorrentDefaultAndOverride(t *testing.T) {
	var seenDefault bool
	e1, err := NewTorrent(TorrentConfig{
		DownloadDir: t.TempDir(),
		Configure: func(cfg *torrent.ClientConfig) {
			seenDefault = cfg.DisableWebtorrent
			offline(cfg)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = e1.Close() })
	if !seenDefault {
		t.Fatal("DisableWebtorrent = false before Configure, want true")
	}

	var overriddenCfg *torrent.ClientConfig
	e2, err := NewTorrent(TorrentConfig{
		DownloadDir: t.TempDir(),
		Configure: func(cfg *torrent.ClientConfig) {
			offline(cfg)
			cfg.DisableWebtorrent = false
			overriddenCfg = cfg
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = e2.Close() })
	if overriddenCfg == nil || overriddenCfg.DisableWebtorrent {
		t.Fatal("Configure override of DisableWebtorrent = false was not preserved")
	}
}

func TestSeedPolicyReached(t *testing.T) {
	cases := []struct {
		name     string
		policy   SeedPolicy
		seeded   time.Duration
		uploaded int64
		want     bool
	}{
		{"no seeding", SeedPolicy{}, 0, 0, true},
		{"time not reached", SeedPolicy{Time: time.Hour}, time.Minute, 1 << 30, false},
		{"time reached", SeedPolicy{Time: time.Hour}, time.Hour, 0, true},
		{"ratio not reached", SeedPolicy{Ratio: 1.5}, 24 * time.Hour, 149, false},
		{"ratio reached", SeedPolicy{Ratio: 1.5}, 0, 150, true},
		{"either limit ends seeding", SeedPolicy{Ratio: 2, Time: time.Hour}, time.Hour, 0, true},
	}
	for _, tc := range cases {
		if got := tc.policy.Reached(tc.seeded, tc.uploaded, 100); got != tc.want {
			t.Errorf("%s: Reached = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// [spec: downloads/hash-cache/reporting/torrent-path]
func TestAV2TorrentIsNamedByItsWholeInfoHash(t *testing.T) {
	info := "d9:file treed5:a.bind0:d6:lengthi4e11:pieces root32:" + strings.Repeat("r", 32) + "eee12:meta versioni2e4:name5:a.bin12:piece lengthi16384ee"
	e := newTestEngine(t, SeedPolicy{})
	spec, err := torrent.TorrentSpecFromMetaInfoErr(&metainfo.MetaInfo{InfoBytes: []byte(info)})
	if err != nil {
		t.Fatal(err)
	}
	added, _, err := e.client.AddTorrentSpec(spec)
	if err != nil {
		t.Fatal(err)
	}
	<-added.GotInfo()
	if want := fmt.Sprintf("%x", sha256.Sum256([]byte(info))); fullInfoHash(added) != want {
		t.Fatalf("got %s, want %s", fullInfoHash(added), want)
	}
}
