package engine

import (
	"bytes"
	"context"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/peer_protocol"
	"github.com/anacrolix/torrent/storage"
	"golang.org/x/time/rate"

	"github.com/bonaysoft/airtrove/downloader/internal/poll"
)

const (
	seekPieceLength = 256 << 10
	seekPayloadSize = 37 << 20
)

type seekSwarm struct {
	seeder  *torrent.Client
	url     string
	payload []byte
	cancels atomic.Int64
}

func newSeekSwarm(t *testing.T) *seekSwarm {
	t.Helper()
	seedDir := t.TempDir()
	payload := make([]byte, seekPayloadSize)
	rand.New(rand.NewSource(7)).Read(payload)
	path := filepath.Join(seedDir, "Film.mkv")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	info := metainfo.Info{PieceLength: seekPieceLength}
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

	sw := &seekSwarm{payload: payload}
	cfg := torrent.NewDefaultClientConfig()
	offline(cfg)
	cfg.DisableUTP = true
	cfg.NoDefaultPortForwarding = true
	cfg.Seed = true
	cfg.DataDir = seedDir
	cfg.UploadRateLimiter = rate.NewLimiter(8<<20, 64<<10)
	cfg.Callbacks.ReadMessage = func(_ *torrent.PeerConn, msg *peer_protocol.Message) {
		if msg.Type == peer_protocol.Cancel {
			sw.cancels.Add(1)
		}
	}
	seeder, err := torrent.NewClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = seeder.Close() })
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
	sw.seeder = seeder
	sw.url = server.URL + "/film.torrent"
	return sw
}

func addSeekTask(t *testing.T, e *TorrentEngine, sw *seekSwarm, id string) *torrentEntry {
	t.Helper()
	held, err := e.add(context.Background(), DownloadRequest{
		DownloadID: id, SourceType: "torrent_url", URI: sw.url,
		Dir: filepath.Join(t.TempDir(), id),
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-held.torrent.GotInfo():
	case <-time.After(10 * time.Second):
		t.Fatal("torrent info did not load")
	}
	poll.Require(t, 10*time.Second, "the completion of every piece is known", func() bool {
		for piece := 0; piece < held.torrent.NumPieces(); piece++ {
			if state := held.torrent.PieceState(piece); !state.Ok || state.Checking || state.Marking {
				return false
			}
		}
		return true
	})
	return held
}

func pieceOffset(piece int) int64 {
	return int64(piece) * seekPieceLength
}

func firstCompletePiece(t *torrent.Torrent) int {
	for piece := 0; piece < t.NumPieces(); piece++ {
		if t.PieceState(piece).Complete {
			return piece
		}
	}
	return -1
}

func seekTarget(t *torrent.Torrent, from int) int {
	for piece := from; piece < t.NumPieces(); piece++ {
		state := t.PieceState(piece)
		if !state.Complete && !state.Partial {
			return piece
		}
	}
	return -1
}

func farSeekTarget(t *torrent.Torrent, avoid, distance int) int {
	for piece := 0; piece < t.NumPieces(); piece++ {
		if piece-avoid < distance && avoid-piece < distance {
			continue
		}
		state := t.PieceState(piece)
		if !state.Complete && !state.Partial {
			return piece
		}
	}
	return -1
}

// [spec: downloads/streaming/queued-parts-give-way]
func TestASeekDoesNotWaitForTheRequestsAlreadyQueued(t *testing.T) {
	for _, afterMiB := range []int{5, 10, 13, 15, 18} {
		t.Run(fmt.Sprintf("after %d MiB", afterMiB), func(t *testing.T) {
			t.Parallel()
			sw := newSeekSwarm(t)
			e := newTestEngine(t, SeedPolicy{})
			id := fmt.Sprintf("task-seek-%d", afterMiB)
			held := addSeekTask(t, e, sw, id)
			held.torrent.DownloadAll()
			if _, err := e.PrioritizeRange(id, 0, 0, 32<<20); err != nil {
				t.Fatal(err)
			}
			held.torrent.AddClientPeer(sw.seeder)
			poll.Require(t, 30*time.Second, fmt.Sprintf("%d MiB of the film arrive", afterMiB), func() bool {
				return held.torrent.BytesCompleted() >= int64(afterMiB)<<20
			})
			target := seekTarget(held.torrent, 100)
			if target < 0 {
				t.Fatal("no incomplete piece at or after 100 is left to seek to")
			}
			before := held.torrent.BytesCompleted()
			if _, err := e.PrioritizeRanges(id, []FileRange{
				{FileIndex: 0, Offset: pieceOffset(target), Length: 32 << 20},
				{FileIndex: 0, Offset: 0, Length: 32 << 20},
			}); err != nil {
				t.Fatal(err)
			}
			poll.Require(t, 30*time.Second, "the piece at the seek target is complete", func() bool {
				complete, err := e.PieceComplete(id, target)
				return err == nil && complete
			})
			if got := held.torrent.BytesCompleted() - before; got >= 4<<20 {
				t.Fatalf("the seek downloaded %d bytes before the target piece arrived, want fewer than %d", got, 4<<20)
			}
			poll.Require(t, 90*time.Second, "the whole film is downloaded", func() bool {
				return held.torrent.Complete().Bool()
			})
			data, err := e.ReadPiece(id, target)
			if err != nil {
				t.Fatal(err)
			}
			begin := pieceOffset(target)
			if !bytes.Equal(data, sw.payload[begin:begin+int64(len(data))]) {
				t.Fatal("the piece at the seek target has the wrong bytes")
			}
		})
	}
}

func TestTwoSeeksInARowBothTakeEffect(t *testing.T) {
	sw := newSeekSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	held := addSeekTask(t, e, sw, "task-two-seeks")
	held.torrent.DownloadAll()
	if _, err := e.PrioritizeRange("task-two-seeks", 0, 0, 32<<20); err != nil {
		t.Fatal(err)
	}
	held.torrent.AddClientPeer(sw.seeder)
	poll.Require(t, 30*time.Second, "13 MiB of the film arrive", func() bool {
		return held.torrent.BytesCompleted() >= 13<<20
	})
	first := seekTarget(held.torrent, 100)
	if first < 0 {
		t.Fatal("no incomplete piece at or after 100 is left to seek to first")
	}
	if _, err := e.PrioritizeRange("task-two-seeks", 0, pieceOffset(first), 32<<20); err != nil {
		t.Fatal(err)
	}
	jumpedAt := time.Now()
	poll.Require(t, time.Second, "half the pause passes before the second jump", func() bool {
		return time.Since(jumpedAt) >= 50*time.Millisecond
	})
	second := farSeekTarget(held.torrent, first, 20)
	if second < 0 {
		t.Fatal("no incomplete piece far from the first target is left to seek to")
	}
	before := held.torrent.BytesCompleted()
	if _, err := e.PrioritizeRange("task-two-seeks", 0, pieceOffset(second), 32<<20); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 30*time.Second, "the second seek target is complete", func() bool {
		complete, err := e.PieceComplete("task-two-seeks", second)
		return err == nil && complete
	})
	if got := held.torrent.BytesCompleted() - before; got >= 4<<20 {
		t.Fatalf("the second seek downloaded %d bytes before its target piece arrived, want fewer than %d", got, 4<<20)
	}
	poll.Require(t, 90*time.Second, "the whole film is downloaded", func() bool {
		return held.torrent.Complete().Bool()
	})
}

