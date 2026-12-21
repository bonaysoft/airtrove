package engine

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func servePayload(t *testing.T, payload []byte, headers map[string]string) (*httptest.Server, *[]string) {
	t.Helper()
	var ranges []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ranges = append(ranges, r.Header.Get("Range"))
		for k, v := range headers {
			w.Header().Set(k, v)
		}
		http.ServeContent(w, r, "", testModTime, bytes.NewReader(payload))
	}))
	t.Cleanup(server.Close)
	return server, &ranges
}

func TestHTTPDownloadsDirectLinkIntoTaskDir(t *testing.T) {
	payload := bytes.Repeat([]byte("sintel "), 50_000)
	server, _ := servePayload(t, payload, nil)
	dir := filepath.Join(t.TempDir(), "task-1")

	var metas []Metadata
	var progress []Progress
	res, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{
		DownloadID: "task-1",
		SourceType: "http",
		URI:        server.URL + "/media/Sintel.2010.1080p.mkv?token=x",
		Dir:        dir,
	}, Callbacks{
		OnMetadata: func(m Metadata) { metas = append(metas, m) },
		OnProgress: func(p Progress) { progress = append(progress, p) },
	})
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(dir, "Sintel.2010.1080p.mkv")
	if len(res.Files) != 1 || res.Files[0].Path != want || res.Files[0].SizeBytes != int64(len(payload)) {
		t.Fatalf("files = %+v", res.Files)
	}
	got, err := os.ReadFile(want)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("downloaded file differs: err=%v", err)
	}
	if len(metas) != 1 || metas[0].TotalBytes != int64(len(payload)) || metas[0].Name != "Sintel.2010.1080p.mkv" {
		t.Fatalf("metadata = %+v", metas)
	}
	last := progress[len(progress)-1]
	if last.DownloadedBytes != int64(len(payload)) || last.TotalBytes != int64(len(payload)) || last.DownloadBps != 0 {
		t.Fatalf("final progress = %+v", last)
	}
}

func TestHTTPNamesFileFromContentDisposition(t *testing.T) {
	server, _ := servePayload(t, []byte("movie"), map[string]string{
		"Content-Disposition": `attachment; filename="../Big.Buck.Bunny.2008.mkv"`,
	})
	dir := t.TempDir()
	res, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{
		SourceType: "http", URI: server.URL + "/download?id=1", Dir: dir,
	}, Callbacks{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Files[0].Path != filepath.Join(dir, "Big.Buck.Bunny.2008.mkv") {
		t.Fatalf("path = %s", res.Files[0].Path)
	}
}

// [spec: downloads/nodes/web-download-named-by-its-link]
func TestHTTPKeepsTheNameARedirectGives(t *testing.T) {
	cdn, _ := servePayload(t, []byte("song"), nil)
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Disposition", `attachment; filename*=UTF-8''%E7%8E%8B%E9%87%8E%20-%20%E4%BA%B2%E7%88%B1%E7%9A%84.mp3`)
		http.Redirect(w, r, cdn.URL+"/obj%2Fwo3D%2F22001996770%2F9fc9089a079c2f43.data", http.StatusTemporaryRedirect)
	}))
	t.Cleanup(app.Close)
	dir := t.TempDir()
	res, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{
		SourceType: "http", URI: app.URL + "/api/music/tracks/1/content?key=k", Dir: dir,
	}, Callbacks{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Files[0].Path != filepath.Join(dir, "王野 - 亲爱的.mp3") {
		t.Fatalf("path = %s", res.Files[0].Path)
	}
}

