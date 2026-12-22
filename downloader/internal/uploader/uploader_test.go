package uploader

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

func TestUploaderConcurrentMultipartWithRenewalAndRetry(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mkv")
	payload := bytes.Repeat([]byte("0123456789abcdef"), 4)
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	var (
		mu              sync.Mutex
		uploadedParts   = make(map[int][]byte)
		part2Attempts   atomic.Int32
		part3ExpiredHit atomic.Bool
		grantRenewCalls atomic.Int32
		completedBody   protocol.CompletionRequest
	)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-1/manifest":
			if r.Header.Get("Authorization") != "Bearer tok-1" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			var req protocol.ManifestRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-1",
				DownloadID:    "dl-1",
				StorageID:     "st-1",
				ObjectKey:     "downloads/dl-1/movie.mkv",
				FileName:      req.Files[0].Path,
				TotalBytes:    req.Files[0].SizeBytes,
				PartSizeBytes: 16,
				PartCount:     4,
				Status:        protocol.UploadStatusOpen,
				Parts: []protocol.UploadPartGrant{
					{PartNumber: 1, URL: srv.URL + "/s3/part/1?v=1", Method: http.MethodPut, ExpiresAt: time.Now().Add(time.Hour).UnixMilli()},
					{PartNumber: 2, URL: srv.URL + "/s3/part/2?v=1", Method: http.MethodPut, ExpiresAt: time.Now().Add(time.Hour).UnixMilli()},
					{PartNumber: 3, URL: srv.URL + "/s3/part/3?v=expired", Method: http.MethodPut, ExpiresAt: time.Now().Add(time.Hour).UnixMilli()},
				},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/api/downloads/dl-1/uploads/up-1/part-grants":
			grantRenewCalls.Add(1)
			var partNumbers []int
			for _, value := range strings.Split(r.URL.Query().Get("partNumbers"), ",") {
				pn, err := strconv.Atoi(value)
				if err != nil || pn < 1 || pn > 4 {
					t.Errorf("multipart requested invalid part number %q", value)
					w.WriteHeader(http.StatusUnprocessableEntity)
					return
				}
				partNumbers = append(partNumbers, pn)
			}
			grants := make([]protocol.UploadPartGrant, 0, len(partNumbers))
			for _, pn := range partNumbers {
				grants = append(grants, protocol.UploadPartGrant{
					PartNumber: pn,
					URL:        fmt.Sprintf("%s/s3/part/%d?v=fresh", srv.URL, pn),
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				})
			}
			_ = json.NewEncoder(w).Encode(protocol.PartGrantsResponse{UploadID: "up-1", Grants: grants})

		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3/part/"):
			partNum, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/s3/part/"))
			body, _ := io.ReadAll(r.Body)

			if partNum == 2 && part2Attempts.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			if partNum == 3 && r.URL.Query().Get("v") == "expired" {
				part3ExpiredHit.Store(true)
				w.WriteHeader(http.StatusForbidden)
				return
			}

			mu.Lock()
			uploadedParts[partNum] = body
			mu.Unlock()
			w.Header().Set("ETag", fmt.Sprintf(`"etag-%d"`, partNum))
			w.WriteHeader(http.StatusOK)

		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-1/uploads/up-1/completion":
			_ = json.NewDecoder(r.Body).Decode(&completedBody)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{
				ID:         "up-1",
				ObjectKey:  "downloads/dl-1/movie.mkv",
				Status:     protocol.UploadStatusCompleted,
				ResultETag: `"complete-64"`,
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u := New(Config{
		Concurrency:   3,
		PartSizeBytes: 16,
		MaxRetries:    3,
		RetryBackoff:  time.Millisecond,
		SleepFn:       func(context.Context, time.Duration) error { return nil },
	})

	type outcome struct {
		res *UploadResult
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		res, err := upload(u, UploadRequest{
			UploadBaseURL: srv.URL + "/api/downloads/dl-1/uploads",
			UploadToken:   "tok-1",
			FilePath:      filePath,
		})
		done <- outcome{res, err}
	}()
	var result outcome
	select {
	case result = <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("multipart transfer did not finish scheduling and uploading its four parts")
	}
	res, err := result.res, result.err
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if res.Skipped || res.ResultETag != `"complete-64"` {
		t.Fatalf("unexpected result: %+v", res)
	}
	if !part3ExpiredHit.Load() {
		t.Fatal("expected part 3 expired grant path to be exercised")
	}
	if grantRenewCalls.Load() < 2 {
		t.Fatalf("expected part-grants renewal for missing part 4 and expired part 3, got %d calls", grantRenewCalls.Load())
	}
	if len(completedBody.Parts) != 4 {
		t.Fatalf("expected 4 completed parts, got %+v", completedBody.Parts)
	}

	var reassembled []byte
	for i := 1; i <= 4; i++ {
		if completedBody.Parts[i-1].PartNumber != i {
			t.Fatalf("parts not sorted: %+v", completedBody.Parts)
		}
		reassembled = append(reassembled, uploadedParts[i]...)
	}
	if !bytes.Equal(reassembled, payload) {
		t.Fatalf("reassembled payload mismatch")
	}
}

func TestUploaderSingleURLContentRangeMode(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "episode.mp4")
	payload := []byte("0123456789abcdefghij")
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	var receivedRanges []string
	var assembled []byte
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-cr/manifest":
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-cr",
				DownloadID:    "dl-cr",
				ObjectKey:     "gdrive/episode.mp4",
				TotalBytes:    int64(len(payload)),
				PartSizeBytes: 8,
				PartCount:     3,
				Status:        protocol.UploadStatusOpen,
				UploadMode:    protocol.UploadModeContentRange,
				UploadURL:     srv.URL + "/gdrive/resumable/session-1",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/gdrive/resumable/session-1":
			contentRange := r.Header.Get("Content-Range")
			chunk, _ := io.ReadAll(r.Body)
			if len(chunk) == 0 || len(assembled)+len(chunk) > len(payload) {
				t.Errorf("unexpected content range %q with %d bytes", contentRange, len(chunk))
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			receivedRanges = append(receivedRanges, contentRange)
			assembled = append(assembled, chunk...)
			if len(assembled) < len(payload) {
				w.WriteHeader(http.StatusPermanentRedirect)
				return
			}
			w.Header().Set("ETag", `"gdrive-final"`)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-cr/uploads/up-cr/completion":
			var completion protocol.CompletionRequest
			if err := json.NewDecoder(r.Body).Decode(&completion); err != nil {
				t.Errorf("decode completion request: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			wantParts := []protocol.CompletedPart{
				{PartNumber: 1, ETag: `"part-1"`},
				{PartNumber: 2, ETag: `"part-2"`},
				{PartNumber: 3, ETag: `"gdrive-final"`},
			}
			if !slices.Equal(completion.Parts, wantParts) {
				t.Errorf("completed parts = %+v, want %+v", completion.Parts, wantParts)
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{
				ID:         "up-cr",
				ObjectKey:  "gdrive/episode.mp4",
				Status:     protocol.UploadStatusCompleted,
				ResultETag: `"gdrive-final"`,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u := New(Config{
		PartSizeBytes: 8,
		SleepFn:       func(context.Context, time.Duration) error { return nil },
	})
	res, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-cr/uploads",
		UploadToken:   "tok-cr",
		FilePath:      filePath,
	})
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if res.ResultETag != `"gdrive-final"` {
		t.Fatalf("unexpected result: %+v", res)
	}
	wantRanges := []string{"bytes 0-7/20", "bytes 8-15/20", "bytes 16-19/20"}
	if strings.Join(receivedRanges, ",") != strings.Join(wantRanges, ",") {
		t.Fatalf("Content-Range headers = %v, want %v", receivedRanges, wantRanges)
	}
	if !bytes.Equal(assembled, payload) {
		t.Fatalf("assembled bytes mismatch: got %q", assembled)
	}
}

func TestUploaderSkipsOnInstantUploadHit(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "instant.mkv")
	if err := os.WriteFile(filePath, []byte("instant content"), 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	var putOrCompleteCalled atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-instant/manifest" {
			w.WriteHeader(http.StatusOK)
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-instant",
				ObjectKey:     "zpan/instant.mkv",
				TotalBytes:    15,
				Status:        protocol.UploadStatusCompleted,
				InstantUpload: true,
				ResultETag:    `"instant-etag"`,
			})
			return
		}
		putOrCompleteCalled.Store(true)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	u := New(Config{})
	res, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-instant/uploads",
		UploadToken:   "tok-instant",
		FilePath:      filePath,
	})
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if !res.Skipped || res.ResultETag != `"instant-etag"` {
		t.Fatalf("expected skipped instant upload result, got %+v", res)
	}
	if putOrCompleteCalled.Load() {
		t.Fatal("expected no part PUT or completion calls on instant upload hit")
	}
}

