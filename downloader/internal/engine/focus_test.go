package engine

import (
	"bytes"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	g "github.com/anacrolix/generics"
	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
	"golang.org/x/time/rate"

	"github.com/bonaysoft/airtrove/downloader/internal/poll"
)

const focusSlowRate = 2 << 10

type focusSeeder struct {
	bytesPerSecond int
	burst          int
	has            func(piece int) bool
}

type focusSwarm struct {
	url         string
	pieceLength int64
	seeders     []*torrent.Client
}

func newFocusSwarm(t *testing.T, pieceLength int64, pieces int, seeders []focusSeeder) *focusSwarm {
	t.Helper()
	dir := t.TempDir()
	payload := make([]byte, int64(pieces)*pieceLength)
	rand.New(rand.NewSource(11)).Read(payload)
	path := filepath.Join(dir, "Film.mkv")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	info := metainfo.Info{PieceLength: pieceLength}
	if err := info.BuildFromFilePath(path); err != nil {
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
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(buf.Bytes())
	}))
	t.Cleanup(server.Close)
	sw := &focusSwarm{
		url:         server.URL + "/film.torrent",
		pieceLength: pieceLength,
	}
	for _, s := range seeders {
		cfg := torrent.NewDefaultClientConfig()
		offline(cfg)
		cfg.DisableUTP = true
		cfg.NoDefaultPortForwarding = true
		cfg.Seed = true
		cfg.DataDir = dir
		if s.bytesPerSecond > 0 {
			burst := s.burst
			if burst <= 0 {
				burst = 16 << 10
			}
			cfg.UploadRateLimiter = rate.NewLimiter(rate.Limit(s.bytesPerSecond), burst)
		}
		client, err := torrent.NewClient(cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = client.Close() })
		spec, err := torrent.TorrentSpecFromMetaInfoErr(&mi)
		if err != nil {
			t.Fatal(err)
		}
		spec.AddTorrentOpts.DisableInitialPieceCheck = true
		completion := storage.NewMapPieceCompletion()
		for piece := 0; piece < info.NumPieces(); piece++ {
			if s.has != nil && !s.has(piece) {
				continue
			}
			completion.Set(metainfo.PieceKey{InfoHash: mi.HashInfoBytes(), Index: piece}, g.Some(true))
		}
		spec.Storage = storage.NewFileOpts(storage.NewFileClientOpts{
			ClientBaseDir:   dir,
			PieceCompletion: completion,
			UsePartFiles:    g.Some(false),
			DisableMmap:     true,
		})
		if _, _, err := client.AddTorrentSpec(spec); err != nil {
			t.Fatal(err)
		}
		sw.seeders = append(sw.seeders, client)
	}
	return sw
}

func addFocusTask(t *testing.T, e *TorrentEngine, sw *focusSwarm, id string) *torrentEntry {
	t.Helper()
	return addSeekTask(t, e, &seekSwarm{url: sw.url}, id)
}

func startFocusConnections(t *testing.T, e *TorrentEngine, id string, held *torrentEntry, sw *focusSwarm) {
	t.Helper()
	if _, err := e.PrioritizeRange(id, 0, 0, 1); err != nil {
		t.Fatal(err)
	}
	for _, seeder := range sw.seeders {
		held.torrent.AddClientPeer(seeder)
	}
	poll.Require(t, 10*time.Second, "the seeders connect", func() bool {
		return len(held.torrent.PeerConns()) >= len(sw.seeders)
	})
}

func focusPieceOffset(sw *focusSwarm, piece int) int64 {
	return int64(piece) * sw.pieceLength
}

func clearRun(t *testing.T, tt *torrent.Torrent, from, count int) int {
	t.Helper()
	if from >= tt.NumPieces() {
		from = tt.NumPieces() - 1
	}
	for end := from; end >= count-1; end-- {
		start := end - count + 1
		clear := true
		for piece := start; piece <= end; piece++ {
			if seekTarget(tt, piece) != piece {
				clear = false
				break
			}
		}
		if clear {
			return start
		}
	}
	t.Fatalf("no run of %d neighbouring pieces at or before piece %d is neither complete nor partial", count, from)
	return -1
}