// [spec: downloads/nodes/web-download-name-fits]
func TestHTTPSavesALinkWhoseTokenIsNoFileName(t *testing.T) {
	server, _ := servePayload(t, []byte("flac"), map[string]string{
		"Content-Type":        "audio/flac",
		"Content-Disposition": `attachment; filename*=UTF-8''%E7%88%B1%E7%8E%B0%E5%9C%A8%E7%9A%84%E6%88%91%20(%E5%9B%BD).flac`,
	})
	dir := t.TempDir()
	res, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{
		SourceType: "http", URI: server.URL + "/dl/" + strings.Repeat("zRZta-ZmQMI26JMZ.", 40), Dir: dir,
	}, Callbacks{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Files[0].Path != filepath.Join(dir, "download.flac") {
		t.Fatalf("path = %s", res.Files[0].Path)
	}
}

// [spec: downloads/nodes/web-download-name-fits]
func TestHTTPShortensALongNameKeepingItsFormat(t *testing.T) {
	title := strings.Repeat("亲爱的你怎么不在我身边", 10)
	server, _ := servePayload(t, []byte("flac"), map[string]string{
		"Content-Disposition": `attachment; filename*=UTF-8''` + url.PathEscape(title+".flac"),
	})
	dir := t.TempDir()
	res, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{
		SourceType: "http", URI: server.URL + "/dl/token", Dir: dir,
	}, Callbacks{})
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Base(res.Files[0].Path)
	if len(name) > 255 || !strings.HasSuffix(name, ".flac") || !strings.HasPrefix(title, strings.TrimSuffix(name, ".flac")) || !utf8.ValidString(name) {
		t.Fatalf("name = %q (%d bytes)", name, len(name))
	}
}

// [spec: downloads/nodes/web-download-name-fits]
func TestHTTPKeepsANameThatJustFits(t *testing.T) {
	fits := strings.Repeat("a", 250) + ".flac"
	for _, tc := range []struct{ uri, disposition, want string }{
		{uri: "/dl/" + fits, want: fits},
		{uri: "/dl/a" + fits, want: "download.flac"},
		{uri: "/dl/token", disposition: `attachment; filename="` + fits + `"`, want: fits},
	} {
		headers := map[string]string{"Content-Type": "audio/flac"}
		if tc.disposition != "" {
			headers["Content-Disposition"] = tc.disposition
		}
		server, _ := servePayload(t, []byte("flac"), headers)
		dir := t.TempDir()
		res, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{
			SourceType: "http", URI: server.URL + tc.uri, Dir: dir,
		}, Callbacks{})
		if err != nil {
			t.Fatal(err)
		}
		if got := filepath.Base(res.Files[0].Path); got != tc.want {
			t.Fatalf("%s: name = %q", tc.uri, got)
		}
	}
}

func TestHTTPNamesARedirectedFileByTheResponseThatNamesIt(t *testing.T) {
	cdn, _ := servePayload(t, []byte("asset"), map[string]string{
		"Content-Disposition": `attachment; filename="tool-1.2.tar.gz"`,
	})
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, cdn.URL+"/objects/4f2a9c", http.StatusFound)
	}))
	t.Cleanup(app.Close)
	dir := t.TempDir()
	res, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{
		SourceType: "http", URI: app.URL + "/releases/latest", Dir: dir,
	}, Callbacks{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Files[0].Path != filepath.Join(dir, "tool-1.2.tar.gz") {
		t.Fatalf("path = %s", res.Files[0].Path)
	}
}

func TestHTTPResumesPartialFileWithRange(t *testing.T) {
	payload := []byte(strings.Repeat("0123456789", 1000))
	server, ranges := servePayload(t, payload, nil)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.mkv"), payload[:4000], 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{
		SourceType: "http", URI: server.URL + "/a.mkv", Dir: dir,
	}, Callbacks{})
	if err != nil {
		t.Fatal(err)
	}
	if (*ranges)[0] != "bytes=4000-" {
		t.Fatalf("range = %q", (*ranges)[0])
	}
	got, _ := os.ReadFile(res.Files[0].Path)
	if !bytes.Equal(got, payload) {
		t.Fatalf("resumed file has %d bytes, want %d", len(got), len(payload))
	}
}

func TestHTTPRejectsFailedResponsesAndOtherSchemes(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(server.Close)
	eng := NewHTTP(HTTPConfig{})
	if _, err := eng.Download(context.Background(), DownloadRequest{SourceType: "http", URI: server.URL + "/x", Dir: t.TempDir()}, Callbacks{}); err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("err = %v", err)
	}
	if _, err := eng.Download(context.Background(), DownloadRequest{SourceType: "http", URI: "ftp://example.com/x", Dir: t.TempDir()}, Callbacks{}); err == nil {
		t.Fatal("expected ftp to be rejected")
	}
}

