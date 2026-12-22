package runner

import (
	"bytes"
	"context"
	"crypto/md5"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/hashcache"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

const reportsURL = "https://cloud.test/v1/hash-cache/reports"

type keptReports struct {
	reports map[string]hashcache.Report
	err     error
}

func (k *keptReports) Keep(url, id string, report hashcache.Report) error {
	if k.reports == nil {
		k.reports = map[string]hashcache.Report{}
	}
	k.reports[url+"/"+id] = report
	return k.err
}

// [spec: downloads/hash-cache/reporting/hashed-while-read]
// [spec: downloads/hash-cache/reporting/torrent-path]
func TestRunnerReportsTheHashesOfEachTorrentFileItRead(t *testing.T) {
	seedDir := t.TempDir()
	root := filepath.Join(seedDir, "Show.S01.1080p")
	files := map[string][]byte{
		"Extras/Show.S01E00.mkv": bytes.Repeat([]byte("special "), 30_000),
		"Show.S01E01.mkv":        bytes.Repeat([]byte("episode one "), 15_000),
		"Show.S01E01.nfo":        []byte("never read"),
	}
	for name, data := range files {
		file := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	api := &uploadAPI{}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	defer srv.Close()
	serveTorrentOf(t, mux, srv.URL, seedDir, root)
	mux.HandleFunc("/", api.handle(srv.URL))

	r, sender, _ := newArchiveRunner(t, &engine.Router{Torrent: newTestTorrentEngine(t)})
	kept := &keptReports{}
	r.cfg.HashReports = kept
	r.OnTaskAssign(context.Background(), protocol.TaskAssign{
		Type:           protocol.TypeTaskAssign,
		DownloadID:     "dl",
		UploadToken:    "tok",
		ManifestURL:    srv.URL + "/api/downloads/dl/manifest",
		UploadBaseURL:  srv.URL + "/api/downloads/dl/uploads",
		HashReportsURL: reportsURL,
		Resource:       protocol.TaskResource{SourceType: protocol.SourceTypeTorrentURL, URI: srv.URL + "/pack.torrent"},
	})
	r.Wait()

	assertNoFailure(t, sender)
	if len(kept.reports) != 2 {
		t.Fatalf("%d reports for the two files the node read", len(kept.reports))
	}
	for _, name := range []string{"Extras/Show.S01E00.mkv", "Show.S01E01.mkv"} {
		torrentPath := "Show.S01.1080p/" + name
		got, ok := kept.reports[reportsURL+"/"+hashcache.ReportID("dl", torrentPath)]
		if !ok || got.TorrentFile == nil || got.TorrentFile.Path != torrentPath || !regexp.MustCompile("^[0-9a-f]{40}$").MatchString(got.TorrentFile.InfoHash) {
			t.Fatalf("%s: got %+v", name, got)
		}
		if got.Size != int64(len(files[name])) || len(got.Hashes) != 8 || got.Hashes[0] != (hashcache.Hash{Type: "md5", Value: fmt.Sprintf("%x", md5.Sum(files[name]))}) {
			t.Fatalf("%s: hashes of other bytes %+v", name, got)
		}
	}
}

func archiveOneFile(t *testing.T, up *fakeUploader, kept *keptReports, url string) error {
	t.Helper()
	dir := t.TempDir()
	file := filepath.Join(dir, "film.mkv")
	if err := os.WriteFile(file, []byte("film"), 0o644); err != nil {
		t.Fatal(err)
	}
	up.res = &uploader.UploadResult{}
	up.challenge = &protocol.UploadChallenge{Algorithms: []string{"md5"}}
	r := New(Config{DownloadDir: dir, HashReports: kept}, nil, up)
	r.SetSender(&recordingSender{})
	assign := protocol.TaskAssign{DownloadID: "dl", UploadToken: "tok", UploadChallengeURL: "https://app.test/challenge", HashReportsURL: url}
	return r.archive(t.Context(), assign, "https://app.test/uploads", dir, &engine.DownloadResult{Files: []engine.DownloadedFile{{Path: file, SizeBytes: 4}}}, &meter{})
}

// [spec: downloads/hash-cache/reporting/report-never-fails-download]
func TestHashReportsNeverDecideAnUpload(t *testing.T) {
	lost := &keptReports{err: errors.New("the disk is full")}
	if err := archiveOneFile(t, &fakeUploader{}, lost, reportsURL); err != nil || len(lost.reports) != 1 {
		t.Fatalf("%d reports, %v", len(lost.reports), err)
	}
	kept := &keptReports{}
	if err := archiveOneFile(t, &fakeUploader{err: errors.New("storage is full")}, kept, reportsURL); err == nil {
		t.Fatal("the upload did not fail")
	}
	got, ok := kept.reports[reportsURL+"/"+hashcache.ReportID("dl", "film.mkv")]
	if !ok || got.TorrentFile != nil || got.Size != 4 {
		t.Fatalf("got %+v", kept.reports)
	}
	unwanted := &keptReports{}
	if err := archiveOneFile(t, &fakeUploader{}, unwanted, ""); err != nil || len(unwanted.reports) != 0 {
		t.Fatalf("%d reports to an instance that wants none, %v", len(unwanted.reports), err)
	}
}

// [spec: downloads/hash-cache/reporting/hashed-while-read]
func TestOnlyAFileNotReadYetIsHashedInARead(t *testing.T) {
	sets := hashSets{"new": uploader.NewHashSet(4), "partial": uploader.NewHashSet(4), "whole": uploader.NewHashSet(4)}
	_, _ = sets["partial"].Write([]byte("ab"))
	_, _ = sets["whole"].Write([]byte("abcd"))
	if sets.unread("new") == nil || sets.unread("partial") != nil || sets.unread("whole") != nil || sets.unread("unknown") != nil {
		t.Fatal("a set that was read into would be read into again")
	}
}
