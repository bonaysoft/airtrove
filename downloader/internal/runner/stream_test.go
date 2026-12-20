package runner

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/poll"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

const fakePieceLength = 4

type fakeStreamEngine struct {
	mu       sync.Mutex
	complete map[int]bool
	wants    []streamWant
	ranges   [][]engine.FileRange
	notify   chan int
}

func newFakeStreamEngine(complete ...int) *fakeStreamEngine {
	f := &fakeStreamEngine{complete: map[int]bool{}, notify: make(chan int, 16)}
	for _, p := range complete {
		f.complete[p] = true
	}
	return f
}

func (f *fakeStreamEngine) PrioritizeRanges(_ string, ranges []engine.FileRange) ([]engine.PieceSpan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	newest := ranges[0]
	f.wants = append(f.wants, streamWant{fileIdx: newest.FileIndex, offset: newest.Offset, length: newest.Length})
	f.ranges = append(f.ranges, ranges)
	spans := make([]engine.PieceSpan, len(ranges))
	for i, r := range ranges {
		spans[i] = engine.PieceSpan{Begin: int(r.Offset / fakePieceLength), End: min(10, int((r.Offset+r.Length+fakePieceLength-1)/fakePieceLength))}
	}
	return spans, nil
}

func (f *fakeStreamEngine) SubscribePieces(string) (<-chan int, func(), error) {
	return f.notify, func() {}, nil
}

func (f *fakeStreamEngine) PieceComplete(_ string, piece int) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.complete[piece], nil
}

func (f *fakeStreamEngine) ReadPiece(_ string, piece int) ([]byte, error) {
	return []byte(fmt.Sprintf("p%03d", piece)), nil
}

func (f *fakeStreamEngine) ReleasePiece(_ string, _ []byte) {}

func (f *fakeStreamEngine) finish(piece int) {
	f.mu.Lock()
	f.complete[piece] = true
	f.mu.Unlock()
	f.notify <- piece
}

func (f *fakeStreamEngine) wanted() []streamWant {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]streamWant(nil), f.wants...)
}

type pieceServer struct {
	*httptest.Server
	mu     sync.Mutex
	pieces []string
	auth   []string
	status int
}

func newPieceServer(t *testing.T) *pieceServer {
	s := &pieceServer{status: http.StatusNoContent}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		defer s.mu.Unlock()
		if r.Method != http.MethodPut || r.ContentLength != int64(len(body)) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		s.pieces = append(s.pieces, fmt.Sprintf("%s=%s", r.URL.Path, body))
		s.auth = append(s.auth, r.Header.Get("Authorization"))
		w.WriteHeader(s.status)
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *pieceServer) received() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.pieces...)
}

func discardLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	poll.Require(t, 5*time.Second, what, ok)
}

func streamingRunner(t *testing.T, stream StreamEngine, server *pieceServer, beforeMetadata func()) (*Runner, chan struct{}) {
	t.Helper()
	release := make(chan struct{})
	eng := newFakeEngine(func(ctx context.Context, _ engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
		if beforeMetadata != nil {
			beforeMetadata()
		}
		cb.OnMetadata(engine.Metadata{
			InfoHash: "abc", TotalBytes: 40, Name: "Film", PieceLength: fakePieceLength, PieceCount: 10,
			Files: []engine.TorrentFile{{Index: 0, Path: "Film/film.mp4", Offset: 0, Length: 40}},
		})
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil, ctx.Err()
	})
	r := New(Config{DownloadDir: t.TempDir(), Stream: stream}, eng, &fakeUploader{})
	r.SetSender(&recordingSender{})
	t.Cleanup(func() {
		r.OnTaskCancel(context.Background(), protocol.TaskControl{DownloadID: "task-1"})
		r.Wait()
	})
	return r, release
}

func assign(server *pieceServer, stream *protocol.TaskStream) protocol.TaskAssign {
	return protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-1",
		UploadToken:   "upload-token",
		UploadBaseURL: server.URL + "/api/downloads/task-1/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
		Stream:        stream,
	}
}