// [spec: indexing/releases/http-release-refused]
func TestHTTPRefusalCarriesTheReasonTheSourceGives(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"type":"about:blank","title":"索引器无法提供该资源","status":409,"detail":"此曲在当前地区不可用。"}`))
	}))
	t.Cleanup(server.Close)
	_, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{SourceType: "http", URI: server.URL + "/dl/x", Dir: t.TempDir()}, Callbacks{})
	if err == nil || err.Error() != "http source returned 409 Conflict: 此曲在当前地区不可用。" {
		t.Fatalf("err = %v", err)
	}
}

// [spec: indexing/releases/http-release-refused]
func TestHTTPRefusalCarriesTheRetryAfterTheSourceGives(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/problem+json")
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"type":"about:blank","title":"索引器暂时无法响应","status":503,"detail":"请求过于频繁，请稍后再试。"}`))
	}))
	t.Cleanup(server.Close)
	_, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{SourceType: "http", URI: server.URL + "/dl/x", Dir: t.TempDir()}, Callbacks{})
	if err == nil || err.Error() != "http source returned 503 Service Unavailable: 请求过于频繁，请稍后再试。 (retry after 60s)" {
		t.Fatalf("err = %v", err)
	}
}

func TestHTTPRefusalAppendsRetryAfterWithoutAProblemBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "30")
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(server.Close)
	_, err := NewHTTP(HTTPConfig{}).Download(context.Background(), DownloadRequest{SourceType: "http", URI: server.URL + "/dl/x", Dir: t.TempDir()}, Callbacks{})
	if err == nil || err.Error() != "http source returned 503 Service Unavailable (retry after 30s)" {
		t.Fatalf("err = %v", err)
	}
}

func TestHTTPReleaseRemovesTaskDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "task")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	NewHTTP(HTTPConfig{}).Release("task", dir, true)
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("dir still exists: %v", err)
	}
}

func TestRouterSendsSourceTypesToTheirEngine(t *testing.T) {
	httpEng, torrentEng := &recordingEngine{}, &recordingEngine{}
	r := &Router{HTTP: httpEng, Torrent: torrentEng}
	for _, st := range []string{"http", "magnet", "torrent_url"} {
		if _, err := r.Download(context.Background(), DownloadRequest{SourceType: st}, Callbacks{}); err != nil {
			t.Fatal(err)
		}
		r.Release(st, "id-"+st, "", true)
	}
	if _, err := r.Download(context.Background(), DownloadRequest{SourceType: "ed2k"}, Callbacks{}); err == nil {
		t.Fatal("expected unsupported source type to fail")
	}
	if httpEng.downloads != 1 || torrentEng.downloads != 2 || len(httpEng.released) != 1 || len(torrentEng.released) != 2 {
		t.Fatalf("http=%+v torrent=%+v", httpEng, torrentEng)
	}
	if err := r.Close(); err != nil || !httpEng.closed || !torrentEng.closed {
		t.Fatalf("close err=%v", err)
	}
}

func (e *recordingEngine) Detail(string) (Detail, bool) { return Detail{}, false }

type recordingEngine struct {
	downloads int
	released  []string
	closed    bool
}

func (e *recordingEngine) Download(context.Context, DownloadRequest, Callbacks) (*DownloadResult, error) {
	e.downloads++
	return &DownloadResult{}, nil
}

func (e *recordingEngine) Release(id, _ string, _ bool) { e.released = append(e.released, id) }
func (e *recordingEngine) Pause(string, string)         {}

func (e *recordingEngine) Close() error {
	e.closed = true
	return nil
}

// [spec: downloads/tasks/progress/failure-coded]
func TestHTTPSourceThatCannotBeReachedIsASourceError(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(server.Close)
	eng := NewHTTP(HTTPConfig{})
	var source *SourceError
	if _, err := eng.Download(context.Background(), DownloadRequest{SourceType: "http", URI: server.URL + "/x", Dir: t.TempDir()}, Callbacks{}); !errors.As(err, &source) {
		t.Fatalf("a refused source: err = %v, want a SourceError", err)
	}
	server.Close()
	if _, err := eng.Download(context.Background(), DownloadRequest{SourceType: "http", URI: server.URL + "/x", Dir: t.TempDir()}, Callbacks{}); !errors.As(err, &source) {
		t.Fatalf("a source that does not answer: err = %v, want a SourceError", err)
	}
}
