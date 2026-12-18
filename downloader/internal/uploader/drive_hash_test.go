package uploader

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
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
	for _, invalid := range []ProofRequest{{"../film.mkv", "k", 0, 1}, {"other", "k", 0, 1}, {"film.mkv", "", 0, 1}, {"film.mkv", "k", -1, 1}, {"film.mkv", "k", 4, 2}, {"film.mkv", "k", 0, 5}} {
		if err := invalid.Answer(files, local); err == nil {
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
