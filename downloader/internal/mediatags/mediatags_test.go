package mediatags

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

var wantTags = protocol.FileTags{
	Album:       "Abbey Road",
	AlbumArtist: "The Beatles",
	Artist:      "George Harrison",
	Title:       "Something",
	DiscNumber:  2,
	TrackNumber: 2,
}

func renamed(t *testing.T, fixture, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", fixture))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

// [spec: downloads/nodes/report-tags]
func TestReadsTagsAndDurationByContentWhateverTheExtension(t *testing.T) {
	cases := []struct {
		fixture, name string
		durationMs    int64
		tolerance     int64
	}{
		{"tagged.flac", "01 - not a flac.mp3", 2500, 0},
		{"tagged.m4a", "track.bin", 2500, 100},
		{"tagged.mp3", "noextension", 0, 0},
	}
	for _, tc := range cases {
		t.Run(tc.fixture, func(t *testing.T) {
			facts := Read(renamed(t, tc.fixture, tc.name))
			if facts.Tags == nil || *facts.Tags != wantTags {
				t.Fatalf("tags = %+v, want %+v", facts.Tags, wantTags)
			}
			if tc.durationMs == 0 {
				if facts.DurationMs != nil {
					t.Fatalf("durationMs = %d, want none", *facts.DurationMs)
				}
				return
			}
			if facts.DurationMs == nil {
				t.Fatal("durationMs missing")
			}
			if diff := *facts.DurationMs - tc.durationMs; diff < -tc.tolerance || diff > tc.tolerance {
				t.Fatalf("durationMs = %d, want %d±%d", *facts.DurationMs, tc.durationMs, tc.tolerance)
			}
		})
	}
}

// [spec: downloads/nodes/report-tags]
func TestReportsNothingForAFileItCannotRead(t *testing.T) {
	untagged := Read(renamed(t, "untagged.flac", "untagged.flac"))
	if untagged.Tags != nil || untagged.DurationMs == nil || *untagged.DurationMs != 2500 {
		t.Fatalf("untagged flac = tags %+v, duration %v", untagged.Tags, untagged.DurationMs)
	}

	flac, err := os.ReadFile(filepath.Join("testdata", "tagged.flac"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	for name, data := range map[string][]byte{
		"cover.jpg":     {0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 'J', 'F', 'I', 'F'},
		"info.nfo":      []byte("Abbey Road (1969) [FLAC]\n"),
		"empty.flac":    nil,
		"cut.flac":      flac[:20],
		"short-mp4.m4a": []byte("\x00\x00\x00\x08ftyp"),
	} {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
		if facts := Read(path); facts.Tags != nil || facts.DurationMs != nil {
			t.Fatalf("%s = tags %+v, duration %v", name, facts.Tags, facts.DurationMs)
		}
	}
	if facts := Read(filepath.Join(dir, "missing.flac")); facts.Tags != nil || facts.DurationMs != nil {
		t.Fatalf("missing file = %+v", facts)
	}
}

// [spec: downloads/nodes/report-tags]
func TestReadsTheDurationOfAFlacBehindAnID3v2Header(t *testing.T) {
	flac, err := os.ReadFile(filepath.Join("testdata", "untagged.flac"))
	if err != nil {
		t.Fatal(err)
	}
	id3 := append([]byte{'I', 'D', '3', 4, 0, 0, 0, 0, 1, 0x48}, make([]byte, 200)...)
	copy(id3[10:], []byte{'T', 'I', 'T', '2', 0, 0, 0, 1, 0, 0, 3})
	path := filepath.Join(t.TempDir(), "id3.flac")
	if err := os.WriteFile(path, append(id3, flac...), 0o644); err != nil {
		t.Fatal(err)
	}
	if facts := Read(path); facts.DurationMs == nil || *facts.DurationMs != 2500 {
		t.Fatalf("durationMs = %v, want 2500", facts.DurationMs)
	}
}
