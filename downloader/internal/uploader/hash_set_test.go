package uploader

import (
	"bytes"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/hashcache"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

func fullHashes(data []byte) []hashcache.Hash {
	block := gcidBlockSize(int64(len(data)))
	gcid := sha1.New()
	for start := int64(0); start < int64(len(data)); start += block {
		sum := sha1.Sum(data[start:min(int64(len(data)), start+block)])
		gcid.Write(sum[:])
	}
	parts := func(size int) (list []string) {
		for start := 0; start < len(data); start += size {
			list = append(list, fmt.Sprintf("%x", md5.Sum(data[start:min(len(data), start+size)])))
		}
		return list
	}
	hex := func(sum []byte) string { return fmt.Sprintf("%x", sum) }
	whole, first, second := sha256.Sum256(data), md5.Sum(data[:min(len(data), 256<<10)]), sha1.Sum(data[:min(len(data), 128<<10)])
	md5Sum, sha1Sum := md5.Sum(data), sha1.Sum(data)
	return []hashcache.Hash{
		{Type: "md5", Value: hex(md5Sum[:])},
		{Type: "sha1", Value: hex(sha1Sum[:])},
		{Type: "sha256", Value: hex(whole[:])},
		{Type: "gcid", Value: hex(gcid.Sum(nil))},
		{Type: "prefixMd5", Value: hex(first[:])},
		{Type: "prefixSha1", Value: hex(second[:])},
		{Type: "part4mMd5", Value: parts(4 << 20)},
		{Type: "part10mMd5", Value: parts(10 << 20)},
	}
}

func sampleBytes(size int) []byte {
	data := make([]byte, size)
	for i := range data {
		data[i] = byte(i>>13 ^ i*7)
	}
	return data
}

// [spec: downloads/hash-cache/reporting/hashed-while-read]
func TestHashSetMatchesEveryHashOfTheBytes(t *testing.T) {
	for _, size := range []int{1, 128 << 10, 128<<10 + 1, 256<<10 + 1, 4 << 20, 11<<20 + 3} {
		data := sampleBytes(size)
		set := NewHashSet(int64(size))
		if set.Hashes() != nil {
			t.Fatalf("%d: hashes given before the bytes were read", size)
		}
		for rest := data; len(rest) > 0; {
			n := min(len(rest), 100_003)
			_, _ = set.Write(rest[:n])
			rest = rest[n:]
		}
		want := fullHashes(data)
		if got := set.Hashes(); !reflect.DeepEqual(got, want) || !reflect.DeepEqual(set.Hashes(), want) {
			t.Fatalf("%d: got %+v, expected %+v", size, got, want)
		}
	}
	for _, size := range []int64{0, -1, 256<<30 + 1} {
		if NewHashSet(size) != nil {
			t.Fatalf("a set for %d bytes, which the cache does not take", size)
		}
	}
	if NewHashSet(256<<30) == nil {
		t.Fatal("no set for the largest file the cache takes")
	}
}

type countingFile struct {
	data []byte
	read atomic.Int64
}

func (f *countingFile) ReadAt(p []byte, offset int64) (int, error) {
	n, err := bytes.NewReader(f.data).ReadAt(p, offset)
	f.read.Add(int64(n))
	return n, err
}

type partStorage struct {
	refusals atomic.Int32
	puts     atomic.Int32
}

func (s *partStorage) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.puts.Add(1)
	if s.refusals.Add(-1) >= 0 {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf("%x", md5.Sum(body)))
}

func partSession(server *httptest.Server, total, partSize int64) *protocol.UploadSession {
	session := &protocol.UploadSession{ID: "up-1", TotalBytes: total, PartSizeBytes: partSize, PartCount: int((total + partSize - 1) / partSize)}
	for n := 1; n <= session.PartCount; n++ {
		session.Parts = append(session.Parts, protocol.UploadPartGrant{PartNumber: n, URL: server.URL + "/parts/" + strconv.Itoa(n)})
	}
	return session
}

// [spec: downloads/hash-cache/reporting/hashed-while-read]
func TestConcurrentPartsAreHashedInTheReadThatSendsThem(t *testing.T) {
	storage := &partStorage{}
	storage.refusals.Store(2)
	server := httptest.NewServer(storage)
	defer server.Close()
	data := sampleBytes(9<<20 + 77)
	file := &countingFile{data: data}
	set := NewHashSet(int64(len(data)))
	u := New(Config{HTTPClient: server.Client(), RetryBackoff: time.Millisecond})
	total := int64(len(data))
	session := partSession(server, total, 1<<20)

	parts, err := u.uploadMultipartConcurrent(t.Context(), UploadRequest{Hashes: set}, &orderedTap{from: file, set: set}, total, 1<<20, session.PartCount, session, newProgressTracker(total, time.Hour, time.Now, nil))
	if err != nil {
		t.Fatal(err)
	}
	if got := set.Hashes(); !reflect.DeepEqual(got, fullHashes(data)) {
		t.Fatalf("got %+v", got)
	}
	if file.read.Load() != total {
		t.Fatalf("read %d bytes of a %d byte file", file.read.Load(), total)
	}
	if storage.puts.Load() != 12 {
		t.Fatalf("%d puts", storage.puts.Load())
	}
	for _, part := range parts {
		start := int64(part.PartNumber-1) << 20
		if want := fmt.Sprintf("%x", md5.Sum(data[start:min(total, start+1<<20)])); part.ETag != want {
			t.Fatalf("part %d sent other bytes", part.PartNumber)
		}
	}
}

