package updater

import (
	"testing"
	"time"
)

func TestParseManifest(t *testing.T) {
	m, err := ParseManifest([]byte(`{
		"version": "1.2.0+edge.abc1234",
		"channel": "edge",
		"commit": "abc1234",
		"published_at": "2026-12-20T20:00:00Z",
		"assets": {"linux/amd64": {"url": "https://example/amd64", "sha256": "aa", "size": 4}}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if m.Version != "1.2.0+edge.abc1234" || m.Commit != "abc1234" || m.Channel != "edge" {
		t.Fatalf("manifest = %+v", m)
	}
	if m.Assets["linux/amd64"].Size != 4 {
		t.Fatalf("asset = %+v", m.Assets["linux/amd64"])
	}

	for _, bad := range []string{
		`{"channel": "edge"}`,
		`{"version": "1.2.0", "channel": "edge"}`,
		`{"version": "1.2.0", "commit": "abc", "published_at": "not-a-time"}`,
		`not json`,
	} {
		if _, err := ParseManifest([]byte(bad)); err == nil {
			t.Fatalf("ParseManifest(%q) succeeded", bad)
		}
	}
}

func TestInferChannel(t *testing.T) {
	for version, want := range map[string]string{
		"1.2.0":               ChannelStable,
		"1.2.0+edge.abc1234":  ChannelEdge,
		"1.2.0+nightly.abc12": ChannelNightly,
	} {
		if got := InferChannel(version); got != want {
			t.Fatalf("InferChannel(%q) = %q, want %q", version, got, want)
		}
	}
}

// [spec: downloads/update/newer-version]
func TestNewerStable(t *testing.T) {
	cur := Current{Version: "1.1.0"}
	for _, tc := range []struct {
		version string
		want    bool
	}{
		{"1.1.1", true},
		{"1.2.0", true},
		{"2.0.0", true},
		{"1.1.0", false},
		{"1.0.9", false},
		{"0.9.0", false},
	} {
		if got := Newer(cur, Manifest{Channel: ChannelStable, Version: tc.version, Commit: "x", PublishedAt: "2026-12-20T20:00:00Z"}); got != tc.want {
			t.Fatalf("Newer(%q) = %v, want %v", tc.version, got, tc.want)
		}
	}
}

// [spec: downloads/update/newer-version]
func TestNewerEdgeAndNightly(t *testing.T) {
	built := time.Date(2026, 12, 20, 20, 0, 0, 0, time.UTC)
	cur := Current{Version: "1.1.0+edge.abc", Commit: "abc", BuiltAt: built}
	newer := Manifest{Channel: ChannelEdge, Version: "1.1.0+edge.def", Commit: "def", PublishedAt: "2026-12-20T21:00:00Z"}
	older := Manifest{Channel: ChannelEdge, Version: "1.1.0+edge.def", Commit: "def", PublishedAt: "2026-12-20T19:00:00Z"}

	if !Newer(cur, newer) {
		t.Fatal("a newer commit published after the build must update")
	}
	if Newer(cur, older) {
		t.Fatal("a newer commit published before the build must not update")
	}
	if Newer(cur, Manifest{Channel: ChannelEdge, Version: "1.1.0+edge.abc", Commit: "abc", PublishedAt: "2026-12-20T21:00:00Z"}) {
		t.Fatal("the same commit must not update")
	}
	nightly := newer
	nightly.Channel = ChannelNightly
	if !Newer(cur, nightly) {
		t.Fatal("nightly updates by the same commit and published_at rule")
	}
}

func TestCompareSemver(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want int
	}{
		{"1.0.0", "1.0.1", -1},
		{"1.0.1", "1.0.0", 1},
		{"1.1.0", "1.1.0", 0},
		{"2.0.0", "10.0.0", -1},
		{"1.2.0+edge.abc", "1.2.0", 0},
	} {
		if got := compareSemver(tc.a, tc.b); got != tc.want {
			t.Fatalf("compareSemver(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}
