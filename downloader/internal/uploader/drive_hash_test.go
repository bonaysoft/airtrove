package uploader

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

// [spec: cloud-drives/digests]
func TestRequestedDriveDigests(t *testing.T) {
	data := bytes.Repeat([]byte("a123456789.b!"), 100000)
	for _, n := range []int{1, 60 << 10, 128 << 10, 256 << 10, 1 << 20, len(data)} {
		path := filepath.Join(t.TempDir(), "film.mkv")
		if err := os.WriteFile(path, data[:n], 0600); err != nil {
			t.Fatal(err)
		}
		hashes, err := DriveDigests(t.Context(), path, int64(n), &protocol.UploadChallenge{
			Algorithms: []string{"md5", "sha1", "sha256", "prefixMd5", "prefixSha1", "partMd5", "gcid", "cid"}, PartSizeBytes: 1 << 20,
		})
		if err != nil {
			t.Fatal(err)
		}
		h := sha1.New()
		for start := 0; start < n; start += 256 << 10 {
			sum := sha1.Sum(data[start:min(n, start+(256<<10))])
			h.Write(sum[:])
		}
		var parts []string
		for start := 0; start < n; start += 1 << 20 {
			parts = append(parts, fmt.Sprintf("%x", md5.Sum(data[start:min(n, start+(1<<20))])))
		}
		cid := data[:n]
		if n >= 60<<10 {
			cid = bytes.Join([][]byte{data[:20<<10], data[n/3 : n/3+(20<<10)], data[n-(20<<10) : n]}, nil)
		}
		want := protocol.DriveHashes{
			MD5: fmt.Sprintf("%x", md5.Sum(data[:n])), SHA1: fmt.Sprintf("%x", sha1.Sum(data[:n])), SHA256: fmt.Sprintf("%x", sha256.Sum256(data[:n])),
			PrefixMD5: fmt.Sprintf("%x", md5.Sum(data[:min(n, 256<<10)])), PrefixSHA1: fmt.Sprintf("%x", sha1.Sum(data[:min(n, 128<<10)])),
			PartMD5: parts, PartSizeBytes: 1 << 20, GCID: fmt.Sprintf("%x", h.Sum(nil)), CID: fmt.Sprintf("%x", sha1.Sum(cid)),
		}
		if !reflect.DeepEqual(*hashes, want) {
			t.Fatalf("%d: got %+v, expected %+v", n, hashes, want)
		}
		one, err := DriveDigests(t.Context(), path, int64(n), &protocol.UploadChallenge{Algorithms: []string{"sha256"}})
		if err != nil || !reflect.DeepEqual(*one, protocol.DriveHashes{SHA256: want.SHA256}) {
			t.Fatalf("reported extra digests: %+v %v", one, err)
		}
	}
	for size, want := range map[int64]int64{128 << 20: 256 << 10, 128<<20 + 1: 512 << 10, 256 << 20: 512 << 10, 256<<20 + 1: 1 << 20, 512 << 20: 1 << 20, 512<<20 + 1: 2 << 20, 1 << 40: 2 << 20} {
		if gcidBlockSize(size) != want {
			t.Fatalf("wrong GCID block size for %d", size)
		}
	}
}

