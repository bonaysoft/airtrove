package engine

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/bonaysoft/airtrove/downloader/internal/poll"
)

const webseedSeekHelperEnv = "AIRTROVE_TEST_WEBSEED_SEEK_HELPER"

// [spec: downloads/streaming/webseed-seek]
func TestWebseedSeekDoesNotFetchBytesBeforeTarget(t *testing.T) {
	if os.Getenv(webseedSeekHelperEnv) == "1" {
		checkWebseedSeek(t)
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestWebseedSeekDoesNotFetchBytesBeforeTarget$", "-test.count=1")
	cmd.Env = webseedSeekTestEnv()
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("webseed seek check failed: %v\n%s", err, out)
	}
}

func webseedSeekTestEnv() []string {
	var env []string
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, WebseedRequestChunkSizeEnv+"=") ||
			strings.HasPrefix(entry, "TORRENT_WEBSEED_HOST_REQUEST_CONCURRENCY=") {
			continue
		}
		env = append(env, entry)
	}
	env = TorrentProcessEnv(env)
	return append(env, webseedSeekHelperEnv+"=1", "TORRENT_WEBSEED_HOST_REQUEST_CONCURRENCY=1")
}

func checkWebseedSeek(t *testing.T) {
	const (
		pieceLen   = 256 << 10
		payloadLen = 16 << 20
		targetOff  = 14 << 20
	)
	payload := make([]byte, payloadLen)
	for i := range payload {
		payload[i] = byte(i*31 + 7)
	}
	var requestedBeforeTarget atomic.Int64
	var requests atomic.Int64
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		start, end := int64(0), int64(payloadLen-1)
		if rng := r.Header.Get("Range"); rng != "" {
			if !strings.HasPrefix(rng, "bytes=") {
				http.Error(w, "bad range", http.StatusBadRequest)
				return
			}
			parts := strings.SplitN(strings.TrimPrefix(rng, "bytes="), "-", 2)
			var err error
			start, err = strconv.ParseInt(parts[0], 10, 64)
			if err != nil {
				http.Error(w, "bad range", http.StatusBadRequest)
				return
			}
			if len(parts) > 1 && parts[1] != "" {
				end, err = strconv.ParseInt(parts[1], 10, 64)
				if err != nil {
					http.Error(w, "bad range", http.StatusBadRequest)
					return
				}
			}
			if end >= int64(payloadLen) {
				end = int64(payloadLen - 1)
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, payloadLen))
			w.WriteHeader(http.StatusPartialContent)
		} else {
			w.WriteHeader(http.StatusOK)
		}
		if start < targetOff {
			below := min(end+1, int64(targetOff)) - start
			if below > 0 {
				requestedBeforeTarget.Add(below)
			}
			<-release
		}
		_, _ = w.Write(payload[start : end+1])
	}))
	t.Cleanup(server.Close)

	info := metainfo.Info{Name: "Big.Buck.Bunny.2008.mkv", PieceLength: pieceLen, Length: int64(payloadLen)}
	if err := info.GeneratePieces(func(metainfo.FileInfo) (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(payload)), nil
	}); err != nil {
		t.Fatal(err)
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	mi := metainfo.MetaInfo{InfoBytes: infoBytes, UrlList: []string{server.URL + "/files/Big.Buck.Bunny.2008.mkv"}}
	var torrentFile bytes.Buffer
	if err := mi.Write(&torrentFile); err != nil {
		t.Fatal(err)
	}
	torrentServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(torrentFile.Bytes())
	}))
	t.Cleanup(torrentServer.Close)

	e, err := NewTorrent(TorrentConfig{
		DownloadDir:      t.TempDir(),
		PollInterval:     20 * time.Millisecond,
		ProgressInterval: 20 * time.Millisecond,
		Configure:        offline,
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = e.Close() })
	held, err := e.add(context.Background(), DownloadRequest{
		DownloadID: "task-seek", SourceType: "torrent_url", URI: torrentServer.URL,
		Dir: filepath.Join(t.TempDir(), "task-seek"),
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-held.torrent.GotInfo():
	case <-time.After(10 * time.Second):
		t.Fatal("torrent info did not load")
	}
	poll.Require(t, 10*time.Second, "piece states are ready", func() bool {
		for piece := 0; piece < held.torrent.NumPieces(); piece++ {
			if state := held.torrent.PieceState(piece); !state.Ok || state.Checking || state.Marking {
				return false
			}
		}
		return true
	})
	held.torrent.DownloadAll()
	poll.Require(t, 5*time.Second, "the webseed starts sending the beginning", func() bool {
		return requestedBeforeTarget.Load() > 0
	})
	targetPiece := int(targetOff / pieceLen)
	if _, err := e.PrioritizeRange("task-seek", 0, targetOff, pieceLen); err != nil {
		t.Fatal(err)
	}
	close(release)
	poll.Require(t, 5*time.Second, "the piece at the seek target is complete", func() bool {
		complete, err := e.PieceComplete("task-seek", targetPiece)
		return err == nil && complete
	})
	data, err := e.ReadPiece("task-seek", targetPiece)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(data, payload[targetOff:targetOff+pieceLen]) {
		t.Fatal("the piece at the seek target has the wrong bytes")
	}
	if got := requestedBeforeTarget.Load(); got >= targetOff {
		t.Fatalf("the webseed was asked for %d bytes before the seek target of %d bytes (requests: %d)", got, targetOff, requests.Load())
	}
}