// [spec: downloads/streaming/slow-peers-do-not-hold-a-seek]
func TestASeekDoesNotWaitForTheSlowestPeers(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 2 << 20
		pieces      = 24
		window      = 10
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{
		{bytesPerSecond: 8 << 20, burst: 64 << 10},
		{bytesPerSecond: 4 << 20, burst: 64 << 10},
		{bytesPerSecond: focusSlowRate, burst: 16 << 10},
		{bytesPerSecond: focusSlowRate, burst: 16 << 10},
	})
	e := newTestEngine(t, SeedPolicy{})
	id := "task-slow-peers"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	tt.DownloadAll()
	if _, err := e.PrioritizeRange(id, 0, 0, int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 10*time.Second, "the download starts", func() bool {
		return tt.BytesCompleted() > 0
	})
	for range 3 {
		target := clearRun(t, tt, tt.NumPieces()-1, 2)
		before := tt.BytesCompleted()
		if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), int64(window)*sw.pieceLength); err != nil {
			t.Fatal(err)
		}
		poll.Require(t, 20*time.Second, fmt.Sprintf("the pieces at target %d arrive", target), func() bool {
			return tt.PieceState(target).Complete && tt.PieceState(target+1).Complete
		})
		other := tt.BytesCompleted() - before - 2*sw.pieceLength
		if other > sw.pieceLength {
			t.Fatalf("seeking to piece %d brought %d bytes of other pieces before the target pieces, want at most %d",
				target, other, sw.pieceLength)
		}
	}
}

// [spec: downloads/streaming/slow-peers-do-not-hold-a-seek]
func TestTheRestGoesOnWhenNoPeerHasTheSeekTarget(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 256 << 10
		pieces      = 16
		available   = 8
		target      = 12
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{
		bytesPerSecond: 8 << 20,
		burst:          64 << 10,
		has:            func(piece int) bool { return piece < available },
	}})
	e := newTestEngine(t, SeedPolicy{})
	e.focusLimit = 300 * time.Millisecond
	id := "task-missing-target"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	tt.DownloadAll()
	if _, err := e.PrioritizeRange(id, 0, 0, int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 10*time.Second, "the download starts", func() bool {
		return tt.BytesCompleted() > 0
	})
	watched := -1
	for piece := available - 1; piece >= 0; piece-- {
		state := tt.PieceState(piece)
		if !state.Complete && !state.Partial {
			watched = piece
			break
		}
	}
	if watched < 0 {
		t.Fatal("no piece the peer has is left to watch")
	}
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	started := held.focus != nil
	held.mu.Unlock()
	if !started {
		t.Fatal("the seek did not start a focus")
	}
	poll.Require(t, 10*time.Second, "the piece the peer has arrives after the focus ends", func() bool {
		return tt.PieceState(watched).Complete
	})
	if !e.Holds(id) {
		t.Fatal("the download is no longer held")
	}
	if tt.Complete().Bool() {
		t.Fatal("the download completed although no peer has every piece")
	}
}

