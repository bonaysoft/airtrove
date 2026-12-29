package uploader

import (
	"bytes"
	"errors"
	"io"
	"testing"
)

type gatedReaderAt struct {
	from    io.ReaderAt
	started chan int64
	release chan struct{}
}

func (g *gatedReaderAt) ReadAt(p []byte, offset int64) (int, error) {
	g.started <- offset
	<-g.release
	return g.from.ReadAt(p, offset)
}

// [spec: downloads/tasks/progress/check-reads-ahead]
func TestReadAheadAsksForSeveralPartsAtOnceAndKeepsTheirOrder(t *testing.T) {
	data := sampleBytes(readAheadBlock*(readAheadDepth+3) + 17)
	gate := &gatedReaderAt{from: bytes.NewReader(data), started: make(chan int64, 100), release: make(chan struct{})}
	r := newReadAhead(gate)
	defer r.Close()
	for range readAheadDepth {
		<-gate.started
	}
	close(gate.release)
	got, err := io.ReadAll(r)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("read %d bytes of %d, the same: %v, error %v", len(got), len(data), bytes.Equal(got, data), err)
	}
}

// [spec: downloads/tasks/progress/check-reads-ahead]
func TestReadAheadReadsFilesOfAnyLength(t *testing.T) {
	for _, size := range []int{0, 1, readAheadBlock - 1, readAheadBlock, readAheadBlock + 1, readAheadBlock * readAheadDepth} {
		data := sampleBytes(size)
		r := newReadAhead(bytes.NewReader(data))
		got, err := io.ReadAll(r)
		r.Close()
		if err != nil || !bytes.Equal(got, data) {
			t.Fatalf("%d bytes: read %d, error %v", size, len(got), err)
		}
	}
}

type failingReaderAt struct {
	from io.ReaderAt
	at   int64
	err  error
}

func (f failingReaderAt) ReadAt(p []byte, offset int64) (int, error) {
	if offset >= f.at {
		return 0, f.err
	}
	return f.from.ReadAt(p, offset)
}

func TestReadAheadReportsADiskErrorAfterTheBytesBeforeIt(t *testing.T) {
	broken := errors.New("input/output error")
	data := sampleBytes(4 * readAheadBlock)
	r := newReadAhead(failingReaderAt{from: bytes.NewReader(data), at: 2 * readAheadBlock, err: broken})
	defer r.Close()
	got, err := io.ReadAll(r)
	if !errors.Is(err, broken) || !bytes.Equal(got, data[:2*readAheadBlock]) {
		t.Fatalf("read %d bytes, error %v", len(got), err)
	}
}