func TestDriveDigestsRefuseInvalidChallengesAndIncompleteFiles(t *testing.T) {
	path := filepath.Join(t.TempDir(), "film.mkv")
	if err := os.WriteFile(path, []byte("movie"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []protocol.UploadChallenge{{}, {Algorithms: []string{"md5", "md5"}}, {Algorithms: []string{"custom"}}, {Algorithms: []string{"prefixMd5"}}, {Algorithms: []string{"partMd5"}, PartSizeBytes: 1<<20 - 1}, {Algorithms: []string{"partMd5"}, PartSizeBytes: 100<<20 + 1}} {
		if _, err := DriveDigests(t.Context(), path, 5, &invalid); err == nil {
			t.Errorf("accepted %+v", invalid)
		}
	}
	valid := protocol.UploadChallenge{Algorithms: []string{"md5", "partMd5"}, PartSizeBytes: 100 << 20}
	for _, size := range []int64{0, 4, 6, 50000*(100<<20) + 1} {
		if _, err := DriveDigests(t.Context(), path, size, &valid); err == nil {
			t.Errorf("accepted size %d", size)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := DriveDigests(ctx, path, 5, &valid); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if hashes, err := DriveDigests(t.Context(), path, 5, &valid); err != nil || hashes.PartSizeBytes != 100<<20 {
		t.Fatal(hashes, err)
	}
}

// [spec: cloud-drives/digests]
func TestRangeProofUsesOnlyTheChallengedFileOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "film.mkv")
	if err := os.WriteFile(path, []byte("movie"), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		fmt.Fprintf(w, `{"type":"https://host/problems/%s","proof":{"path":"film.mkv","key":"key1","start":1,"end":4}}`, r.URL.Path[1:])
	}))
	defer server.Close()
	hashes, err := DriveDigests(t.Context(), path, 5, &protocol.UploadChallenge{Algorithms: []string{"prefixSha1", "sha1"}})
	if err != nil {
		t.Fatal(err)
	}
	files := []protocol.ManifestFile{{Path: "other"}, {Path: "film.mkv", SizeBytes: 5, Digests: hashes}}
	local := map[string]string{"film.mkv": path}
	up := New(Config{})
	var proof *ProofRequest
	if _, err = up.SubmitManifest(t.Context(), server.URL+"/conflict", "token", "", files); err == nil || errors.As(err, &proof) {
		t.Fatalf("bad conflict: %v", err)
	}
	if _, err = up.SubmitManifest(t.Context(), server.URL+"/upload-proof-required", "token", "", files); !errors.As(err, &proof) {
		t.Fatalf("bad proof: %v", err)
	}
	for _, invalid := range []ProofRequest{{"../film.mkv", "k", 0, 1, nil}, {"other", "k", 0, 1, nil}, {"film.mkv", "", 0, 1, nil}, {"film.mkv", "k", -1, 1, nil}, {"film.mkv", "k", 4, 2, nil}, {"film.mkv", "k", 0, 5, nil}} {
		if err := invalid.Answer(files, local); err == nil || errors.Is(err, io.EOF) {
			t.Errorf("accepted invalid challenge %+v", invalid)
		}
	}
	if err := proof.Answer(files, local); err != nil || hashes.Proof.Key != "key1" || hashes.Proof.SHA1 != fmt.Sprintf("%x", sha1.Sum([]byte("ovie"))) {
		t.Fatalf("range: %+v %v", hashes, err)
	}
	if err := proof.Answer(files, local); err == nil {
		t.Fatal("answered twice")
	}
	hashes.Proof = nil
	proof.Start, proof.End = 0, 0
	if err := proof.Answer(files, local); err != nil || hashes.Proof.SHA1 != fmt.Sprintf("%x", sha1.Sum([]byte("m"))) {
		t.Fatalf("one byte: %+v %v", hashes, err)
	}
	hashes.Proof = nil
	if err := os.Truncate(path, 4); err != nil {
		t.Fatal(err)
	}
	if err := proof.Answer(files, local); err == nil {
		t.Fatal("proved a truncated file")
	}
}

