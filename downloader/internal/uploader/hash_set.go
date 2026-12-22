package uploader

import (
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"hash"
	"io"
	"slices"
	"sync"

	"github.com/bonaysoft/airtrove/downloader/internal/hashcache"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

const (
	prefixMD5Bytes  = 256 << 10
	prefixSHA1Bytes = 128 << 10
)

var hashSetParts = []struct {
	kind string
	size int64
}{{hashcache.Part4MMD5, 4 << 20}, {hashcache.Part10MMD5, 10 << 20}}

// [spec: downloads/hash-cache/reporting/hashed-while-read]
type HashSet struct {
	size                    int64
	read                    int64
	md5, sha1, sha256, gcid hash.Hash
	prefixMD5, prefixSHA1   *prefixDigest
	lanes                   []io.Writer
	blocks                  []*blockDigest
	parts                   [][]string
	sealed                  []hashcache.Hash
}

type prefixDigest struct {
	hash hash.Hash
	left int64
}

func (p *prefixDigest) Write(data []byte) (int, error) {
	taken := min(p.left, int64(len(data)))
	p.hash.Write(data[:taken])
	p.left -= taken
	return len(data), nil
}

func NewHashSet(size int64) *HashSet {
	if size <= 0 || size > hashcache.MaxFileSize {
		return nil
	}
	s := &HashSet{
		size: size, md5: md5.New(), sha1: sha1.New(), sha256: sha256.New(), gcid: sha1.New(),
		prefixMD5:  &prefixDigest{hash: md5.New(), left: prefixMD5Bytes},
		prefixSHA1: &prefixDigest{hash: sha1.New(), left: prefixSHA1Bytes},
		parts:      make([][]string, len(hashSetParts)),
	}
	s.blocks = append(s.blocks, &blockDigest{hash: sha1.New(), length: gcidBlockSize(size), record: func(sum []byte) { s.gcid.Write(sum) }})
	for i, part := range hashSetParts {
		s.blocks = append(s.blocks, &blockDigest{hash: md5.New(), length: part.size, record: func(sum []byte) {
			s.parts[i] = append(s.parts[i], hex.EncodeToString(sum))
		}})
	}
	s.lanes = []io.Writer{s.md5, s.sha1, s.sha256, io.MultiWriter(s.prefixMD5, s.prefixSHA1)}
	for _, block := range s.blocks {
		s.lanes = append(s.lanes, block)
	}
	return s
}

func (s *HashSet) Write(p []byte) (int, error) {
	var wg sync.WaitGroup
	for _, lane := range s.lanes[1:] {
		wg.Go(func() { _, _ = lane.Write(p) })
	}
	_, _ = s.lanes[0].Write(p)
	wg.Wait()
	s.read += int64(len(p))
	return len(p), nil
}

func (s *HashSet) IsUnread() bool {
	return s != nil && s.read == 0
}

func (s *HashSet) Hashes() []hashcache.Hash {
	if s == nil || s.read != s.size {
		return nil
	}
	if s.sealed != nil {
		return s.sealed
	}
	for _, block := range s.blocks {
		block.flush()
	}
	add := func(kind string, h hash.Hash) {
		s.sealed = append(s.sealed, hashcache.Hash{Type: kind, Value: hex.EncodeToString(h.Sum(nil))})
	}
	add(hashcache.MD5, s.md5)
	add(hashcache.SHA1, s.sha1)
	add(hashcache.SHA256, s.sha256)
	add(hashcache.GCID, s.gcid)
	add(hashcache.PrefixMD5, s.prefixMD5.hash)
	add(hashcache.PrefixSHA1, s.prefixSHA1.hash)
	for i, part := range hashSetParts {
		s.sealed = append(s.sealed, hashcache.Hash{Type: part.kind, Value: s.parts[i]})
	}
	return s.sealed
}

func (s *HashSet) covers(algorithm string, partSize int64) bool {
	if s == nil {
		return false
	}
	if algorithm == "partMd5" {
		return partKind(partSize) != ""
	}
	return slices.Contains([]string{hashcache.MD5, hashcache.SHA1, hashcache.SHA256, hashcache.GCID, hashcache.PrefixMD5, hashcache.PrefixSHA1}, algorithm)
}

func partKind(partSize int64) string {
	for _, part := range hashSetParts {
		if part.size == partSize {
			return part.kind
		}
	}
	return ""
}

func (s *HashSet) fill(to *protocol.DriveHashes, algorithm string, partSize int64) {
	if algorithm == "partMd5" {
		to.PartSizeBytes = partSize
		to.PartMD5 = s.value(partKind(partSize)).([]string)
		return
	}
	field := map[string]*string{
		hashcache.MD5: &to.MD5, hashcache.SHA1: &to.SHA1, hashcache.SHA256: &to.SHA256,
		hashcache.GCID: &to.GCID, hashcache.PrefixMD5: &to.PrefixMD5, hashcache.PrefixSHA1: &to.PrefixSHA1,
	}[algorithm]
	*field = s.value(algorithm).(string)
}

func (s *HashSet) value(kind string) any {
	for _, hash := range s.Hashes() {
		if hash.Type == kind {
			return hash.Value
		}
	}
	return nil
}

type orderedTap struct {
	mu   sync.Mutex
	from io.ReaderAt
	set  *HashSet
	next int64
}

func (t *orderedTap) ReadAt(p []byte, offset int64) (int, error) {
	n, err := t.from.ReadAt(p, offset)
	t.mu.Lock()
	defer t.mu.Unlock()
	if end := offset + int64(n); offset <= t.next && end > t.next {
		_, _ = t.set.Write(p[t.next-offset : n])
		t.next = end
	}
	return n, err
}