func TestUploaderContentRangeResumesFromCommittedOffsetAfterServerError(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mp4")
	payload := []byte("0123456789abcdefghij")
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	var receivedRanges []string
	var committed []byte
	failedOnce := false
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-r/manifest":
			_ = writeManifest(w, protocol.UploadSession{
				ID: "up-r", DownloadID: "dl-r", ObjectKey: "dl-r/movie.mp4", TotalBytes: int64(len(payload)),
				PartSizeBytes: 8, PartCount: 3, Status: protocol.UploadStatusOpen,
				UploadMode: protocol.UploadModeContentRange, UploadURL: srv.URL + "/resumable",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/resumable":
			contentRange := r.Header.Get("Content-Range")
			receivedRanges = append(receivedRanges, contentRange)
			if strings.HasPrefix(contentRange, "bytes */") {
				w.Header().Set("Range", fmt.Sprintf("bytes=0-%d", len(committed)-1))
				w.WriteHeader(http.StatusPermanentRedirect)
				return
			}
			chunk, _ := io.ReadAll(r.Body)
			if contentRange == "bytes 8-15/20" && !failedOnce {
				failedOnce = true
				committed = append(committed, chunk[:4]...)
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			committed = append(committed, chunk...)
			if len(committed) < len(payload) {
				w.WriteHeader(http.StatusPermanentRedirect)
				return
			}
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-r/uploads/up-r/completion":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: "up-r", ObjectKey: "dl-r/movie.mp4", Status: protocol.UploadStatusCompleted})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u := New(Config{PartSizeBytes: 8, SleepFn: func(context.Context, time.Duration) error { return nil }})
	if _, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-r/uploads",
		UploadToken:   "tok",
		FilePath:      filePath,
	}); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	want := []string{"bytes 0-7/20", "bytes 8-15/20", "bytes */20", "bytes 12-19/20"}
	if strings.Join(receivedRanges, ",") != strings.Join(want, ",") {
		t.Fatalf("Content-Range headers = %v, want %v", receivedRanges, want)
	}
	if !bytes.Equal(committed, payload) {
		t.Fatalf("committed bytes = %q, want %q", committed, payload)
	}
}

func TestUploaderContentRangeResumesFromOneDriveExpectedRanges(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mp4")
	payload := []byte("0123456789abcdefghij")
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	var requests []string
	var committed []byte
	failedOnce := false
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-o/manifest":
			_ = writeManifest(w, protocol.UploadSession{
				ID: "up-o", DownloadID: "dl-o", ObjectKey: "dl-o/movie.mp4", TotalBytes: int64(len(payload)),
				PartSizeBytes: 8, PartCount: 3, Status: protocol.UploadStatusOpen,
				UploadMode: protocol.UploadModeContentRange, UploadURL: srv.URL + "/session",
			})
		case r.URL.Path == "/session" && r.Method == http.MethodGet:
			requests = append(requests, "GET")
			_ = json.NewEncoder(w).Encode(map[string]any{"nextExpectedRanges": []string{fmt.Sprintf("%d-", len(committed))}})
		case r.URL.Path == "/session" && r.Method == http.MethodPut:
			contentRange := r.Header.Get("Content-Range")
			requests = append(requests, contentRange)
			if strings.HasPrefix(contentRange, "bytes */") {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			chunk, _ := io.ReadAll(r.Body)
			if contentRange == "bytes 8-15/20" && !failedOnce {
				failedOnce = true
				committed = append(committed, chunk[:4]...)
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			committed = append(committed, chunk...)
			if len(committed) < len(payload) {
				w.WriteHeader(http.StatusAccepted)
				return
			}
			w.WriteHeader(http.StatusCreated)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-o/uploads/up-o/completion":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: "up-o", ObjectKey: "dl-o/movie.mp4", Status: protocol.UploadStatusCompleted})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u := New(Config{PartSizeBytes: 8, SleepFn: func(context.Context, time.Duration) error { return nil }})
	if _, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-o/uploads",
		UploadToken:   "tok",
		FilePath:      filePath,
	}); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	want := []string{"bytes 0-7/20", "bytes 8-15/20", "bytes */20", "GET", "bytes 12-19/20"}
	if strings.Join(requests, ",") != strings.Join(want, ",") {
		t.Fatalf("requests = %v, want %v", requests, want)
	}
	if !bytes.Equal(committed, payload) {
		t.Fatalf("committed bytes = %q, want %q", committed, payload)
	}
}

func upload(u *Uploader, req UploadRequest) (*UploadResult, error) {
	info, err := os.Stat(req.FilePath)
	if err != nil {
		return nil, err
	}
	manifestURL := strings.TrimSuffix(req.UploadBaseURL, "/uploads") + "/manifest"
	entries, err := u.SubmitManifest(context.Background(), manifestURL, req.UploadToken, "", []protocol.ManifestFile{
		{Path: filepath.Base(req.FilePath), SizeBytes: info.Size()},
	})
	if err != nil {
		return nil, err
	}
	return u.Transfer(context.Background(), req, &entries[0].Upload)
}

func writeManifest(w http.ResponseWriter, session protocol.UploadSession) error {
	return json.NewEncoder(w).Encode(protocol.ManifestResponse{
		Files: []protocol.ManifestEntry{{SourcePath: session.FileName, Upload: session}},
	})
}

// [spec: downloads/tasks/progress/quiet-progress]
func TestUploaderReportsProgressEveryTenSecondsByDefault(t *testing.T) {
	if got := New(Config{}).cfg.ProgressInterval; got != 10*time.Second {
		t.Fatalf("default upload progress interval = %s, want 10s", got)
	}
}

// [spec: storages/parts-in-order]
// [spec: storages/parts-in-order-node-outdated]
func TestUploaderSequentialModeSendsOnePartAtATimeInOrder(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mkv")
	payload := bytes.Repeat([]byte("0123456789abcdef"), 5)
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	var (
		mu       sync.Mutex
		order    []int
		inFlight atomic.Int32
		overlap  atomic.Bool
		received []byte
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-seq/manifest":
			var body protocol.ManifestRequest
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !slices.Contains(body.UploadModes, protocol.UploadModeSequential) {
				http.Error(w, "node does not declare sequential uploads", http.StatusConflict)
				return
			}
			parts := make([]protocol.UploadPartGrant, 0, 5)
			for pn := 1; pn <= 5; pn++ {
				parts = append(parts, protocol.UploadPartGrant{
					PartNumber: pn,
					URL:        fmt.Sprintf("%s/drive/part/%d", srv.URL, pn),
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				})
			}
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-seq",
				ObjectKey:     "Airtrove/movie.mkv",
				TotalBytes:    int64(len(payload)),
				PartSizeBytes: 16,
				PartCount:     5,
				Status:        protocol.UploadStatusOpen,
				UploadMode:    protocol.UploadModeSequential,
				Parts:         parts,
			})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/drive/part/"):
			if inFlight.Add(1) > 1 {
				overlap.Store(true)
			}
			defer inFlight.Add(-1)
			partNum, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/drive/part/"))
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			if len(order) != partNum-1 {
				mu.Unlock()
				w.WriteHeader(http.StatusConflict)
				return
			}
			order = append(order, partNum)
			received = append(received, body...)
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-seq/uploads/up-seq/completion":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: "up-seq", ObjectKey: "Airtrove/movie.mkv", Status: protocol.UploadStatusCompleted})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u := New(Config{Concurrency: 4, PartSizeBytes: 16, MaxRetries: 0})
	if _, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-seq/uploads",
		UploadToken:   "tok-seq",
		FilePath:      filePath,
	}); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if overlap.Load() {
		t.Fatal("expected one part in flight at a time")
	}
	if !slices.Equal(order, []int{1, 2, 3, 4, 5}) {
		t.Fatalf("expected parts in order, got %v", order)
	}
	if !bytes.Equal(received, payload) {
		t.Fatal("reassembled payload mismatch")
	}
}

