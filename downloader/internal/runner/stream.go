package runner

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

type StreamEngine interface {
	PrioritizeRanges(downloadID string, ranges []engine.FileRange) ([]engine.PieceSpan, error)
	SubscribePieces(downloadID string) (<-chan int, func(), error)
	PieceComplete(downloadID string, piece int) (bool, error)
	ReadPiece(downloadID string, piece int) ([]byte, error)
	ReleasePiece(downloadID string, data []byte)
}

const (
	defaultStreamReadahead = 32 << 20
	defaultStreamUploads   = 3
)

var (
	streamUploadRetry = 2 * time.Second
	maxStreamWants    = 4
	streamWantTTL     = 30 * time.Second
)

type streamWant struct {
	readerID string
	fileIdx  int
	offset   int64
	length   int64
}

func (w streamWant) overlaps(o streamWant) bool {
	return w.fileIdx == o.fileIdx && w.offset < o.offset+o.length && o.offset < w.offset+w.length
}

type wantedSpan struct {
	want streamWant
	span engine.PieceSpan
	at   time.Time
}

type streamer struct {
	downloadID string
	engine     StreamEngine
	put        func(ctx context.Context, piece int, data []byte) error
	log        *slog.Logger
	now        func() time.Time
	maxUploads int

	mu       sync.Mutex
	wants    []wantedSpan
	uploaded map[int]bool
	kick     chan struct{}
}

func newStreamer(downloadID string, eng StreamEngine, put func(context.Context, int, []byte) error, log *slog.Logger) *streamer {
	return &streamer{
		downloadID: downloadID,
		engine:     eng,
		put:        put,
		log:        log,
		now:        time.Now,
		maxUploads: defaultStreamUploads,
		uploaded:   map[int]bool{},
		kick:       make(chan struct{}, 1),
	}
}

func (s *streamer) want(w streamWant) error {
	if w.length <= 0 {
		w.length = defaultStreamReadahead
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if i := s.indexOf(w); i >= 0 && now.Sub(s.wants[i].at) < streamWantTTL {
		s.wants[i].at = now
		return nil
	}
	wants := make([]wantedSpan, 0, maxStreamWants+1)
	matched := false
	for _, held := range s.wants {
		if now.Sub(held.at) >= streamWantTTL {
			continue
		}
		if w.readerID != "" && held.want.readerID == w.readerID {
			held.want = w
			held.at = now
			matched = true
		} else if w.readerID == "" && held.want.readerID == "" && held.want.overlaps(w) {
			continue
		}
		wants = append(wants, held)
	}
	if !matched {
		wants = append([]wantedSpan{{want: w, at: now}}, wants...)
	}
	wants = wants[:min(len(wants), maxStreamWants)]
	ranges := make([]engine.FileRange, len(wants))
	for i, held := range wants {
		ranges[i] = engine.FileRange{FileIndex: held.want.fileIdx, Offset: held.want.offset, Length: held.want.length}
	}
	spans, err := s.engine.PrioritizeRanges(s.downloadID, ranges)
	if err != nil {
		return err
	}
	for i, span := range spans {
		wants[i].span = span
	}
	s.wants = wants
	s.wake()
	return nil
}

func (s *streamer) indexOf(w streamWant) int {
	for i, held := range s.wants {
		if held.want == w {
			return i
		}
	}
	return -1
}

func (s *streamer) wake() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

type pieceUpload struct {
	piece int
	err   error
}

func (s *streamer) run(ctx context.Context) {
	completed, stop, err := s.engine.SubscribePieces(s.downloadID)
	if err != nil {
		s.log.Warn("cannot follow the torrent's pieces for streaming", "error", err)
		return
	}
	defer stop()
	retry := time.NewTimer(0)
	if !retry.Stop() {
		<-retry.C
	}
	defer retry.Stop()
	inFlight := map[int]bool{}
	results := make(chan pieceUpload, s.maxUploads)
	paused := false
	for {
		if !paused {
			if err := s.startUploads(ctx, inFlight, results); err != nil {
				s.log.Warn("cannot read a stream piece", "error", err)
				paused = true
				retry.Reset(streamUploadRetry)
			}
		}
		select {
		case <-ctx.Done():
			return
		case _, ok := <-completed:
			if !ok {
				return
			}
		case <-s.kick:
		case <-retry.C:
			paused = false
		case done := <-results:
			delete(inFlight, done.piece)
			switch {
			case done.err == nil:
				s.mu.Lock()
				s.uploaded[done.piece] = true
				s.mu.Unlock()
			case ctx.Err() != nil:
				return
			case isFinalStreamError(done.err):
				s.log.Info("the task no longer streams", "error", done.err)
				return
			default:
				s.log.Warn("failed to upload a stream piece", "piece", done.piece, "error", done.err)
				if !paused {
					paused = true
					retry.Reset(streamUploadRetry)
				}
			}
		}
	}
}

func (s *streamer) startUploads(ctx context.Context, inFlight map[int]bool, results chan<- pieceUpload) error {
	for len(inFlight) < s.maxUploads {
		piece, ok, err := s.nextWanted(inFlight)
		if err != nil || !ok {
			return err
		}
		data, err := s.engine.ReadPiece(s.downloadID, piece)
		if err != nil {
			return err
		}
		inFlight[piece] = true
		go func() {
			defer s.engine.ReleasePiece(s.downloadID, data)
			err := s.put(ctx, piece, data)
			if err == nil {
				s.log.Debug("uploaded stream piece", "piece", piece, "bytes", len(data))
			} else {
				err = fmt.Errorf("piece %d: %w", piece, err)
			}
			results <- pieceUpload{piece: piece, err: err}
		}()
	}
	return nil
}

func (s *streamer) nextWanted(inFlight map[int]bool) (int, bool, error) {
	s.mu.Lock()
	wants := append([]wantedSpan(nil), s.wants...)
	s.mu.Unlock()
	for _, wanted := range wants {
		for piece := wanted.span.Begin; piece < wanted.span.End; piece++ {
			s.mu.Lock()
			done := s.uploaded[piece]
			s.mu.Unlock()
			if done || inFlight[piece] {
				continue
			}
			complete, err := s.engine.PieceComplete(s.downloadID, piece)
			if err != nil {
				return 0, false, err
			}
			if complete {
				return piece, true, nil
			}
			break
		}
	}
	return 0, false, nil
}

func pieceUploader(client *http.Client, uploadBaseURL, uploadToken string) func(context.Context, int, []byte) error {
	return func(ctx context.Context, piece int, data []byte) error {
		target, err := protocol.StreamPieceURL(uploadBaseURL, piece)
		if err != nil {
			return err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPut, target, bytes.NewReader(data))
		if err != nil {
			return err
		}
		req.ContentLength = int64(len(data))
		req.Header.Set("Content-Type", "application/octet-stream")
		req.Header.Set("Authorization", "Bearer "+uploadToken)
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent {
			return &pieceUploadError{status: resp.StatusCode}
		}
		return nil
	}
}

type pieceUploadError struct{ status int }

func (e *pieceUploadError) Error() string {
	return fmt.Sprintf("stream piece upload returned HTTP %d", e.status)
}

func isFinalStreamError(err error) bool {
	var upload *pieceUploadError
	return errors.As(err, &upload) && (upload.status == http.StatusConflict || upload.status == http.StatusNotFound)
}