func TestRunnerStreamsTheWantedPiecesAsTheyComplete(t *testing.T) {
	server := newPieceServer(t)
	stream := newFakeStreamEngine(0, 1, 3)
	r, _ := streamingRunner(t, stream, server, nil)

	r.OnTaskAssign(context.Background(), assign(server, &protocol.TaskStream{FileIdx: 0}))
	waitUntil(t, "the first wanted pieces", func() bool { return len(server.received()) == 2 })
	if got := stream.wanted()[0]; got != (streamWant{fileIdx: 0, offset: 0, length: defaultStreamReadahead}) {
		t.Fatalf("first want = %+v", got)
	}
	want := []string{"/api/downloads/task-1/stream-pieces/0=p000", "/api/downloads/task-1/stream-pieces/1=p001"}
	got := server.received()
	slices.Sort(got)
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("uploaded %v, want %v", got, want)
	}
	server.mu.Lock()
	auth := server.auth[0]
	server.mu.Unlock()
	if auth != "Bearer upload-token" {
		t.Fatalf("authorization = %q", auth)
	}

	stream.finish(2)
	waitUntil(t, "pieces 2 and 3", func() bool { return len(server.received()) == 4 })
	next := server.received()[2:]
	slices.Sort(next)
	if fmt.Sprint(next) != fmt.Sprint([]string{"/api/downloads/task-1/stream-pieces/2=p002", "/api/downloads/task-1/stream-pieces/3=p003"}) {
		t.Fatalf("after piece 2 completed uploaded %v", next)
	}

	r.OnStreamWant(context.Background(), protocol.StreamWant{DownloadID: "task-1", FileIdx: 0, Offset: 32, Length: 8})
	stream.finish(5)
	stream.finish(8)
	stream.finish(9)
	waitUntil(t, "pieces 8 and 9", func() bool { return len(server.received()) == 6 })
	after := server.received()[4:]
	slices.Sort(after)
	if fmt.Sprint(after) != fmt.Sprint([]string{"/api/downloads/task-1/stream-pieces/8=p008", "/api/downloads/task-1/stream-pieces/9=p009"}) {
		t.Fatalf("after the seek uploaded %v", after)
	}
	if got := stream.wanted()[1]; got != (streamWant{fileIdx: 0, offset: 32, length: 8}) {
		t.Fatalf("seek want = %+v", got)
	}
}

func TestRunnerKeepsAWantThatArrivesBeforeTheMetadata(t *testing.T) {
	server := newPieceServer(t)
	stream := newFakeStreamEngine(6)
	var r *Runner
	r, _ = streamingRunner(t, stream, server, func() {
		r.OnStreamWant(context.Background(), protocol.StreamWant{DownloadID: "task-1", FileIdx: 0, Offset: 24, Length: 8})
	})
	r.OnTaskAssign(context.Background(), assign(server, nil))
	waitUntil(t, "piece 6", func() bool { return len(server.received()) == 1 })
	if got := stream.wanted(); len(got) != 1 || got[0].offset != 24 {
		t.Fatalf("wants = %+v", got)
	}
}

func TestStreamerStopsWhenTheInstanceTakesNoMorePieces(t *testing.T) {
	server := newPieceServer(t)
	server.status = http.StatusConflict
	stream := newFakeStreamEngine(0)
	s := newStreamer("task-1", stream, pieceUploader(server.Client(), server.URL+"/api/downloads/task-1/uploads", "upload-token"), discardLogger())
	done := make(chan struct{})
	go func() {
		s.run(context.Background())
		close(done)
	}()
	if err := s.want(streamWant{fileIdx: 0}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the streamer went on after Airtrove refused a piece")
	}
	if got := server.received(); len(got) != 1 {
		t.Fatalf("uploads = %v", got)
	}
}

