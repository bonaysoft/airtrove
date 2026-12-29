package uploader

import "io"

const (
	readAheadBlock = 1 << 20
	readAheadDepth = 8
)

type readBlock struct {
	buf []byte
	n   int
	err error
}

// [spec: downloads/tasks/progress/check-reads-ahead]
type readAhead struct {
	from    io.ReaderAt
	next    int64
	pending []chan readBlock
	block   readBlock
	left    []byte
}

func newReadAhead(from io.ReaderAt) *readAhead {
	r := &readAhead{from: from}
	for range readAheadDepth {
		r.fetch(make([]byte, readAheadBlock))
	}
	return r
}

func (r *readAhead) fetch(buf []byte) {
	done := make(chan readBlock, 1)
	offset := r.next
	r.next += int64(len(buf))
	r.pending = append(r.pending, done)
	go func() {
		n, err := r.from.ReadAt(buf, offset)
		done <- readBlock{buf: buf, n: n, err: err}
	}()
}

func (r *readAhead) Read(p []byte) (int, error) {
	for len(r.left) == 0 {
		if r.block.err != nil {
			return 0, r.block.err
		}
		if r.block.buf != nil {
			r.fetch(r.block.buf)
		}
		r.block = <-r.pending[0]
		r.pending = r.pending[1:]
		r.left = r.block.buf[:r.block.n]
	}
	n := copy(p, r.left)
	r.left = r.left[n:]
	return n, nil
}

func (r *readAhead) Close() {
	for _, done := range r.pending {
		<-done
	}
	r.pending = nil
}
