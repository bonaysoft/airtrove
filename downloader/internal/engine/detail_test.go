package engine

import (
	"bytes"
	"context"
	"crypto/sha1"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestTorrentDetailShowsFilesPiecesAndPeers(t *testing.T) {
	sw := newSwarm(t)
	e := newTestEngine(t, SeedPolicy{})
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	connectWhenAdded(ctx, e, sw, "task-d")
	dir := filepath.Join(t.TempDir(), "task-d")
	var downloading Detail
	if _, err := e.Download(ctx, DownloadRequest{DownloadID: "task-d", SourceType: "magnet", URI: sw.magnet, Dir: dir}, Callbacks{
		OnMetadata: func(Metadata) { downloading, _ = e.Detail("task-d") },
	}); err != nil {
		t.Fatal(err)
	}
	if len(downloading.Peers) != 1 || downloading.Peers[0].IP != "127.0.0.1" || downloading.Peers[0].Port == 0 || downloading.Peers[0].PiecesHeld != len(downloading.Pieces) {
		t.Fatalf("peers while downloading = %+v", downloading.Peers)
	}
	if downloading.Connections != 1 || downloading.Seeders != 1 {
		t.Fatalf("while downloading: connections %d, seeders %d", downloading.Connections, downloading.Seeders)
	}

	detail, ok := e.Detail("task-d")
	if !ok {
		t.Fatal("a held torrent has no detail")
	}
	if detail.InfoHash != sw.infoHash || detail.Name != "Show" || detail.PieceLength != testPieceLength {
		t.Fatalf("detail = %+v", detail)
	}
	if len(detail.Pieces) == 0 || slices.Contains(detail.Pieces, false) {
		t.Fatalf("a complete torrent reports pieces %v", detail.Pieces)
	}
	firstPiece := sha1.Sum(sw.files["E01.mkv"][:testPieceLength])
	if len(detail.PieceHashes) != len(detail.Pieces)*sha1.Size || !bytes.HasPrefix(detail.PieceHashes, firstPiece[:]) {
		t.Fatalf("piece hashes = %x, want the first to be %x", detail.PieceHashes, firstPiece)
	}
	if len(detail.Files) != 2 {
		t.Fatalf("files = %+v", detail.Files)
	}
	for _, f := range detail.Files {
		want := int64(len(sw.files[filepath.Base(f.Path)]))
		if f.Length != want || f.Completed != want || filepath.Dir(filepath.Dir(f.Path)) != dir {
			t.Fatalf("file %+v, want %d bytes under %s", f, want, dir)
		}
	}

	e.Release("task-d", dir, false)
	if _, ok := e.Detail("task-d"); ok {
		t.Fatal("a released torrent still has detail")
	}
}

func TestHTTPDetailShowsTheFileAndItsServer(t *testing.T) {
	body := []byte("a web download")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(body) }))
	defer server.Close()
	h := NewHTTP(HTTPConfig{})
	dir := t.TempDir()
	uri := server.URL + "/book.epub"
	if _, err := h.Download(context.Background(), DownloadRequest{DownloadID: "web", SourceType: "http", URI: uri, Dir: dir}, Callbacks{}); err != nil {
		t.Fatal(err)
	}
	detail, ok := h.Detail("web")
	want := FileDetail{Path: filepath.Join(dir, "book.epub"), Length: int64(len(body)), Completed: int64(len(body)), URIs: []string{uri}}
	if !ok || len(detail.Files) != 1 || !equalFile(detail.Files[0], want) || len(detail.Servers) != 1 || detail.Servers[0].URI != uri {
		t.Fatalf("detail = %+v, want file %+v", detail, want)
	}
	if detail.Connections != 0 {
		t.Fatalf("a finished web download holds %d connections", detail.Connections)
	}
	h.Release("web", dir, true)
	if _, ok := h.Detail("web"); ok {
		t.Fatal("a released web download still has detail")
	}
}

func equalFile(a, b FileDetail) bool {
	return a.Path == b.Path && a.Length == b.Length && a.Completed == b.Completed && slices.Equal(a.URIs, b.URIs)
}