func TestPrioritiesReturnAfterAFocusEnds(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 64 << 10
		pieces      = 24
		target      = 8
		window      = 6
		nonePiece   = 20
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{bytesPerSecond: focusSlowRate, burst: 16 << 10}})
	e := newTestEngine(t, SeedPolicy{})
	e.focusMaxLimit = 100 * time.Millisecond
	id := "task-restore"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	tt.DownloadAll()
	tt.Piece(nonePiece).SetPriority(torrent.PiecePriorityNone)
	if _, err := e.PrioritizeRanges(id, []FileRange{
		{FileIndex: 0, Offset: focusPieceOffset(sw, target), Length: int64(window) * sw.pieceLength},
		{FileIndex: 0, Offset: 0, Length: 3 * sw.pieceLength},
	}); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	started := held.focus != nil
	held.mu.Unlock()
	if !started {
		t.Fatal("the seek did not start a focus")
	}
	poll.Require(t, 10*time.Second, "the focus ends", func() bool {
		held.mu.Lock()
		defer held.mu.Unlock()
		return held.focus == nil
	})
	for piece := 0; piece < pieces; piece++ {
		want := torrent.PiecePriorityNormal
		switch {
		case piece == nonePiece:
			want = torrent.PiecePriorityNone
		case piece >= target && piece < target+window:
			want = rangePriority(piece - target)
		case piece < 3:
			want = earlierRangePriority
		}
		if got := tt.PieceState(piece).Priority; got != want {
			t.Errorf("piece %d priority = %v, want %v", piece, got, want)
		}
	}
}

func TestAReaderAdvancingDuringAFocusKeepsIt(t *testing.T) {
	t.Parallel()
	const (
		pieceLength   = 64 << 10
		pieces        = 24
		target        = 10
		seekWindow    = 5
		advanceWindow = 3
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{bytesPerSecond: focusSlowRate, burst: 16 << 10}})
	e := newTestEngine(t, SeedPolicy{})
	e.focusMaxLimit = 150 * time.Millisecond
	id := "task-advance-focus"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	tt.DownloadAll()
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), int64(seekWindow)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	first := held.focus
	held.mu.Unlock()
	if first == nil {
		t.Fatal("the seek did not start a focus")
	}
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), int64(advanceWindow)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	kept := held.focus
	held.mu.Unlock()
	if kept == nil || kept != first {
		t.Fatal("the reader advancing ended or replaced the focus")
	}
	poll.Require(t, 10*time.Second, "the focus ends", func() bool {
		held.mu.Lock()
		defer held.mu.Unlock()
		return held.focus == nil
	})
	for piece := 0; piece < pieces; piece++ {
		want := torrent.PiecePriorityNormal
		if piece >= target && piece < target+advanceWindow {
			want = rangePriority(piece - target)
		}
		if got := tt.PieceState(piece).Priority; got != want {
			t.Errorf("piece %d priority = %v, want %v", piece, got, want)
		}
	}
}

func TestASecondSeekDuringAFocusDownloadsTheWholeFilm(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 256 << 10
		pieces      = 24
		first       = 18
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{bytesPerSecond: 8 << 20, burst: 64 << 10}})
	e := newTestEngine(t, SeedPolicy{})
	id := "task-second-seek"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	tt.DownloadAll()
	if _, err := e.PrioritizeRange(id, 0, 0, int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 10*time.Second, "the download starts", func() bool {
		return tt.BytesCompleted() > 0
	})
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, first), int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	active := held.focus
	held.mu.Unlock()
	if active == nil {
		t.Fatal("the first seek did not start a focus")
	}
	second := clearRun(t, tt, first-1, 2)
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, second), int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	replaced := held.focus
	held.mu.Unlock()
	if replaced == nil || replaced.begin != second {
		t.Fatalf("the second seek did not replace the focus: %+v", replaced)
	}
	poll.Require(t, 20*time.Second, "the second seek's pieces arrive", func() bool {
		return tt.PieceState(second).Complete && tt.PieceState(second+1).Complete
	})
	poll.Require(t, 30*time.Second, "the whole film downloads", func() bool {
		return tt.Complete().Bool()
	})
}