// [spec: downloads/hash-cache/reporting/hashed-while-read]
func TestAResentRangeIsHashedOnce(t *testing.T) {
	storage := &partStorage{}
	storage.refusals.Store(1)
	server := httptest.NewServer(storage)
	defer server.Close()
	data := sampleBytes(3<<20 + 5)
	total := int64(len(data))
	set := NewHashSet(total)
	u := New(Config{HTTPClient: server.Client(), RetryBackoff: time.Millisecond})
	session := partSession(server, total, 1<<20)
	session.UploadMode = protocol.UploadModeSequential
	if _, err := u.uploadMultipartConcurrent(t.Context(), UploadRequest{Hashes: set}, &orderedTap{from: bytes.NewReader(data), set: set}, total, 1<<20, session.PartCount, session, newProgressTracker(total, time.Hour, time.Now, nil)); err != nil {
		t.Fatal(err)
	}
	if got := set.Hashes(); !reflect.DeepEqual(got, fullHashes(data)) {
		t.Fatalf("got %+v", got)
	}
}

// [spec: downloads/hash-cache/reporting/hashed-while-read]
func TestAFileThatWasNotReadWholeHasNoHashes(t *testing.T) {
	server := httptest.NewServer(&partStorage{})
	defer server.Close()
	data := sampleBytes(4 << 20)
	total := int64(len(data))
	set := NewHashSet(total)
	u := New(Config{HTTPClient: server.Client()})
	session := partSession(server, total, 1<<20)
	session.UploadedParts = []protocol.CompletedPart{{PartNumber: 2, ETag: "held"}}
	if _, err := u.uploadMultipartConcurrent(t.Context(), UploadRequest{Hashes: set}, &orderedTap{from: bytes.NewReader(data), set: set}, total, 1<<20, session.PartCount, session, newProgressTracker(total, time.Hour, time.Now, nil)); err != nil {
		t.Fatal(err)
	}
	if set.Hashes() != nil {
		t.Fatal("hashes of a file whose second part was never read")
	}
}

func writeSample(t *testing.T, data []byte) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "film.mkv")
	if err := os.WriteFile(file, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return file
}

// [spec: downloads/hash-cache/reporting/hashed-while-read]
func TestDriveDigestsComeFromTheSamePass(t *testing.T) {
	data := sampleBytes(5<<20 + 9)
	want := fullHashes(data)
	file := writeSample(t, data)
	for _, partSize := range []int64{4 << 20, 10 << 20, 1 << 20} {
		challenge := protocol.UploadChallenge{Algorithms: []string{"md5", "sha1", "sha256", "gcid", "prefixMd5", "prefixSha1", "partMd5"}, PartSizeBytes: partSize}
		alone, err := DriveDigests(t.Context(), file, int64(len(data)), &challenge, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		set := NewHashSet(int64(len(data)))
		shared, err := DriveDigests(t.Context(), file, int64(len(data)), &challenge, set, nil)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(alone, shared) || !reflect.DeepEqual(set.Hashes(), want) {
			t.Fatalf("part size %d: got %+v and %+v", partSize, shared, set.Hashes())
		}
	}
	set := NewHashSet(int64(len(data)))
	proof, err := HashForChallenge(file, int64(len(data)), "11", set, nil)
	if err != nil || proof.SHA1 != strings.ToUpper(want[1].Value.(string)) || !reflect.DeepEqual(set.Hashes(), want) {
		t.Fatalf("got %+v, %v", proof, err)
	}
	if _, err := DriveDigests(t.Context(), file, int64(len(data)), &protocol.UploadChallenge{Algorithms: []string{"custom"}}, NewHashSet(int64(len(data))), nil); err == nil {
		t.Fatal("accepted an unknown digest")
	}
}

func TestASharedPassKeepsTheLimitOfPartHashes(t *testing.T) {
	const size = 50000*(4<<20) + 1
	challenge := protocol.UploadChallenge{Algorithms: []string{"partMd5"}, PartSizeBytes: 4 << 20}
	if _, err := DriveDigests(t.Context(), writeSample(t, sampleBytes(4)), size, &challenge, NewHashSet(size), nil); err == nil || !strings.Contains(err.Error(), "count") {
		t.Fatalf("got %v", err)
	}
}
