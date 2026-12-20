package updater

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

const (
	ChannelStable  = "stable"
	ChannelEdge    = "edge"
	ChannelNightly = "nightly"
)

type Asset struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type Manifest struct {
	Version     string           `json:"version"`
	Channel     string           `json:"channel"`
	Commit      string           `json:"commit"`
	PublishedAt string           `json:"published_at"`
	Assets      map[string]Asset `json:"assets"`
}

func ParseManifest(data []byte) (Manifest, error) {
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return Manifest{}, fmt.Errorf("parse manifest: %w", err)
	}
	if strings.TrimSpace(m.Version) == "" {
		return Manifest{}, fmt.Errorf("parse manifest: missing version")
	}
	if strings.TrimSpace(m.Commit) == "" {
		return Manifest{}, fmt.Errorf("parse manifest: missing commit")
	}
	if _, err := time.Parse(time.RFC3339, m.PublishedAt); err != nil {
		return Manifest{}, fmt.Errorf("parse manifest: published_at: %w", err)
	}
	return m, nil
}

func InferChannel(version string) string {
	switch {
	case strings.Contains(version, "+edge."):
		return ChannelEdge
	case strings.Contains(version, "+nightly."):
		return ChannelNightly
	default:
		return ChannelStable
	}
}

type Current struct {
	Version string
	Commit  string
	BuiltAt time.Time
}

func Newer(cur Current, m Manifest) bool {
	switch m.Channel {
	case ChannelEdge, ChannelNightly:
		if m.Commit == cur.Commit {
			return false
		}
		published, err := time.Parse(time.RFC3339, m.PublishedAt)
		if err != nil {
			return false
		}
		return published.After(cur.BuiltAt)
	default:
		return compareSemver(m.Version, cur.Version) > 0
	}
}

func compareSemver(a, b string) int {
	av, aok := parseSemver(a)
	bv, bok := parseSemver(b)
	switch {
	case !aok && !bok:
		return strings.Compare(a, b)
	case !aok:
		return -1
	case !bok:
		return 1
	}
	for i := 0; i < 3; i++ {
		if av[i] != bv[i] {
			if av[i] < bv[i] {
				return -1
			}
			return 1
		}
	}
	return 0
}

func parseSemver(v string) ([3]int, bool) {
	var out [3]int
	core := v
	if i := strings.IndexByte(core, '-'); i >= 0 {
		core = core[:i]
	}
	if i := strings.IndexByte(core, '+'); i >= 0 {
		core = core[:i]
	}
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}