// [spec: storages/parts-in-order-resumed]
func TestUploaderSendsOnlyThePartsTheStorageDoesNotHold(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mkv")
	payload := bytes.Repeat([]byte("0123456789abcdef"), 5)
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	var (
		mu        sync.Mutex
		sent      []int
		completed protocol.CompletionRequest
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-res/manifest":
			var body protocol.ManifestRequest
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !slices.Contains(body.UploadModes, protocol.UploadModeResumeParts) {
				http.Error(w, "node does not declare resumed parts", http.StatusConflict)
				return
			}
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-res",
				ObjectKey:     "Airtrove/movie.mkv",
				TotalBytes:    int64(len(payload)),
				PartSizeBytes: 16,
				PartCount:     5,
				Status:        protocol.UploadStatusOpen,
				UploadMode:    protocol.UploadModeSequential,
				UploadedParts: []protocol.CompletedPart{{PartNumber: 1, ETag: `"e1"`}, {PartNumber: 2, ETag: `"e2"`}},
				Parts: []protocol.UploadPartGrant{{
					PartNumber: 3,
					URL:        srv.URL + "/drive/part/3",
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				}},
			})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/part-grants"):
			var grants []protocol.UploadPartGrant
			for _, number := range strings.Split(r.URL.Query().Get("partNumbers"), ",") {
				pn, _ := strconv.Atoi(number)
				grants = append(grants, protocol.UploadPartGrant{
					PartNumber: pn,
					URL:        fmt.Sprintf("%s/drive/part/%d", srv.URL, pn),
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				})
			}
			_ = json.NewEncoder(w).Encode(protocol.PartGrantsResponse{UploadID: "up-res", Grants: grants})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/drive/part/"):
			partNum, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/drive/part/"))
			mu.Lock()
			sent = append(sent, partNum)
			mu.Unlock()
			w.Header().Set("ETag", fmt.Sprintf(`"e%d"`, partNum))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-res/uploads/up-res/completion":
			_ = json.NewDecoder(r.Body).Decode(&completed)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: "up-res", ObjectKey: "Airtrove/movie.mkv", Status: protocol.UploadStatusCompleted})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var lastUploaded int64
	u := New(Config{Concurrency: 4, PartSizeBytes: 16, MaxRetries: 0})
	if _, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-res/uploads",
		UploadToken:   "tok-res",
		FilePath:      filePath,
		OnProgress:    func(uploaded, _, _ int64) { lastUploaded = uploaded },
	}); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if !slices.Equal(sent, []int{3, 4, 5}) {
		t.Fatalf("expected only parts 3..5 sent, got %v", sent)
	}
	numbers := make([]int, 0, len(completed.Parts))
	for _, part := range completed.Parts {
		numbers = append(numbers, part.PartNumber)
	}
	if !slices.Equal(numbers, []int{1, 2, 3, 4, 5}) || completed.Parts[0].ETag != `"e1"` {
		t.Fatalf("expected completion to list every part, got %+v", completed.Parts)
	}
	if lastUploaded != int64(len(payload)) {
		t.Fatalf("expected progress to count held parts, got %d", lastUploaded)
	}
}