func TestTheDownloadGoesOnAfterRepeatedSeeks(t *testing.T) {
	sw := newSeekSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	held := addSeekTask(t, e, sw, "task-seeks")
	held.torrent.DownloadAll()
	held.torrent.AddClientPeer(sw.seeder)
	poll.Require(t, 30*time.Second, "the download starts", func() bool {
		return held.torrent.BytesCompleted() >= 2<<20
	})
	for _, target := range []int{110, 30, 130, 70} {
		poll.Require(t, 30*time.Second, "the seek target is still incomplete", func() bool {
			return !held.torrent.PieceState(target).Complete
		})
		before := held.torrent.BytesCompleted()
		if _, err := e.PrioritizeRange("task-seeks", 0, pieceOffset(target), 32<<20); err != nil {
			t.Fatal(err)
		}
		poll.Require(t, 30*time.Second, "more bytes arrive after a seek", func() bool {
			return held.torrent.BytesCompleted() >= before+(512<<10)
		})
	}
	poll.Require(t, 60*time.Second, "the whole film is downloaded", func() bool {
		return held.torrent.Complete().Bool()
	})
	held.mu.Lock()
	starts := held.nudgeStarts
	held.mu.Unlock()
	if starts != 1 {
		t.Fatalf("the nudge goroutine started %d times, want 1", starts)
	}
}

