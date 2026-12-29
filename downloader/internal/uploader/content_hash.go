package uploader

import (
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

const proofBytes = 8

// [spec: storages/aliyundrive-rapid-upload]
func HashForChallenge(path string, size int64, seed string, set *HashSet, onRead func(int64)) (*protocol.ContentHash, error) {
	if size <= 0 {
		return nil, nil
	}
	start, err := strconv.ParseUint(seed, 16, 64)
	if err != nil {
		return nil, fmt.Errorf("upload challenge seed %q: %w", seed, err)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	digest := sha1.New()
	var out io.Writer = digest
	if set != nil {
		digest, out = set.sha1, set
	}
	ahead := newReadAhead(f)
	defer ahead.Close()
	n, err := io.Copy(out, &readCounter{from: ahead, onRead: onRead})
	if err != nil {
		return nil, fmt.Errorf("hash %s: %w", path, err)
	}
	if n != size {
		return nil, fmt.Errorf("hash %s: read %d bytes, expected %d", path, n, size)
	}
	offset := int64(start % uint64(size))
	proof := make([]byte, min(proofBytes, size-offset))
	if _, err := f.ReadAt(proof, offset); err != nil {
		return nil, fmt.Errorf("read proof of %s: %w", path, err)
	}
	return &protocol.ContentHash{
		SHA1:  strings.ToUpper(hex.EncodeToString(digest.Sum(nil))),
		Proof: base64.StdEncoding.EncodeToString(proof),
	}, nil
}