// [spec: downloads/tasks/progress/upload-within-part]
func TestUploaderReportsTheBytesOfAPartAsTheyAreSent(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mkv")
	payload := bytes.Repeat([]byte("0123456789abcdef"), 8192)
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	total := int64(len(payload))

	var puts atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-p/manifest":
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-p",
				ObjectKey:     "Airtrove/movie.mkv",
				TotalBytes:    total,
				PartSizeBytes: total,
				PartCount:     1,
				Status:        protocol.UploadStatusOpen,
				UploadMode:    protocol.UploadModeSequential,
				Parts: []protocol.UploadPartGrant{{
					PartNumber: 1,
					URL:        srv.URL + "/drive/part/1",
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				}},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/drive/part/1":
			_, _ = io.Copy(io.Discard, r.Body)
			if puts.Add(1) == 1 {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-p/uploads/up-p/completion":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: "up-p", ObjectKey: "Airtrove/movie.mkv", Status: protocol.UploadStatusCompleted})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var (
		mu       sync.Mutex
		reported []int64
	)
	u := New(Config{
		PartSizeBytes:    total,
		MaxRetries:       1,
		ProgressInterval: time.Nanosecond,
		SleepFn:          func(context.Context, time.Duration) error { return nil },
	})
	if _, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-p/uploads",
		UploadToken:   "tok-p",
		FilePath:      filePath,
		OnProgress: func(uploaded, _, bps int64) {
			mu.Lock()
			defer mu.Unlock()
			reported = append(reported, uploaded)
			if bps < 0 {
				t.Errorf("negative upload rate %d", bps)
			}
		},
	}); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	within := slices.ContainsFunc(reported, func(v int64) bool { return v > 0 && v < total })
	if !within {
		t.Fatalf("expected progress within the part, got %v", reported)
	}
	if slices.Max(reported) > total || reported[len(reported)-1] != total {
		t.Fatalf("expected a resent part to be counted once, ending at %d, got %v", total, reported)
	}
}

// [spec: cloud-drives/uploads]
func TestMobilePartResult(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "source")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err = file.WriteString("source"); err != nil {
		t.Fatal(err)
	}
	for _, reply := range []string{"<result><resultCode>0</resultCode></result>", "<result><resultCode>9111</resultCode></result>", "<result/>", "<result><resultCode>0</resultCode><resultCode>1</resultCode></result>", "invalid"} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			data, _ := io.ReadAll(r.Body)
			if r.Method != "POST" || r.Header.Get("Range") != "bytes=0-5" || string(data) != "source" {
				t.Error("unexpected part")
			}
			io.WriteString(w, reply)
		}))
		grant := protocol.UploadPartGrant{URL: server.URL, Method: http.MethodPost, PartNumber: 1, ResponseCheck: "xml-result-code", Headers: map[string]string{"Range": "bytes=0-5"}}
		_, err = New(Config{}).putPartAttempts(t.Context(), 0, file, 0, 6, 6, grant, nil, nil)
		server.Close()
		if (err == nil) != (reply == "<result><resultCode>0</resultCode></result>") {
			t.Fatalf("reply %s, err %v", reply, err)
		}
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// [spec: downloads/tasks/archive/manifest-retry]
func TestSubmitManifestRetriesTransientTransportErrorsWithBackoff(t *testing.T) {
	const backoff = 7 * time.Millisecond
	var (
		attempts atomic.Int32
		mu       sync.Mutex
		bodies   []string
	)
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		data, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		mu.Lock()
		bodies = append(bodies, string(data))
		mu.Unlock()
		switch attempts.Add(1) {
		case 1:
			return nil, context.DeadlineExceeded
		case 2:
			return nil, errors.New("read tcp 10.0.0.1:443: connection reset by peer")
		default:
			payload, _ := json.Marshal(protocol.ManifestResponse{Files: []protocol.ManifestEntry{{
				SourcePath: "film.mkv",
				Upload:     protocol.UploadSession{ID: "up-1", ObjectKey: "downloads/dl-1/film.mkv"},
			}}})
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{},
				Body:       io.NopCloser(bytes.NewReader(payload)),
				Request:    r,
			}, nil
		}
	})
	var sleeps []time.Duration
	u := New(Config{
		HTTPClient:   &http.Client{Transport: transport},
		MaxRetries:   3,
		RetryBackoff: backoff,
		SleepFn: func(_ context.Context, d time.Duration) error {
			if len(sleeps) >= 10 {
				return errors.New("too many retries")
			}
			sleeps = append(sleeps, d)
			return nil
		},
	})
	entries, err := u.SubmitManifest(t.Context(), "https://airtrove.test/api/downloads/dl-1/manifest", "tok-1", "ticket-1", []protocol.ManifestFile{{
		Path: "film.mkv", SizeBytes: 41,
	}})
	if err != nil {
		t.Fatalf("SubmitManifest: %v", err)
	}
	if len(entries) != 1 || entries[0].Upload.ID != "up-1" || entries[0].SourcePath != "film.mkv" {
		t.Fatalf("unexpected entries: %+v", entries)
	}
	if attempts.Load() != 3 || len(bodies) != 3 {
		t.Fatalf("expected 3 attempts, got %d (%d bodies)", attempts.Load(), len(bodies))
	}
	for i, raw := range bodies {
		var req protocol.ManifestRequest
		if err := json.Unmarshal([]byte(raw), &req); err != nil {
			t.Fatalf("attempt %d body is not JSON: %v", i+1, err)
		}
		if len(req.Files) != 1 || req.Files[0].Path != "film.mkv" || req.Files[0].SizeBytes != 41 || req.UploadTicket != "ticket-1" {
			t.Fatalf("attempt %d sent unexpected body %s", i+1, raw)
		}
	}
	if !slices.Equal(sleeps, []time.Duration{backoff, 2 * backoff}) {
		t.Fatalf("sleeps = %v, want [%v %v]", sleeps, backoff, 2*backoff)
	}
}