// [spec: cloud-drives/digests]
func TestDriveDigestBoundaries(t *testing.T) {
	path := filepath.Join(t.TempDir(), "video")
	empty := protocol.UploadChallenge{Algorithms: []string{"md5"}}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := DriveDigests(t.Context(), path, 0, &empty); err == nil {
		t.Fatal("empty file proved")
	}
	if _, err := DriveDigests(t.Context(), path, 1, nil); err == nil {
		t.Fatal("missing challenge accepted")
	}
	const block = (1 << 20) + 3
	data := bytes.Repeat([]byte("abcdef"), 400000)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	challenge := protocol.UploadChallenge{Algorithms: []string{"partMd5"}, PartSizeBytes: block}
	hashes, err := DriveDigests(t.Context(), path, int64(len(data)), &challenge)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{fmt.Sprintf("%x", md5.Sum(data[:block])), fmt.Sprintf("%x", md5.Sum(data[block:2*block])), fmt.Sprintf("%x", md5.Sum(data[2*block:]))}
	if !reflect.DeepEqual(hashes.PartMD5, want) {
		t.Fatalf("wrong digest across buffers: %v", hashes.PartMD5)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := DriveDigests(ctx, path, 50000*block, &challenge); !errors.Is(err, context.Canceled) {
		t.Fatalf("rejected a legitimate part count: %v", err)
	}
	if _, err := DriveDigests(ctx, path, 50000*block+1, &challenge); err == nil || !strings.Contains(err.Error(), "part size or count") {
		t.Fatalf("unexpected error for too many pieces: %v", err)
	}
}

// [spec: cloud-drives/digests]
func TestProofIncludesLastByteAndRejectsOversizeRanges(t *testing.T) {
	path := filepath.Join(t.TempDir(), "film")
	const limit = 16 << 20
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("xy"), limit+3); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	digest := &protocol.DriveHashes{SHA1: "sha1", PrefixSHA1: "prefix"}
	files := []protocol.ManifestFile{{Path: "film", SizeBytes: limit + 5, Digests: digest}}
	local := map[string]string{"film": path}
	key := strings.Repeat("k", 256)
	for _, invalid := range []ProofRequest{{"film", key + "x", 4, 4, nil}, {"film", key, 4, limit + 4, nil}} {
		if err := invalid.Answer(files, local); err == nil || digest.Proof != nil {
			t.Fatalf("accepted challenge %+v", invalid)
		}
	}
	proof := ProofRequest{"film", key, 4, limit + 3, nil}
	if err := proof.Answer(files, local); err != nil {
		t.Fatal(err)
	}
	want := make([]byte, limit)
	want[limit-1] = 'x'
	if digest.Proof.SHA1 != fmt.Sprintf("%x", sha1.Sum(want)) {
		t.Fatal("wrong range hash")
	}
}

// [spec: cloud-drives/uploads]
func TestPartRedirectsDoNotForwardGrantsOrFileBytes(t *testing.T) {
	f, err := os.CreateTemp(t.TempDir(), "part")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString("film"); err != nil {
		t.Fatal(err)
	}
	sink := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("followed a redirect with a scoped upload") }))
	defer sink.Close()
	for _, status := range []int{300, 302, 307, 308, 399, 400} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Upload") != "scoped" {
					t.Error("missing grant")
				}
				w.Header().Set("Location", sink.URL)
				w.WriteHeader(status)
			}))
			defer server.Close()
			up := New(Config{})
			grant := protocol.UploadPartGrant{PartNumber: 1, URL: server.URL + "?token=private", Headers: map[string]string{"X-Upload": "scoped"}, Mode: protocol.UploadModeContentRange}
			var sent int64
			_, err := up.putPartAttempts(t.Context(), 0, f, 0, 4, 4, grant, nil, func(n int64) { sent += n })
			reason := "redirected"
			if status == 400 {
				reason = "rejected"
			}
			if err == nil || !strings.Contains(err.Error(), reason) || strings.Contains(err.Error(), "private") || sent != 0 {
				t.Fatalf("unexpected response %v, %d bytes counted", err, sent)
			}
		})
	}
	for _, url := range []string{"bad%?token=private", "unsupported://test/?token=private"} {
		_, err := New(Config{}).putPartAttempts(t.Context(), 0, f, 0, 4, 4, protocol.UploadPartGrant{URL: url}, nil, nil)
		if err == nil || strings.Contains(err.Error(), "private") {
			t.Fatalf("unexpected URL error: %v", err)
		}
	}
}

func TestTwoUploadSamples(t *testing.T) {
	path := t.TempDir() + "/film"
	if err := os.WriteFile(path, []byte("abcdefghi"), 0600); err != nil {
		t.Fatal(err)
	}
	hashes := &protocol.DriveHashes{MD5: "md5", SHA1: "sha1"}
	files := []protocol.ManifestFile{{Path: "film", SizeBytes: 9, Digests: hashes}}
	local := map[string]string{"film": path}
	second := int64(9)
	r := ProofRequest{Path: "film", Key: "bound", Start: 0, End: 7, SecondStart: &second}
	if r.Answer(files, local) == nil {
		t.Fatal("accepted out of bounds sample")
	}
	second = 8
	if err := r.Answer(files, local); err != nil {
		t.Fatal(err)
	}
	if got := hashes.Proof; got.Key != "bound" || len(got.Codes) != 2 || got.Codes[0] != "YWJjZGVmZ2g=" || got.Codes[1] != "aQ==" || got.SHA1 != "" {
		t.Fatalf("incorrect proof: %+v", got)
	}
	if r.Answer(files, local) == nil {
		t.Fatal("accepted repeated challenge")
	}
}