func TestStreamPieceURL(t *testing.T) {
	got, err := protocol.StreamPieceURL("https://app.test/api/downloads/d-1/uploads/", 7)
	if err != nil || got != "https://app.test/api/downloads/d-1/stream-pieces/7" {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := protocol.StreamPieceURL("https://app.test/api/elsewhere", 0); err == nil {
		t.Fatal("an upload base URL without /uploads was accepted")
	}
}

type gatedPut struct {
	started chan int
	release chan struct{}
}

func newGatedPut() *gatedPut {
	return &gatedPut{started: make(chan int, 16), release: make(chan struct{})}
}

func (g *gatedPut) put(ctx context.Context, piece int, _ []byte) error {
	g.started <- piece
	select {
	case <-g.release:
	case <-ctx.Done():
		return ctx.Err()
	}
	return nil
}

func (g *gatedPut) next(t *testing.T) int {
	t.Helper()
	select {
	case piece := <-g.started:
		return piece
	case <-time.After(5 * time.Second):
		t.Fatal("no piece went up")
		return -1
	}
}

func runStreamer(t *testing.T, s *streamer) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		s.run(ctx)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
}

func TestStreamerUploadsThePieceThePlayerWaitsForFirst(t *testing.T) {
	// [spec: downloads/streaming/seek-first]
	stream := newFakeStreamEngine(1, 2, 3, 4, 5)
	s := newStreamer("task-1", stream, nil, discardLogger())
	if err := s.want(streamWant{fileIdx: 0, offset: 0, length: 40}); err != nil {
		t.Fatal(err)
	}
	if piece, ok, err := s.nextWanted(map[int]bool{}); err != nil || ok {
		t.Fatalf("picked piece %d (%v, %v) while the player waits for piece 0", piece, ok, err)
	}
	stream.finish(0)
	inFlight := map[int]bool{}
	for want := 0; want <= 5; want++ {
		piece, ok, err := s.nextWanted(inFlight)
		if err != nil || !ok || piece != want {
			t.Fatalf("picked piece %d (%v, %v), want %d", piece, ok, err, want)
		}
		inFlight[piece] = true
	}
	if piece, ok, _ := s.nextWanted(inFlight); ok {
		t.Fatalf("picked piece %d past the first piece not downloaded yet", piece)
	}
}

func TestStreamerTurnsToANewPositionAfterThePieceInFlight(t *testing.T) {
	// [spec: downloads/streaming/seek-first]
	stream := newFakeStreamEngine(0, 1, 2, 3, 8, 9)
	gate := newGatedPut()
	s := newStreamer("task-1", stream, gate.put, discardLogger())
	s.maxUploads = 1
	runStreamer(t, s)
	if err := s.want(streamWant{fileIdx: 0, offset: 0, length: 16}); err != nil {
		t.Fatal(err)
	}
	if got := gate.next(t); got != 0 {
		t.Fatalf("first upload = piece %d, want 0", got)
	}
	if err := s.want(streamWant{fileIdx: 0, offset: 32, length: 8}); err != nil {
		t.Fatal(err)
	}
	gate.release <- struct{}{}
	if got := gate.next(t); got != 8 {
		t.Fatalf("after the seek uploaded piece %d, want 8", got)
	}
	close(gate.release)
	if got := gate.next(t); got != 9 {
		t.Fatalf("then uploaded piece %d, want 9", got)
	}
}

func TestStreamerUploadsSeveralPiecesAtOnce(t *testing.T) {
	// [spec: downloads/streaming/seek-fast]
	stream := newFakeStreamEngine(0, 1, 2, 3, 4, 5, 6, 7, 8, 9)
	gate := newGatedPut()
	s := newStreamer("task-1", stream, gate.put, discardLogger())
	s.maxUploads = 4
	runStreamer(t, s)
	if err := s.want(streamWant{fileIdx: 0, offset: 0, length: 40}); err != nil {
		t.Fatal(err)
	}
	started := map[int]bool{}
	for range 4 {
		started[gate.next(t)] = true
	}
	if fmt.Sprint(started) != fmt.Sprint(map[int]bool{0: true, 1: true, 2: true, 3: true}) {
		t.Fatalf("started %v at once, want pieces 0 to 3", started)
	}
	gate.release <- struct{}{}
	if got := gate.next(t); got != 4 {
		t.Fatalf("after one upload ended started piece %d, want 4", got)
	}
	close(gate.release)
}