// [spec: downloads/streaming/first-part-of-a-seek-comes-first]
func TestASeekFetchesOnePartAtATime(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 1 << 20
		pieces      = 12
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{bytesPerSecond: 256 << 10, burst: 16 << 10}})
	e := newTestEngine(t, SeedPolicy{})
	e.focusLimit = 500 * time.Millisecond
	id := "task-one-part"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	tt.DownloadAll()
	if _, err := e.PrioritizeRange(id, 0, 0, int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 10*time.Second, "the download starts", func() bool {
		return tt.BytesCompleted() > 0
	})
	target := clearRun(t, tt, tt.NumPieces()-1, 2)
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 20*time.Second, "the piece at the seek target arrives", func() bool {
		return tt.PieceState(target).Complete
	})
	arrived := pieceLength - tt.PieceBytesMissing(target+1)
	if arrived >= pieceLength/4 {
		t.Fatalf("%d bytes of the next piece arrived while the target piece completed, want fewer than %d", arrived, pieceLength/4)
	}
}

func TestTheSecondStageFollowsTheFirst(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 1 << 20
		pieces      = 12
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{bytesPerSecond: 512 << 10, burst: 16 << 10}})
	e := newTestEngine(t, SeedPolicy{})
	id := "task-second-stage"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	tt.DownloadAll()
	if _, err := e.PrioritizeRange(id, 0, 0, int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 10*time.Second, "the download starts", func() bool {
		return tt.BytesCompleted() > 0
	})
	target := clearRun(t, tt, tt.NumPieces()-1, 2)
	before := make([]int64, pieces)
	for piece := 0; piece < pieces; piece++ {
		before[piece] = pieceLength - tt.PieceBytesMissing(piece)
	}
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 15*time.Second, "the piece at the seek target arrives", func() bool {
		return tt.PieceState(target).Complete
	})
	if tt.PieceState(target + 1).Complete {
		t.Fatalf("piece %d is already complete when the target arrives", target+1)
	}
	poll.Require(t, 15*time.Second, "the piece after the target arrives", func() bool {
		return tt.PieceState(target + 1).Complete
	})
	var rest int64
	for piece := 0; piece < pieces; piece++ {
		if piece == target || piece == target+1 {
			continue
		}
		if tt.PieceState(piece).Complete && before[piece] < pieceLength {
			t.Fatalf("piece %d outside the focus completed before the piece after the target", piece)
		}
		rest += pieceLength - tt.PieceBytesMissing(piece) - before[piece]
	}
	if rest >= pieceLength/2 {
		t.Fatalf("%d bytes of the rest of the film arrived before the piece after the target completed, want fewer than %d", rest, pieceLength/2)
	}
}

func TestSmallPiecesFocusInStagesOfFour(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 256 << 10
		pieces      = 16
		target      = 4
		firstEnd    = target + 4
		secondEnd   = target + 8
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{
		bytesPerSecond: 1 << 20,
		burst:          16 << 10,
		has:            func(piece int) bool { return piece >= target && piece < firstEnd },
	}})
	e := newTestEngine(t, SeedPolicy{})
	e.focusLimit = 2 * time.Second
	id := "task-stages-four"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	started := held.focus != nil
	held.mu.Unlock()
	if !started {
		t.Fatal("the seek did not start a focus")
	}
	poll.Require(t, 5*time.Second, "the first stage is wanted", func() bool {
		held.mu.Lock()
		defer held.mu.Unlock()
		return !tt.PieceState(target).Complete && tt.PieceState(target).Priority != torrent.PiecePriorityNone
	})
	held.mu.Lock()
	for piece := 0; piece < pieces; piece++ {
		state := tt.PieceState(piece)
		if piece >= target && piece < firstEnd {
			if state.Priority == torrent.PiecePriorityNone {
				t.Errorf("piece %d of the first stage has priority none", piece)
			}
		} else if state.Priority != torrent.PiecePriorityNone {
			t.Errorf("piece %d outside the first stage has priority %v, want none", piece, state.Priority)
		}
	}
	held.mu.Unlock()
	poll.Require(t, 10*time.Second, "the second stage starts", func() bool {
		held.mu.Lock()
		defer held.mu.Unlock()
		return tt.PieceState(firstEnd).Priority != torrent.PiecePriorityNone
	})
	held.mu.Lock()
	for piece := 0; piece < pieces; piece++ {
		state := tt.PieceState(piece)
		if piece >= firstEnd && piece < secondEnd {
			if state.Priority == torrent.PiecePriorityNone {
				t.Errorf("piece %d of the second stage has priority none", piece)
			}
		} else if state.Priority != torrent.PiecePriorityNone {
			t.Errorf("piece %d outside the second stage has priority %v, want none", piece, state.Priority)
		}
	}
	held.mu.Unlock()
}