// [spec: downloads/tasks/archive/manifest-retry]
func TestSubmitManifestRetriesServer5xxAndReturnsLastProblemWhenExhausted(t *testing.T) {
	const backoff = 3 * time.Millisecond
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, `{"code":502,"message":"instance database unavailable"}`)
	}))
	defer server.Close()
	var sleeps []time.Duration
	u := New(Config{
		MaxRetries:   2,
		RetryBackoff: backoff,
		SleepFn: func(_ context.Context, d time.Duration) error {
			if len(sleeps) >= 10 {
				return errors.New("too many retries")
			}
			sleeps = append(sleeps, d)
			return nil
		},
	})
	_, err := u.SubmitManifest(t.Context(), server.URL, "tok-1", "", []protocol.ManifestFile{{Path: "film.mkv", SizeBytes: 41}})
	if err == nil {
		t.Fatal("expected an error after exhausted retries")
	}
	if attempts.Load() != 3 {
		t.Fatalf("attempts = %d, want 3", attempts.Load())
	}
	if !slices.Equal(sleeps, []time.Duration{backoff, 2 * backoff}) {
		t.Fatalf("sleeps = %v, want [%v %v]", sleeps, backoff, 2*backoff)
	}
	if !strings.Contains(err.Error(), "HTTP 502") || !strings.Contains(err.Error(), "instance database unavailable") {
		t.Fatalf("error = %q, want HTTP 502 and problem detail", err)
	}

	var recovered atomic.Int32
	server2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := recovered.Add(1)
		if n < 3 {
			status := http.StatusServiceUnavailable
			if n == 2 {
				status = http.StatusBadGateway
			}
			w.WriteHeader(status)
			_, _ = io.WriteString(w, "transient")
			return
		}
		_ = writeManifest(w, protocol.UploadSession{ID: "up-2", ObjectKey: "downloads/dl-1/film.mkv", FileName: "film.mkv"})
	}))
	defer server2.Close()
	var sleeps2 []time.Duration
	u2 := New(Config{
		MaxRetries:   2,
		RetryBackoff: backoff,
		SleepFn: func(_ context.Context, d time.Duration) error {
			if len(sleeps2) >= 10 {
				return errors.New("too many retries")
			}
			sleeps2 = append(sleeps2, d)
			return nil
		},
	})
	entries, err := u2.SubmitManifest(t.Context(), server2.URL, "tok-1", "", []protocol.ManifestFile{{Path: "film.mkv", SizeBytes: 41}})
	if err != nil {
		t.Fatalf("SubmitManifest: %v", err)
	}
	if len(entries) != 1 || entries[0].Upload.ID != "up-2" {
		t.Fatalf("unexpected entries: %+v", entries)
	}
	if recovered.Load() != 3 || !slices.Equal(sleeps2, []time.Duration{backoff, 2 * backoff}) {
		t.Fatalf("attempts=%d sleeps=%v, want 3 and [%v %v]", recovered.Load(), sleeps2, backoff, 2*backoff)
	}
}

// [spec: downloads/tasks/archive/manifest-retry]
func TestSubmitManifestDoesNotRetry4xxRefusals(t *testing.T) {
	const proofBody = `{"type":"https://airtrove.test/problems/upload-proof-required","proof":{"path":"film.mkv","key":"key1","start":1,"end":4}}`
	cases := []struct {
		name   string
		status int
		body   string
		proof  bool
	}{
		{"bad request", http.StatusBadRequest, `{"code":400,"message":"invalid manifest"}`, false},
		{"unauthorized", http.StatusUnauthorized, `{"code":401,"message":"sign in"}`, false},
		{"forbidden", http.StatusForbidden, `{"code":403,"message":"denied"}`, false},
		{"not found", http.StatusNotFound, `{"code":404,"message":"no download"}`, false},
		{"conflict without proof", http.StatusConflict, `{"type":"https://airtrove.test/problems/other","title":"conflict"}`, false},
		{"conflict requiring proof", http.StatusConflict, proofBody, true},
		{"unprocessable", http.StatusUnprocessableEntity, `{"code":422,"message":"unprocessable"}`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempts.Add(1)
				_, _ = io.Copy(io.Discard, r.Body)
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()
			sleeps := 0
			u := New(Config{
				MaxRetries:   3,
				RetryBackoff: time.Millisecond,
				SleepFn: func(context.Context, time.Duration) error {
					if sleeps >= 10 {
						return errors.New("too many retries")
					}
					sleeps++
					return nil
				},
			})
			_, err := u.SubmitManifest(t.Context(), server.URL, "tok-1", "", []protocol.ManifestFile{{Path: "film.mkv", SizeBytes: 41}})
			if err == nil {
				t.Fatal("expected refusal error")
			}
			if attempts.Load() != 1 || sleeps != 0 {
				t.Fatalf("attempts=%d sleeps=%d, want 1 and 0", attempts.Load(), sleeps)
			}
			var proof *ProofRequest
			if tc.proof {
				if !errors.As(err, &proof) {
					t.Fatalf("expected *ProofRequest, got %T: %v", err, err)
				}
				return
			}
			if errors.As(err, &proof) {
				t.Fatalf("did not expect *ProofRequest: %v", err)
			}
			if !strings.Contains(err.Error(), "HTTP "+strconv.Itoa(tc.status)) {
				t.Fatalf("error = %q, want HTTP %d", err, tc.status)
			}
		})
	}
}

