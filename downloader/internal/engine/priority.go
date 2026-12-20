package engine

import (
	"errors"
	"fmt"
	"io"
	"sync"

	"github.com/anacrolix/torrent"
)

const (
	urgentPieces    = 2
	nextPieces      = 2
	readaheadPieces = 8
)

func rangePriority(i int) torrent.PiecePriority {
	switch {
	case i < urgentPieces:
		return torrent.PiecePriorityNow
	case i < urgentPieces+nextPieces:
		return torrent.PiecePriorityNext
	case i < urgentPieces+nextPieces+readaheadPieces:
		return torrent.PiecePriorityReadahead
	default:
		return torrent.PiecePriorityHigh
	}
}

var ErrTorrentNotHeld = errors.New("torrent is not held by the engine")

var ErrTorrentInfoPending = errors.New("torrent metadata has not arrived")

type PieceSpan struct {
	Begin int
	End   int
}

func (s PieceSpan) Len() int { return s.End - s.Begin }

func pieceSpan(fileOffset, fileLength, offset, length, pieceLength int64, numPieces int) (PieceSpan, error) {
	if pieceLength <= 0 || numPieces <= 0 {
		return PieceSpan{}, errors.New("torrent has no pieces")
	}
	if offset < 0 || offset >= fileLength {
		return PieceSpan{}, fmt.Errorf("offset %d is outside the file of %d bytes", offset, fileLength)
	}
	end := fileLength
	if length > 0 {
		end = min(fileLength, offset+length)
	}
	begin := int((fileOffset + offset) / pieceLength)
	last := int((fileOffset + end - 1) / pieceLength)
	return PieceSpan{Begin: begin, End: min(last+1, numPieces)}, nil
}

type FileRange struct {
	FileIndex int
	Offset    int64
	Length    int64
}

const earlierRangePriority = torrent.PiecePriorityHigh

func (e *TorrentEngine) PrioritizeRange(downloadID string, fileIndex int, offset, length int64) (PieceSpan, error) {
	spans, err := e.PrioritizeRanges(downloadID, []FileRange{{FileIndex: fileIndex, Offset: offset, Length: length}})
	if err != nil {
		return PieceSpan{}, err
	}
	return spans[0], nil
}

func (e *TorrentEngine) PrioritizeRanges(downloadID string, ranges []FileRange) ([]PieceSpan, error) {
	held, t, err := e.heldWithInfo(downloadID)
	if err != nil {
		return nil, err
	}
	files := t.Files()
	spans := make([]PieceSpan, len(ranges))
	want := map[int]torrent.PiecePriority{}
	for n, r := range ranges {
		if r.FileIndex < 0 || r.FileIndex >= len(files) {
			return nil, fmt.Errorf("file index %d is outside the torrent's %d files", r.FileIndex, len(files))
		}
		file := files[r.FileIndex]
		span, err := pieceSpan(file.Offset(), file.Length(), r.Offset, r.Length, t.Info().PieceLength, t.NumPieces())
		if err != nil {
			return nil, err
		}
		spans[n] = span
		for offset := range span.Len() {
			piece := span.Begin + offset
			prio := earlierRangePriority
			if n == 0 {
				prio = rangePriority(offset)
			}
			if current, ok := want[piece]; !ok || prio > current {
				want[piece] = prio
			}
		}
	}
	held.mu.Lock()
	defer held.mu.Unlock()
	for piece := range held.prioritized {
		if _, ok := want[piece]; !ok {
			t.Piece(piece).SetPriority(torrent.PiecePriorityNormal)
			delete(held.prioritized, piece)
		}
	}
	for piece, prio := range want {
		t.Piece(piece).SetPriority(prio)
		held.prioritized[piece] = true
	}
	return spans, nil
}

func (e *TorrentEngine) SubscribePieces(downloadID string) (<-chan int, func(), error) {
	e.mu.Lock()
	held := e.tasks[downloadID]
	e.mu.Unlock()
	if held == nil {
		return nil, nil, ErrTorrentNotHeld
	}
	sub := held.torrent.SubscribePieceStateChanges()
	out := make(chan int, 64)
	stop := make(chan struct{})
	var once sync.Once
	go func() {
		defer close(out)
		seen := map[int]bool{}
		for {
			select {
			case <-stop:
				return
			case change, ok := <-sub.Values:
				if !ok {
					return
				}
				if !change.Ok || !change.Complete || seen[change.Index] {
					continue
				}
				seen[change.Index] = true
				select {
				case out <- change.Index:
				case <-stop:
					return
				}
			}
		}
	}()
	cancel := func() {
		once.Do(func() {
			sub.Close()
			close(stop)
		})
	}
	return out, cancel, nil
}

func (e *TorrentEngine) PieceComplete(downloadID string, piece int) (bool, error) {
	_, t, err := e.heldWithInfo(downloadID)
	if err != nil {
		return false, err
	}
	if piece < 0 || piece >= t.NumPieces() {
		return false, fmt.Errorf("piece %d is outside the torrent's %d pieces", piece, t.NumPieces())
	}
	state := t.PieceState(piece)
	return state.Ok && state.Complete, nil
}

func (e *TorrentEngine) ReadPiece(downloadID string, piece int) ([]byte, error) {
	_, t, err := e.heldWithInfo(downloadID)
	if err != nil {
		return nil, err
	}
	if piece < 0 || piece >= t.NumPieces() {
		return nil, fmt.Errorf("piece %d is outside the torrent's %d pieces", piece, t.NumPieces())
	}
	if state := t.PieceState(piece); !state.Ok || !state.Complete {
		return nil, fmt.Errorf("piece %d is not complete", piece)
	}
	p := t.Piece(piece)
	pieceLen := int(p.Info().Length())
	buf := e.pieceBufs.Get().(*[]byte)
	if cap(*buf) < pieceLen {
		*buf = make([]byte, pieceLen)
	} else {
		*buf = (*buf)[:pieceLen]
	}
	n, err := p.Storage().ReadAt(*buf, 0)
	if n != pieceLen {
		return nil, fmt.Errorf("read piece %d: %d of %d bytes: %w", piece, n, pieceLen, err)
	}
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("read piece %d: %w", piece, err)
	}
	return *buf, nil
}

func (e *TorrentEngine) ReleasePiece(_ string, data []byte) {
	if cap(data) == 0 {
		return
	}
	e.pieceBufs.Put(&data)
}

func (e *TorrentEngine) heldWithInfo(downloadID string) (*torrentEntry, *torrent.Torrent, error) {
	e.mu.Lock()
	held := e.tasks[downloadID]
	e.mu.Unlock()
	if held == nil {
		return nil, nil, ErrTorrentNotHeld
	}
	t := held.torrent
	if t.Info() == nil {
		return nil, nil, ErrTorrentInfoPending
	}
	return held, t, nil
}