func TestStreamerKeepsAPositionWhileAPlayerSeeksElsewhere(t *testing.T) {
	// [spec: downloads/streaming/overlapping-readers]
	stream := newFakeStreamEngine(0, 1, 8, 9)
	var mu sync.Mutex
	uploaded := map[int]bool{}
	put := func(_ context.Context, piece int, _ []byte) error {
		mu.Lock()
		defer mu.Unlock()
		uploaded[piece] = true
		return nil
	}
	s := newStreamer("task-1", stream, put, discardLogger())
	runStreamer(t, s)
	if err := s.want(streamWant{fileIdx: 0, offset: 0, length: 8}); err != nil {
		t.Fatal(err)
	}
	if err := s.want(streamWant{fileIdx: 0, offset: 32, length: 8}); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, "the pieces of both positions", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(uploaded) == 4
	})
	last := stream.ranges[len(stream.ranges)-1]
	if fmt.Sprint(last) != fmt.Sprint([]engine.FileRange{{FileIndex: 0, Offset: 32, Length: 8}, {FileIndex: 0, Offset: 0, Length: 8}}) {
		t.Fatalf("ranges = %+v, want the new position first, then the earlier one", last)
	}

	if err := s.want(streamWant{fileIdx: 0, offset: 4, length: 8}); err != nil {
		t.Fatal(err)
	}
	last = stream.ranges[len(stream.ranges)-1]
	if fmt.Sprint(last) != fmt.Sprint([]engine.FileRange{{FileIndex: 0, Offset: 4, Length: 8}, {FileIndex: 0, Offset: 32, Length: 8}}) {
		t.Fatalf("ranges = %+v, want the moved position first and no copy of its old one", last)
	}
}

func TestStreamerKeepsTheNewestPositionFirstWhenAnOlderOneIsAskedForAgain(t *testing.T) {
	// [spec: downloads/streaming/overlapping-readers]
	stream := newFakeStreamEngine()
	s := newStreamer("task-1", stream, nil, discardLogger())
	old := streamWant{fileIdx: 0, offset: 0, length: 8}
	for _, w := range []streamWant{old, {fileIdx: 0, offset: 32, length: 8}, old} {
		if err := s.want(w); err != nil {
			t.Fatal(err)
		}
	}
	s.mu.Lock()
	first := s.wants[0].want
	s.mu.Unlock()
	if first.offset != 32 {
		t.Fatalf("first position = %+v, want the newest one at offset 32", first)
	}
}

func TestStreamerKeepsASeekFirstWhenTheOverlappingOldRangeRefreshes(t *testing.T) {
	stream := newFakeStreamEngine()
	s := newStreamer("task-1", stream, nil, discardLogger())
	old := streamWant{readerID: "initial", fileIdx: 0, offset: 0, length: 36}
	seek := streamWant{readerID: "seek", fileIdx: 0, offset: 32, length: 8}
	advanced := streamWant{readerID: "initial", fileIdx: 0, offset: 4, length: 36}
	for _, w := range []streamWant{old, seek, old, advanced} {
		if err := s.want(w); err != nil {
			t.Fatal(err)
		}
	}
	if first := s.wants[0].want; first != seek {
		t.Fatalf("first position = %+v, want the seek at offset %d", first, seek.offset)
	}
	if len(s.wants) != 2 || s.wants[1].want != advanced {
		t.Fatalf("wanted positions = %+v, want one position per reader", s.wants)
	}
}

func TestStreamerForgetsAPositionNobodyAsksForAgain(t *testing.T) {
	stream := newFakeStreamEngine()
	s := newStreamer("task-1", stream, nil, discardLogger())
	now := time.Date(2026, 12, 4, 0, 0, 0, 0, time.UTC)
	s.now = func() time.Time { return now }
	if err := s.want(streamWant{fileIdx: 0, offset: 0, length: 8}); err != nil {
		t.Fatal(err)
	}
	now = now.Add(streamWantTTL)
	if err := s.want(streamWant{fileIdx: 0, offset: 32, length: 8}); err != nil {
		t.Fatal(err)
	}
	last := stream.ranges[len(stream.ranges)-1]
	if len(last) != 1 || last[0].Offset != 32 {
		t.Fatalf("ranges = %+v, want only the position asked for within %v", last, streamWantTTL)
	}
}