// [spec: downloads/tasks/archive/manifest-retry]
func TestSubmitManifestStopsImmediatelyOnContextCancellation(t *testing.T) {
	t.Run("canceled before the request", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		var attempts atomic.Int32
		u := New(Config{
			HTTPClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				attempts.Add(1)
				return nil, r.Context().Err()
			})},
			MaxRetries:   3,
			RetryBackoff: time.Millisecond,
			SleepFn: func(context.Context, time.Duration) error {
				t.Error("unexpected sleep")
				return errors.New("too many retries")
			},
		})
		_, err := u.SubmitManifest(ctx, "https://airtrove.test/manifest", "tok-1", "", []protocol.ManifestFile{{Path: "film.mkv", SizeBytes: 41}})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if attempts.Load() != 0 {
			t.Fatalf("attempts = %d, want 0", attempts.Load())
		}
	})
	t.Run("canceled during a transport error", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		var attempts atomic.Int32
		u := New(Config{
			HTTPClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				attempts.Add(1)
				cancel()
				return nil, errors.New("connection reset by peer")
			})},
			MaxRetries:   3,
			RetryBackoff: time.Millisecond,
			SleepFn: func(context.Context, time.Duration) error {
				t.Error("unexpected sleep")
				return errors.New("too many retries")
			},
		})
		_, err := u.SubmitManifest(ctx, "https://airtrove.test/manifest", "tok-1", "", []protocol.ManifestFile{{Path: "film.mkv", SizeBytes: 41}})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if attempts.Load() != 1 {
			t.Fatalf("attempts = %d, want 1", attempts.Load())
		}
	})
	t.Run("sleep interrupted by cancellation", func(t *testing.T) {
		var attempts atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusBadGateway)
		}))
		defer server.Close()
		sleeps := 0
		u := New(Config{
			MaxRetries:   3,
			RetryBackoff: time.Millisecond,
			SleepFn: func(context.Context, time.Duration) error {
				if sleeps >= 10 {
					return errors.New("too many retries")
				}
				sleeps++
				return context.Canceled
			},
		})
		_, err := u.SubmitManifest(t.Context(), server.URL, "tok-1", "", []protocol.ManifestFile{{Path: "film.mkv", SizeBytes: 41}})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if attempts.Load() != 1 || sleeps != 1 {
			t.Fatalf("attempts=%d sleeps=%d, want 1 and 1", attempts.Load(), sleeps)
		}
	})
}

// [spec: cloud-drives/parts-follow-hash]
func TestUploaderSendsSha1HashStatesWithPartGrants(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mkv")
	payload := bytes.Repeat([]byte("0123456789abcdef"), 12)
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	const (
		state2 = "f6db1983aba565fde1610578040c9ac7c13da731"
		state3 = "26eac161208a4237437fc86464dfa2f07a0d0b2b"
	)
	var (
		mu        sync.Mutex
		uploaded  = make(map[int][]byte)
		states    = make(map[int]string)
		requested []int
		completed protocol.CompletionRequest
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-hash/manifest":
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-hash",
				ObjectKey:     "downloads/dl-hash/movie.mkv",
				TotalBytes:    int64(len(payload)),
				PartSizeBytes: 64,
				PartCount:     3,
				Status:        protocol.UploadStatusOpen,
				PartHashState: "sha1",
				Parts: []protocol.UploadPartGrant{{
					PartNumber: 1,
					URL:        srv.URL + "/drive/part/1",
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/downloads/dl-hash/uploads/up-hash/part-grants":
			parts := strings.Split(r.URL.Query().Get("partNumbers"), ",")
			hashes := strings.Split(r.URL.Query().Get("sha1States"), ",")
			if len(hashes) != len(parts) {
				t.Errorf("part-grants for %v carried %d hash states", parts, len(hashes))
				w.WriteHeader(http.StatusUnprocessableEntity)
				return
			}
			grants := make([]protocol.UploadPartGrant, 0, len(parts))
			for i, value := range parts {
				pn, err := strconv.Atoi(value)
				if err != nil {
					w.WriteHeader(http.StatusUnprocessableEntity)
					return
				}
				mu.Lock()
				requested = append(requested, pn)
				states[pn] = hashes[i]
				mu.Unlock()
				grants = append(grants, protocol.UploadPartGrant{
					PartNumber: pn,
					URL:        fmt.Sprintf("%s/drive/part/%d", srv.URL, pn),
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				})
			}
			_ = json.NewEncoder(w).Encode(protocol.PartGrantsResponse{UploadID: "up-hash", Grants: grants})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/drive/part/"):
			pn, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/drive/part/"))
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			uploaded[pn] = body
			mu.Unlock()
			w.Header().Set("ETag", fmt.Sprintf(`"e%d"`, pn))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-hash/uploads/up-hash/completion":
			_ = json.NewDecoder(r.Body).Decode(&completed)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: "up-hash", ObjectKey: "downloads/dl-hash/movie.mkv", Status: protocol.UploadStatusCompleted})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u := New(Config{Concurrency: 3, PartSizeBytes: 64, MaxRetries: 0})
	if _, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-hash/uploads",
		UploadToken:   "tok-hash",
		FilePath:      filePath,
	}); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(slices.Sorted(slices.Values(requested)), []int{2, 3}) || len(requested) != 2 {
		t.Fatalf("requested parts = %v, want parts 2 and 3", requested)
	}
	if states[2] != state2 || states[3] != state3 {
		t.Fatalf("part hash states = %v, want part 2 %s and part 3 %s", states, state2, state3)
	}
	for i := 1; i <= 3; i++ {
		if !bytes.Equal(uploaded[i], payload[(i-1)*64:i*64]) {
			t.Fatalf("part %d bytes mismatch", i)
		}
	}
	if len(completed.Parts) != 3 {
		t.Fatalf("completed parts = %+v", completed.Parts)
	}
	for i, part := range completed.Parts {
		if part.PartNumber != i+1 {
			t.Fatalf("completed parts not sorted: %+v", completed.Parts)
		}
	}
}