func TestAnAdvancingReaderCancelsNothing(t *testing.T) {
	sw := newSeekSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	held := addSeekTask(t, e, sw, "task-advance")
	held.torrent.DownloadAll()
	if _, err := e.PrioritizeRange("task-advance", 0, 0, 32<<20); err != nil {
		t.Fatal(err)
	}
	held.torrent.AddClientPeer(sw.seeder)
	poll.Require(t, 30*time.Second, "the reader moves on", func() bool {
		front := firstIncompletePiece(held.torrent, PieceSpan{0, held.torrent.NumPieces()})
		return front >= 4
	})
	if _, err := e.PrioritizeRange("task-advance", 0, 0, 32<<20); err != nil {
		t.Fatal(err)
	}
	last := -1
	for moves := 0; moves < 3; moves++ {
		var front int
		poll.Require(t, 30*time.Second, "the reader reaches a new first incomplete piece", func() bool {
			front = firstIncompletePiece(held.torrent, PieceSpan{0, held.torrent.NumPieces()})
			return front >= 0 && front != last
		})
		last = front
		if _, err := e.PrioritizeRange("task-advance", 0, pieceOffset(front), 32<<20); err != nil {
			t.Fatal(err)
		}
	}
	if got := sw.cancels.Load(); got != 0 {
		t.Fatalf("the seeder received %d Cancel messages, want 0", got)
	}
}

func TestASeekToAPieceAlreadyHereCancelsNothing(t *testing.T) {
	sw := newSeekSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	held := addSeekTask(t, e, sw, "task-here")
	held.torrent.DownloadAll()
	held.torrent.AddClientPeer(sw.seeder)
	var done int
	poll.Require(t, 30*time.Second, "a piece is complete", func() bool {
		done = firstCompletePiece(held.torrent)
		return done >= 0
	})
	sw.cancels.Store(0)
	span, err := e.PrioritizeRange("task-here", 0, pieceOffset(done), seekPieceLength)
	if err != nil {
		t.Fatal(err)
	}
	if span != (PieceSpan{Begin: done, End: done + 1}) {
		t.Fatalf("span = %+v", span)
	}
	before := held.torrent.BytesCompleted()
	poll.Require(t, 30*time.Second, "the download moves on", func() bool {
		return held.torrent.BytesCompleted() > before
	})
	if got := sw.cancels.Load(); got != 0 {
		t.Fatalf("the seeder received %d Cancel messages, want 0", got)
	}
}

func TestASeekLeavesUnwantedPiecesAlone(t *testing.T) {
	sw := newSeekSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	held := addSeekTask(t, e, sw, "task-unwanted")
	if _, err := e.PrioritizeRange("task-unwanted", 0, 0, 4<<20); err != nil {
		t.Fatal(err)
	}
	held.torrent.AddClientPeer(sw.seeder)
	poll.Require(t, 30*time.Second, "the first range starts arriving", func() bool {
		return held.torrent.BytesCompleted() > 0
	})
	const target = 107
	if _, err := e.PrioritizeRanges("task-unwanted", []FileRange{
		{FileIndex: 0, Offset: pieceOffset(target), Length: 1 << 20},
	}); err != nil {
		t.Fatal(err)
	}
	poll.Require(t, 30*time.Second, "the new range is complete", func() bool {
		for piece := target; piece < target+4; piece++ {
			if !held.torrent.PieceState(piece).Complete {
				return false
			}
		}
		return true
	})
	const outside = 20
	state := held.torrent.PieceState(outside)
	if state.Complete || state.Priority != torrent.PiecePriorityNone {
		t.Fatalf("piece %d outside both ranges is complete=%v priority=%v", outside, state.Complete, state.Priority)
	}
}

func TestPausingAfterASeekEndsTheNudges(t *testing.T) {
	sw := newSeekSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	held := addSeekTask(t, e, sw, "task-pause")
	held.torrent.DownloadAll()
	held.torrent.AddClientPeer(sw.seeder)
	poll.Require(t, 30*time.Second, "the download starts", func() bool {
		return held.torrent.BytesCompleted() >= 1<<20
	})
	if _, err := e.PrioritizeRange("task-pause", 0, pieceOffset(107), 1<<20); err != nil {
		t.Fatal(err)
	}
	held.mu.Lock()
	done := held.nudgeDone
	starts := held.nudgeStarts
	resumeAt := held.resumeAt
	held.mu.Unlock()
	if starts != 1 || done == nil {
		t.Fatalf("nudge goroutine starts = %d, done = %v", starts, done)
	}
	e.Pause("task-pause", "")
	poll.Require(t, 5*time.Second, "the nudge goroutine ends when the torrent is dropped", func() bool {
		select {
		case <-done:
			return true
		default:
			return false
		}
	})
	poll.Require(t, 5*time.Second, "the resume delay passes after the pause", func() bool {
		return time.Now().After(resumeAt.Add(resumeDelay + 50*time.Millisecond))
	})
}
