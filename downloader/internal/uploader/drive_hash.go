package uploader

import (
	"context"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

type blockDigest struct {
	hash   hash.Hash
	length int64
	used   int64
	record func([]byte)
}

func (b *blockDigest) flush() {
	if b.used != 0 {
		b.record(b.hash.Sum(nil))
		b.hash.Reset()
		b.used = 0
	}
}

func (b *blockDigest) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) != 0 {
		size := min(b.length-b.used, int64(len(p)))
		b.hash.Write(p[:size])
		b.used += size
		if b.used != b.length {
			break
		}
		b.flush()
		p = p[size:]
	}
	return n, nil
}

type readCounter struct {
	from   io.Reader
	onRead func(int64)
}

func (c *readCounter) Read(p []byte) (int, error) {
	n, err := c.from.Read(p)
	if n > 0 && c.onRead != nil {
		c.onRead(int64(n))
	}
	return n, err
}

func gcidBlockSize(size int64) int64 {
	switch {
	case size <= 128<<20:
		return 256 << 10
	case size <= 256<<20:
		return 512 << 10
	case size <= 512<<20:
		return 1 << 20
	default:
		return 2 << 20
	}
}

func fileSection(f *os.File, h hash.Hash, start, length int64) error {
	_, err := io.CopyN(h, io.NewSectionReader(f, start, length), length)
	return err
}

// [spec: cloud-drives/digests]
func DriveDigests(ctx context.Context, path string, size int64, challenge *protocol.UploadChallenge, set *HashSet, onRead func(int64)) (*protocol.DriveHashes, error) {
	if size <= 0 || challenge == nil || len(challenge.Algorithms) == 0 {
		return nil, errors.New("empty file or digest challenge")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	result := &protocol.DriveHashes{}
	var writers []io.Writer
	var blocks []*blockDigest
	var finish []func()
	add := func(h hash.Hash, target *string) {
		writers = append(writers, h)
		finish = append(finish, func() { *target = hex.EncodeToString(h.Sum(nil)) })
	}
	if set != nil {
		writers = append(writers, set)
	}
	seen := map[string]bool{}
	for _, alg := range challenge.Algorithms {
		if seen[alg] {
			return nil, errors.New("duplicate digest challenge")
		}
		seen[alg] = true
		if alg == "partMd5" {
			if partSize := challenge.PartSizeBytes; partSize < 1<<20 || partSize > 100<<20 || size > 50000*partSize {
				return nil, errors.New("invalid upload digest part size or count")
			}
		}
		if set.covers(alg, challenge.PartSizeBytes) {
			finish = append(finish, func() { set.fill(result, alg, challenge.PartSizeBytes) })
			continue
		}
		switch alg {
		case "md5":
			add(md5.New(), &result.MD5)
		case "sha1":
			add(sha1.New(), &result.SHA1)
		case "sha256":
			add(sha256.New(), &result.SHA256)
		case "prefixMd5":
			h := md5.New()
			if err := fileSection(f, h, 0, min(size, prefixMD5Bytes)); err != nil {
				return nil, err
			}
			result.PrefixMD5 = hex.EncodeToString(h.Sum(nil))
		case "prefixSha1":
			h := sha1.New()
			if err := fileSection(f, h, 0, min(size, prefixSHA1Bytes)); err != nil {
				return nil, err
			}
			result.PrefixSHA1 = hex.EncodeToString(h.Sum(nil))
		case "gcid":
			digest := sha1.New()
			blocks = append(blocks, &blockDigest{hash: sha1.New(), length: gcidBlockSize(size), record: func(sum []byte) { digest.Write(sum) }})
			finish = append(finish, func() { result.GCID = hex.EncodeToString(digest.Sum(nil)) })
		case "partMd5":
			partSize := challenge.PartSizeBytes
			result.PartSizeBytes = partSize
			blocks = append(blocks, &blockDigest{hash: md5.New(), length: partSize, record: func(sum []byte) { result.PartMD5 = append(result.PartMD5, hex.EncodeToString(sum)) }})
		default:
			return nil, errors.New("unsupported upload digest, update the download node")
		}
	}
	for _, block := range blocks {
		writers = append(writers, block)
	}
	if len(writers) == 0 {
		return nil, errors.New("missing file digest")
	}
	out := io.MultiWriter(writers...)
	ahead := newReadAhead(f)
	defer ahead.Close()
	source := &readCounter{from: ahead, onRead: onRead}
	buf := make([]byte, 256<<10)
	var read int64
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		n, err := source.Read(buf)
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		read += int64(n)
		if _, err = out.Write(buf[:n]); err != nil {
			return nil, err
		}
	}
	if read != size {
		return nil, fmt.Errorf("file size changed during upload proof: expected %d, read %d", size, read)
	}
	for _, block := range blocks {
		block.flush()
	}
	for _, finalize := range finish {
		finalize()
	}
	return result, nil
}

type ProofRequest struct {
	Path        string `json:"path"`
	Key         string `json:"key"`
	Start       int64  `json:"start"`
	End         int64  `json:"end"`
	SecondStart *int64 `json:"secondStart,omitempty"`
}

func (r *ProofRequest) Error() string { return "the drive requested an additional upload proof" }

// [spec: cloud-drives/digests]
func (r *ProofRequest) Answer(files []protocol.ManifestFile, local map[string]string) error {
	for _, file := range files {
		if file.Path != r.Path {
			continue
		}
		hashes := file.Digests
		if hashes == nil || (r.SecondStart == nil && hashes.PrefixSHA1 == "") || hashes.SHA1 == "" || hashes.Proof != nil || r.Key == "" || len(r.Key) > 256 || r.Start < 0 || r.End < r.Start || r.End >= file.SizeBytes || r.End-r.Start >= 16<<20 {
			return errors.New("invalid or repeated range proof challenge")
		}
		f, err := os.Open(local[file.Path])
		if err != nil {
			return err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return err
		}
		if info.Size() != file.SizeBytes {
			return errors.New("file size changed before range proof")
		}
		if r.SecondStart != nil {
			if hashes.MD5 == "" || *r.SecondStart < 0 || *r.SecondStart >= file.SizeBytes || r.End-r.Start+1 != min(int64(8), file.SizeBytes-r.Start) {
				return errors.New("invalid sample proof challenge")
			}
			codes := make([]string, 2)
			for i, start := range []int64{r.Start, *r.SecondStart} {
				sample := make([]byte, min(int64(8), file.SizeBytes-start))
				if _, err := f.ReadAt(sample, start); err != nil {
					return err
				}
				codes[i] = base64.StdEncoding.EncodeToString(sample)
			}
			hashes.Proof = &protocol.DriveProof{Key: r.Key, Codes: codes}
			return nil
		}
		h := sha1.New()
		if err := fileSection(f, h, r.Start, r.End-r.Start+1); err != nil {
			return err
		}
		hashes.Proof = &protocol.DriveProof{Key: r.Key, SHA1: hex.EncodeToString(h.Sum(nil))}
		return nil
	}
	return errors.New("cannot prove a file outside the download manifest")
}
