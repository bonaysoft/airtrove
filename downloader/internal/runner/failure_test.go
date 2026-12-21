package runner

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

func failedFrames(msgs []any) []protocol.TaskFailed {
	var out []protocol.TaskFailed
	for _, m := range msgs {
		if f, ok := m.(protocol.TaskFailed); ok {
			out = append(out, f)
		}
	}
	return out
}

func runFailingTask(t *testing.T, downloadErr error, up DirectUploader) protocol.TaskFailed {
	t.Helper()
	eng := newFakeEngine(func(_ context.Context, req engine.DownloadRequest, _ engine.Callbacks) (*engine.DownloadResult, error) {
		if downloadErr != nil {
			return nil, downloadErr
		}
		if err := os.MkdirAll(req.Dir, 0o755); err != nil {
			return nil, err
		}
		moviePath := filepath.Join(req.Dir, "movie.mkv")
		if err := os.WriteFile(moviePath, []byte("movie"), 0o644); err != nil {
			return nil, err
		}
		return &engine.DownloadResult{TotalBytes: 5, Files: []engine.DownloadedFile{{Path: moviePath, SizeBytes: 5}}}, nil
	})
	sender := &recordingSender{}
	r := New(Config{DownloadDir: t.TempDir()}, eng, up)
	r.SetSender(sender)
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "task-1",
		ManifestURL:   "https://app.test/api/downloads/task-1/manifest",
		UploadBaseURL: "https://app.test/api/downloads/task-1/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeMagnet, URI: "magnet:?xt=urn:btih:abc"},
	})
	r.Wait()
	failed := failedFrames(sender.msgs)
	if len(failed) != 1 {
		t.Fatalf("expected one task.failed, got %+v", sender.msgs)
	}
	return failed[0]
}

// [spec: downloads/tasks/progress/failure-coded]
func TestFailedDownloadNamesItsReason(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want protocol.FailureCode
	}{
		{"no metadata", fmt.Errorf("%w within 1h0m0s", engine.ErrNoMetadata), protocol.FailureCodeMetadataTimeout},
		{"no new bytes", fmt.Errorf("%w: no new bytes for 6h0m0s", engine.ErrTorrentStalled), protocol.FailureCodeStalled},
		{"source refused", &engine.SourceError{Err: errors.New("http source returned 404 Not Found")}, protocol.FailureCodeSourceUnreachable},
		{"disk full", &os.PathError{Op: "write", Path: "/data/movie.mkv", Err: syscall.ENOSPC}, protocol.FailureCodeDiskFull},
		{"anything else", errors.New("piece hash mismatch"), protocol.FailureCodeInternal},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			failed := runFailingTask(t, c.err, &fakeUploader{res: &uploader.UploadResult{}})
			if failed.Code != c.want || failed.Error != "download: "+c.err.Error() {
				t.Fatalf("task.failed = %+v, want code %q and the message %q", failed, c.want, "download: "+c.err.Error())
			}
		})
	}
}

// [spec: downloads/tasks/progress/failure-coded]
func TestFailedUploadIsRejectedByStorage(t *testing.T) {
	failed := runFailingTask(t, nil, &fakeUploader{err: errors.New("storage rejected part 1 with HTTP 403")})
	if failed.Code != protocol.FailureCodeStorageRejected || failed.Error != "upload: movie.mkv: storage rejected part 1 with HTTP 403" {
		t.Fatalf("task.failed = %+v", failed)
	}
}

// [spec: downloads/tasks/progress/failure-coded]
func TestFullDiskWhileUploadingIsADiskFailure(t *testing.T) {
	failed := runFailingTask(t, nil, &fakeUploader{err: &os.PathError{Op: "read", Path: "movie.mkv", Err: syscall.ENOSPC}})
	if failed.Code != protocol.FailureCodeDiskFull {
		t.Fatalf("task.failed = %+v, want disk-full", failed)
	}
}