func TestASeekToTheLastPieceEndsTheFocus(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 256 << 10
		pieces      = 12
		target      = pieces - 1
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{bytesPerSecond: 2 << 20, burst: 64 << 10}})
	e := newTestEngine(t, SeedPolicy{})
	id := "task-last-piece"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	if _, err := e.PrioritizeRange(id, 0, 0, int64(pieces-1)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	tt.Piece(target).SetPriority(torrent.PiecePriorityNone)
	poll.Require(t, 10*time.Second, "the download starts", func() bool {
		return tt.BytesCompleted() > 0
	})
	if state := tt.PieceState(target); state.Complete || state.Partial {
		t.Fatalf("piece %d is already complete or partial before the seek", target)
	}
	tt.Piece(target).SetPriority(torrent.PiecePriorityNormal)
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	started := held.focus != nil
	held.mu.Unlock()
	if !started {
		t.Fatal("the seek did not start a focus")
	}
	poll.Require(t, 10*time.Second, "the last piece arrives", func() bool {
		return tt.PieceState(target).Complete
	})
	poll.Require(t, 10*time.Second, "the focus ends", func() bool {
		held.mu.Lock()
		defer held.mu.Unlock()
		return held.focus == nil
	})
	poll.Require(t, 15*time.Second, "the film completes", func() bool {
		return tt.Complete().Bool()
	})
}

func TestATricklingPeerStillEndsTheFocusAtTheOverallLimit(t *testing.T) {
	t.Parallel()
	const (
		pieceLength = 1 << 20
		pieces      = 8
	)
	sw := newFocusSwarm(t, pieceLength, pieces, []focusSeeder{{bytesPerSecond: 256 << 10, burst: 16 << 10}})
	e := newTestEngine(t, SeedPolicy{})
	e.focusMaxLimit = 300 * time.Millisecond
	id := "task-trickle"
	held := addFocusTask(t, e, sw, id)
	tt := held.torrent
	startFocusConnections(t, e, id, held, sw)
	tt.DownloadAll()
	if _, err := e.PrioritizeRange(id, 0, 0, int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 10*time.Second, "the download starts", func() bool {
		return tt.BytesCompleted() > 0
	})
	target := clearRun(t, tt, tt.NumPieces()-1, 1)
	before := tt.PieceBytesMissing(target)
	if _, err := e.PrioritizeRange(id, 0, focusPieceOffset(sw, target), int64(pieces)*sw.pieceLength); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	held.mu.Lock()
	active := held.focus != nil
	held.mu.Unlock()
	if !active {
		t.Fatal("the seek did not start a focus")
	}
	poll.Require(t, 5*time.Second, "the focus ends", func() bool {
		held.mu.Lock()
		defer held.mu.Unlock()
		return held.focus == nil
	})
	if elapsed := time.Since(started); elapsed < e.focusMaxLimit {
		t.Fatalf("the focus ended after %v, before the overall limit of %v", elapsed, e.focusMaxLimit)
	}
	if tt.PieceState(target).Complete {
		t.Fatal("the target piece completed, so the focus did not end at the overall limit")
	}
	if after := tt.PieceBytesMissing(target); after >= before {
		t.Fatalf("no bytes of the target piece arrived before the focus ended: missing %d, was %d", after, before)
	}
}