// [spec: cloud-drives/parts-follow-hash]
func TestUploaderRenewsAPartWithTheSameSha1HashState(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mkv")
	payload := bytes.Repeat([]byte("0123456789abcdef"), 12)
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	const (
		state2 = "f6db1983aba565fde1610578040c9ac7c13da731"
		state3 = "26eac161208a4237437fc86464dfa2f07a0d0b2b"
	)
	var (
		mu            sync.Mutex
		uploaded      = make(map[int][]byte)
		statesForPart = make(map[int][]string)
		part3Grants   int
		part3Rejected atomic.Bool
		completed     protocol.CompletionRequest
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-hash2/manifest":
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-hash2",
				ObjectKey:     "downloads/dl-hash2/movie.mkv",
				TotalBytes:    int64(len(payload)),
				PartSizeBytes: 64,
				PartCount:     3,
				Status:        protocol.UploadStatusOpen,
				PartHashState: "sha1",
				Parts: []protocol.UploadPartGrant{{
					PartNumber: 1,
					URL:        srv.URL + "/drive/part/1",
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/downloads/dl-hash2/uploads/up-hash2/part-grants":
			parts := strings.Split(r.URL.Query().Get("partNumbers"), ",")
			hashes := strings.Split(r.URL.Query().Get("sha1States"), ",")
			if len(hashes) != len(parts) {
				t.Errorf("part-grants for %v carried %d hash states", parts, len(hashes))
				w.WriteHeader(http.StatusUnprocessableEntity)
				return
			}
			grants := make([]protocol.UploadPartGrant, 0, len(parts))
			for i, value := range parts {
				pn, err := strconv.Atoi(value)
				if err != nil {
					w.WriteHeader(http.StatusUnprocessableEntity)
					return
				}
				mu.Lock()
				statesForPart[pn] = append(statesForPart[pn], hashes[i])
				version := ""
				if pn == 3 {
					part3Grants++
					if part3Grants == 1 {
						version = "?v=first"
					} else {
						version = "?v=renewed"
					}
				}
				mu.Unlock()
				grants = append(grants, protocol.UploadPartGrant{
					PartNumber: pn,
					URL:        fmt.Sprintf("%s/drive/part/%d%s", srv.URL, pn, version),
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				})
			}
			_ = json.NewEncoder(w).Encode(protocol.PartGrantsResponse{UploadID: "up-hash2", Grants: grants})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/drive/part/"):
			pn, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/drive/part/"))
			if pn == 3 && r.URL.Query().Get("v") == "first" {
				part3Rejected.Store(true)
				w.WriteHeader(http.StatusForbidden)
				return
			}
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			uploaded[pn] = body
			mu.Unlock()
			w.Header().Set("ETag", fmt.Sprintf(`"e%d"`, pn))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-hash2/uploads/up-hash2/completion":
			_ = json.NewDecoder(r.Body).Decode(&completed)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: "up-hash2", ObjectKey: "downloads/dl-hash2/movie.mkv", Status: protocol.UploadStatusCompleted})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u := New(Config{
		Concurrency:   3,
		PartSizeBytes: 64,
		MaxRetries:    2,
		RetryBackoff:  time.Millisecond,
		SleepFn:       func(context.Context, time.Duration) error { return nil },
	})
	if _, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-hash2/uploads",
		UploadToken:   "tok-hash2",
		FilePath:      filePath,
	}); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if !part3Rejected.Load() {
		t.Fatal("expected part 3 first grant to be rejected")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(statesForPart[3]) < 2 {
		t.Fatalf("expected part 3 to be granted again, got %v", statesForPart[3])
	}
	for _, state := range statesForPart[3] {
		if state != state3 {
			t.Fatalf("part 3 renewal state = %s, want %s", state, state3)
		}
	}
	if len(statesForPart[2]) != 1 || statesForPart[2][0] != state2 {
		t.Fatalf("part 2 states = %v, want %s", statesForPart[2], state2)
	}
	for i := 1; i <= 3; i++ {
		if !bytes.Equal(uploaded[i], payload[(i-1)*64:i*64]) {
			t.Fatalf("part %d bytes mismatch", i)
		}
	}
	if len(completed.Parts) != 3 {
		t.Fatalf("completed parts = %+v", completed.Parts)
	}
}

