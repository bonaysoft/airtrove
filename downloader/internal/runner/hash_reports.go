package runner

import (
	"maps"
	"slices"
	"strings"

	"github.com/bonaysoft/airtrove/downloader/internal/hashcache"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

type HashReports interface {
	Keep(reportsURL, id string, report hashcache.Report) error
}

type hashSets map[string]*uploader.HashSet

func (r *Runner) newHashSets(assign protocol.TaskAssign, files []protocol.ManifestFile) hashSets {
	if assign.HashReportsURL == "" || r.cfg.HashReports == nil {
		return nil
	}
	sets := make(hashSets, len(files))
	for _, file := range files {
		if set := uploader.NewHashSet(file.SizeBytes); set != nil {
			sets[file.Path] = set
		}
	}
	return sets
}

func (s hashSets) unread(path string) *uploader.HashSet {
	if set := s[path]; set.IsUnread() {
		return set
	}
	return nil
}

// [spec: downloads/hash-cache/reporting/reported]
// [spec: downloads/hash-cache/reporting/torrent-path]
func (r *Runner) reportHashes(assign protocol.TaskAssign, infoHash string, files []protocol.ManifestFile, sets hashSets) {
	sizes := make(map[string]int64, len(files))
	for _, file := range files {
		sizes[file.Path] = file.SizeBytes
	}
	for _, path := range slices.Sorted(maps.Keys(sets)) {
		hashes := sets[path].Hashes()
		if hashes == nil {
			continue
		}
		report := hashcache.Report{Size: sizes[path], Hashes: hashes}
		if infoHash != "" {
			report.TorrentFile = &hashcache.TorrentFile{InfoHash: strings.ToLower(infoHash), Path: path}
		}
		// [spec: downloads/hash-cache/reporting/report-never-fails-download]
		if err := r.cfg.HashReports.Keep(assign.HashReportsURL, hashcache.ReportID(assign.DownloadID, path), report); err != nil {
			r.logger.Warn("cannot keep the hashes of a file to report", "downloadId", assign.DownloadID, "error", err)
			return
		}
	}
}
