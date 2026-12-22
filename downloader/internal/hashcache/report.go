package hashcache

import (
	"crypto/sha256"
	"fmt"
)

const (
	MD5         = "md5"
	SHA1        = "sha1"
	SHA256      = "sha256"
	GCID        = "gcid"
	PrefixMD5   = "prefixMd5"
	PrefixSHA1  = "prefixSha1"
	Part4MMD5   = "part4mMd5"
	Part10MMD5  = "part10mMd5"
	MaxFileSize = 256 << 30
)

type Hash struct {
	Type  string `json:"type"`
	Value any    `json:"value"`
}

type TorrentFile struct {
	InfoHash string `json:"infoHash"`
	Path     string `json:"path"`
}

type Report struct {
	Size        int64        `json:"size"`
	Hashes      []Hash       `json:"hashes"`
	TorrentFile *TorrentFile `json:"torrentFile,omitempty"`
}

// [spec: downloads/hash-cache/reporting/report-retried]
func ReportID(downloadID, path string) string {
	sum := sha256.Sum256([]byte("hash-report\n" + downloadID + "\n" + path))
	sum[6] = sum[6]&0x0f | 0x80
	sum[8] = sum[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", sum[:4], sum[4:6], sum[6:8], sum[8:10], sum[10:16])
}
