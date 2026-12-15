package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

func seedTaggedRelease(t *testing.T) (seedDir, root string) {
	t.Helper()
	seedDir = t.TempDir()
	root = filepath.Join(seedDir, "Some Release [FLAC]")
	fixture := func(name string) []byte {
		data, err := os.ReadFile(filepath.Join("..", "mediatags", "testdata", name))
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	files := map[string][]byte{
		"CD2/a.flac":        fixture("tagged.flac"),
		"CD2/b.mp3":         fixture("tagged.m4a"),
		"CD2/c.audio":       fixture("tagged.mp3"),
		"CD2/untagged.flac": fixture("untagged.flac"),
		"cover.jpg":         {0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 'J', 'F', 'I', 'F'},
		"bonus.mkv":         bytes.Repeat([]byte("bonus video "), 4_000),
	}
	for name, data := range files {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return seedDir, root
}

func archiveTaggedRelease(t *testing.T, acceptsTags bool) *uploadAPI {
	t.Helper()
	seedDir, root := seedTaggedRelease(t)
	api := &uploadAPI{}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	serveTorrentOf(t, mux, srv.URL, seedDir, root)
	mux.HandleFunc("/", api.handle(srv.URL))

	r, sender, _ := newArchiveRunner(t, &engine.Router{Torrent: newTestTorrentEngine(t)})
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:          protocol.TypeTaskAssign,
		DownloadID:    "dl",
		UploadToken:   "tok",
		ManifestURL:   srv.URL + "/api/downloads/dl/manifest",
		UploadBaseURL: srv.URL + "/api/downloads/dl/uploads",
		Resource:      protocol.TaskResource{SourceType: protocol.SourceTypeTorrentURL, URI: srv.URL + "/pack.torrent"},
		AcceptsTags:   acceptsTags,
	})
	r.Wait()
	assertNoFailure(t, sender)
	return api
}

// [spec: downloads/nodes/report-tags]
func TestNodeReportsTheTagsAndDurationOfEachFile(t *testing.T) {
	api := archiveTaggedRelease(t, true)

	byPath := map[string]protocol.ManifestFile{}
	for _, f := range api.manifest {
		byPath[f.Path] = f
	}
	paths := make([]string, 0, len(byPath))
	for p := range byPath {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	want := []string{
		"Some Release [FLAC]/CD2/a.flac",
		"Some Release [FLAC]/CD2/b.mp3",
		"Some Release [FLAC]/CD2/c.audio",
		"Some Release [FLAC]/CD2/untagged.flac",
		"Some Release [FLAC]/bonus.mkv",
		"Some Release [FLAC]/cover.jpg",
	}
	if len(paths) != len(want) {
		t.Fatalf("manifest paths = %v, want every file %v", paths, want)
	}
	for i := range want {
		if paths[i] != want[i] {
			t.Fatalf("manifest paths = %v, want %v", paths, want)
		}
	}

	tags := protocol.FileTags{Album: "Abbey Road", AlbumArtist: "The Beatles", Artist: "George Harrison", Title: "Something", DiscNumber: 2, TrackNumber: 2}
	for _, name := range []string{"a.flac", "b.mp3", "c.audio"} {
		f := byPath["Some Release [FLAC]/CD2/"+name]
		if f.Tags == nil || *f.Tags != tags {
			t.Fatalf("%s tags = %+v", name, f.Tags)
		}
	}
	for name, ms := range map[string]int64{"a.flac": 2500, "b.mp3": 2500} {
		f := byPath["Some Release [FLAC]/CD2/"+name]
		if f.DurationMs == nil || *f.DurationMs < ms-100 || *f.DurationMs > ms+100 {
			t.Fatalf("%s durationMs = %v, want about %d", name, f.DurationMs, ms)
		}
	}
	if f := byPath["Some Release [FLAC]/CD2/c.audio"]; f.DurationMs == nil || *f.DurationMs < 2500-200 || *f.DurationMs > 2500+200 {
		t.Fatalf("c.audio (an MP3) durationMs = %v, want about 2500", f.DurationMs)
	}
	untagged := byPath["Some Release [FLAC]/CD2/untagged.flac"]
	if untagged.Tags != nil || untagged.DurationMs == nil || *untagged.DurationMs != 2500 {
		t.Fatalf("untagged.flac = %+v", untagged)
	}
	for _, name := range []string{"cover.jpg", "bonus.mkv"} {
		if f := byPath["Some Release [FLAC]/"+name]; f.Tags != nil || f.DurationMs != nil || f.SizeBytes == 0 {
			t.Fatalf("%s = %+v", name, f)
		}
	}
	if len(api.uploads) != 1 || !api.uploads[0].completed {
		t.Fatalf("the instance's choice must be archived, got %d uploads", len(api.uploads))
	}
}

// [spec: downloads/nodes/report-tags]
func TestNodeSendsAServerThatPredatesTagsTheSubmissionItKnows(t *testing.T) {
	api := archiveTaggedRelease(t, false)

	var req struct {
		Files []map[string]json.RawMessage `json:"files"`
	}
	if err := json.Unmarshal(api.rawManifest, &req); err != nil {
		t.Fatal(err)
	}
	if len(req.Files) != 6 {
		t.Fatalf("files = %d, want 6", len(req.Files))
	}
	for _, f := range req.Files {
		for key := range f {
			if key != "path" && key != "sizeBytes" && key != "fileIdx" {
				t.Fatalf("a server that predates tags accepts only path, sizeBytes and fileIdx; got %q in %s", key, api.rawManifest)
			}
		}
	}
}