// [spec: cloud-drives/parts-follow-hash]
func TestUploaderOmitsSha1HashStatesWithoutPartHashState(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "movie.mkv")
	payload := bytes.Repeat([]byte("0123456789abcdef"), 8)
	if err := os.WriteFile(filePath, payload, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	var (
		mu        sync.Mutex
		grantGets int
		completed protocol.CompletionRequest
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-plain/manifest":
			_ = writeManifest(w, protocol.UploadSession{
				ID:            "up-plain",
				ObjectKey:     "downloads/dl-plain/movie.mkv",
				TotalBytes:    int64(len(payload)),
				PartSizeBytes: 64,
				PartCount:     2,
				Status:        protocol.UploadStatusOpen,
				Parts: []protocol.UploadPartGrant{{
					PartNumber: 1,
					URL:        srv.URL + "/drive/part/1",
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/downloads/dl-plain/uploads/up-plain/part-grants":
			mu.Lock()
			grantGets++
			mu.Unlock()
			if r.URL.Query().Has("sha1States") {
				t.Errorf("part-grants request carried sha1States: %s", r.URL.RawQuery)
				w.WriteHeader(http.StatusUnprocessableEntity)
				return
			}
			var grants []protocol.UploadPartGrant
			for _, value := range strings.Split(r.URL.Query().Get("partNumbers"), ",") {
				pn, err := strconv.Atoi(value)
				if err != nil {
					w.WriteHeader(http.StatusUnprocessableEntity)
					return
				}
				grants = append(grants, protocol.UploadPartGrant{
					PartNumber: pn,
					URL:        fmt.Sprintf("%s/drive/part/%d", srv.URL, pn),
					Method:     http.MethodPut,
					ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
				})
			}
			_ = json.NewEncoder(w).Encode(protocol.PartGrantsResponse{UploadID: "up-plain", Grants: grants})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/drive/part/"):
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPut && r.URL.Path == "/api/downloads/dl-plain/uploads/up-plain/completion":
			_ = json.NewDecoder(r.Body).Decode(&completed)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.UploadSession{ID: "up-plain", ObjectKey: "downloads/dl-plain/movie.mkv", Status: protocol.UploadStatusCompleted})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u := New(Config{Concurrency: 2, PartSizeBytes: 64, MaxRetries: 0})
	if _, err := upload(u, UploadRequest{
		UploadBaseURL: srv.URL + "/api/downloads/dl-plain/uploads",
		UploadToken:   "tok-plain",
		FilePath:      filePath,
	}); err != nil {
		t.Fatalf("Upload: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if grantGets == 0 {
		t.Fatal("expected a part-grants request for part 2")
	}
	if len(completed.Parts) != 2 {
		t.Fatalf("completed parts = %+v", completed.Parts)
	}
}

// [spec: downloads/tasks/progress/refusal-named]
func TestRefusedPartNamesStorageAnswer(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "part")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.WriteString("film"); err != nil {
		t.Fatal(err)
	}
	longMessage := "https://oss.test/object?Signature=private\n" + strings.Repeat("detail ", 60)
	cases := []struct {
		name        string
		status      int
		body        string
		retries     int
		part        int
		want        string
		wantPrefix  string
		notContains []string
		maxAnswer   int
	}{
		{
			name:   "uc hash context",
			status: http.StatusBadRequest,
			body:   `<Error><Code>NoHashContext</Code><Message>Has No Hash Context in Parallel Multipart file.</Message><RequestId>private-request</RequestId><HostId>private-host</HostId><PartNumber>3</PartNumber><EC>0042-00000106</EC></Error>`,
			part:   3,
			want:   "storage rejected part 3 with HTTP 400: NoHashContext: Has No Hash Context in Parallel Multipart file.",
		},
		{
			name:        "xml signature refusal keeps only code and message",
			status:      http.StatusForbidden,
			body:        `<Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match the signature you provided.</Message><OSSAccessKeyId>private-access-key</OSSAccessKeyId><SignatureProvided>private-signature</SignatureProvided><StringToSign>private-string-to-sign</StringToSign></Error>`,
			part:        3,
			want:        "storage rejected part 3 with HTTP 403: SignatureDoesNotMatch: The request signature we calculated does not match the signature you provided.",
			notContains: []string{"private-access-key", "private-signature", "private-string-to-sign"},
		},
		{
			name:   "json error object",
			status: http.StatusBadRequest,
			body:   `{"error":{"code":"quotaExceeded","message":"The drive is full."}}`,
			part:   3,
			want:   "storage rejected part 3 with HTTP 400: quotaExceeded: The drive is full.",
		},
		{
			name:    "problem document on every attempt",
			status:  http.StatusBadGateway,
			body:    `{"title":"The drive failed.","status":502,"detail":"The drive refused the part."}`,
			retries: 1,
			part:    1,
			want:    "storage returned HTTP 502 for part 1: The drive refused the part.",
		},
		{
			name:   "empty body",
			status: http.StatusBadRequest,
			body:   "",
			part:   1,
			want:   "storage rejected part 1 with HTTP 400",
		},
		{
			name:   "html page",
			status: http.StatusBadRequest,
			body:   `<html><body><h1>Bad Request</h1></body></html>`,
			part:   1,
			want:   "storage rejected part 1 with HTTP 400",
		},
		{
			name:   "broken xml",
			status: http.StatusBadRequest,
			body:   `<Error><Code>NoHashContext</Code>`,
			part:   1,
			want:   "storage rejected part 1 with HTTP 400",
		},
		{
			name:        "long message drops the query and stays on one line",
			status:      http.StatusBadRequest,
			body:        `{"message":` + strconv.Quote(longMessage) + `}`,
			part:        1,
			wantPrefix:  "storage rejected part 1 with HTTP 400: https://oss.test/object",
			notContains: []string{"private", "Signature", "\n"},
			maxAnswer:   300,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()
			u := New(Config{SleepFn: func(context.Context, time.Duration) error { return nil }})
			grant := protocol.UploadPartGrant{PartNumber: tc.part, URL: server.URL, Method: http.MethodPut}
			_, err := u.putPartAttempts(t.Context(), tc.retries, file, 0, 4, 4, grant, nil, nil)
			if err == nil {
				t.Fatal("expected a refused part error")
			}
			message := err.Error()
			if tc.want != "" && message != tc.want {
				t.Fatalf("error = %q, want %q", message, tc.want)
			}
			if tc.wantPrefix != "" && !strings.HasPrefix(message, tc.wantPrefix) {
				t.Fatalf("error = %q, want prefix %q", message, tc.wantPrefix)
			}
			for _, value := range tc.notContains {
				if strings.Contains(message, value) {
					t.Fatalf("error %q contains %q", message, value)
				}
			}
			if tc.maxAnswer > 0 {
				prefix := fmt.Sprintf("storage rejected part %d with HTTP %d: ", tc.part, tc.status)
				answer := strings.TrimPrefix(message, prefix)
				if len([]rune(answer)) > tc.maxAnswer {
					t.Fatalf("answer has %d characters, want at most %d: %q", len([]rune(answer)), tc.maxAnswer, answer)
				}
			}
		})
	}
}
