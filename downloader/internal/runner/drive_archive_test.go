package runner

import (
	"context"
	"crypto/md5"
	"crypto/sha1"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

// [spec: cloud-drives/digests, cloud-drives/instant]
func TestNodeAnswersAFileRangeAndSkipsInstantBytes(t *testing.T) {
	const content = "a-film-file"
	var manifests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer upload" {
			t.Error("missing node authorization")
		}
		switch r.URL.Path {
		case "/challenge":
			if r.Header.Get("X-Airtrove-Upload-Digests") != "1" {
				t.Error("no digest support")
			}
			w.WriteHeader(201)
			fmt.Fprint(w, `{"challenge":{"algorithms":["sha1","prefixSha1"]}}`)
		case "/manifest":
			var req protocol.ManifestRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Files) != 1 {
				t.Errorf("bad manifest %v %v", req, err)
				w.WriteHeader(400)
				return
			}
			hashes := req.Files[0].Digests
			if hashes == nil || hashes.SHA1 != fmt.Sprintf("%x", sha1.Sum([]byte(content))) || hashes.SHA1 != hashes.PrefixSHA1 || req.UploadTicket != "" {
				t.Errorf("unexpected evidence %+v", hashes)
				w.WriteHeader(400)
				return
			}
			if manifests.Add(1) == 1 {
				if hashes.Proof != nil {
					t.Error("premature proof")
				}
				w.WriteHeader(409)
				fmt.Fprint(w, `{"type":"https://app.test/problems/upload-proof-required","proof":{"path":"film.mkv","key":"key","start":2,"end":5}}`)
				return
			}
			if hashes.Proof == nil || hashes.Proof.Key != "key" || hashes.Proof.SHA1 != fmt.Sprintf("%x", sha1.Sum([]byte("film"))) {
				t.Errorf("incorrect proof %+v", hashes.Proof)
			}
			fmt.Fprintf(w, `{"files":[{"sourcePath":"film.mkv","upload":{"id":"a","status":"completed","totalBytes":%d,"parts":[]}}]}`, len(content))
		default:
			t.Errorf("unexpected upload %s", r.URL.Path)
			w.WriteHeader(400)
		}
	}))
	defer server.Close()
	if got := archiveFile(t, server, content); got != 0 || manifests.Load() != 2 {
		t.Fatalf("sent %d bytes after %d manifests", got, manifests.Load())
	}
}

// [spec: cloud-drives/uploads]
func TestNodeSendsOnlyMissingBlocksWithThePartGrant(t *testing.T) {
	const block = 1 << 20
	content := strings.Repeat("a", block) + "suffix"
	first := fmt.Sprintf("%x", md5.Sum([]byte(content[:block])))
	second := fmt.Sprintf("%x", md5.Sum([]byte("suffix")))
	var puts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/challenge":
			w.WriteHeader(201)
			fmt.Fprintf(w, `{"challenge":{"algorithms":["md5","prefixMd5","partMd5"],"partSizeBytes":%d}}`, block)
		case "/manifest":
			var req protocol.ManifestRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Files) != 1 {
				t.Errorf("bad manifest %v %v", req, err)
				w.WriteHeader(400)
				return
			}
			if !slices.Contains(req.UploadModes, "resume_parts") || !slices.Equal(req.Files[0].Digests.PartMD5, []string{first, second}) {
				t.Errorf("bad manifest %+v", req)
			}
			fmt.Fprintf(w, `{"files":[{"sourcePath":"film.mkv","upload":{"id":"a","status":"open","totalBytes":%d,"partSizeBytes":%d,"partCount":2,"uploadMode":"sequential","uploadedParts":[{"partNumber":1,"etag":"\"%s\""}],"parts":[{"partNumber":2,"url":"http://%s/uploads/a/parts/2","headers":{"Authorization":"Bearer part_sealed"},"expiresAt":%d}]}}]}`, len(content), block, first, r.Host, time.Now().Add(time.Hour).UnixMilli())
		case "/uploads/a/parts/2":
			puts.Add(1)
			data, _ := io.ReadAll(r.Body)
			if r.Method != "PUT" || string(data) != "suffix" || r.ContentLength != 6 || r.Header.Get("Authorization") != "Bearer part_sealed" {
				t.Errorf("bad PUT length=%d data=%q", r.ContentLength, data)
			}
			w.Header().Set("ETag", fmt.Sprintf("%q", second))
			w.WriteHeader(204)
		case "/uploads/a/completion":
			var body protocol.CompletionRequest
			expected := []protocol.CompletedPart{{PartNumber: 1, ETag: fmt.Sprintf("%q", first)}, {PartNumber: 2, ETag: fmt.Sprintf("%q", second)}}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !slices.Equal(body.Parts, expected) || r.Header.Get("Authorization") != "Bearer upload" {
				t.Errorf("bad completion %+v, %v", body, err)
			}
			fmt.Fprint(w, `{"id":"a","status":"completed"}`)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
			w.WriteHeader(400)
		}
	}))
	defer server.Close()
	if got := archiveFile(t, server, content); got != 6 || puts.Load() != 1 {
		t.Fatalf("sent %d bytes in %d requests", got, puts.Load())
	}
}

func archiveFile(t *testing.T, server *httptest.Server, content string) int64 {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "film.mkv")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	length := int64(len(content))
	result := &engine.DownloadResult{TotalBytes: length, Files: []engine.DownloadedFile{{Path: path, SizeBytes: length}}}
	runner := New(Config{DownloadDir: dir}, nil, uploader.New(uploader.Config{HTTPClient: server.Client()}))
	runner.SetSender(&recordingSender{})
	assignment := protocol.TaskAssign{DownloadID: "task", UploadChallengeURL: server.URL + "/challenge", ManifestURL: server.URL + "/manifest", UploadToken: "upload"}
	usage := &meter{}
	if err := runner.archive(context.Background(), assignment, server.URL+"/uploads", dir, result, usage); err != nil {
		t.Fatal(err)
	}
	return usage.snapshot().UploadedBytes
}
