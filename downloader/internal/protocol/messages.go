package protocol

import (
	"errors"
	"fmt"
	"strings"
)

const (
	TypeWorkerHello   = "worker.hello"
	TypeHubWelcome    = "hub.welcome"
	TypeHubError      = "hub.error"
	TypeTaskAssign    = "task.assign"
	TypeTaskMetadata  = "task.metadata"
	TypeTaskProgress  = "task.progress"
	TypeTaskFailed    = "task.failed"
	TypeTaskCancel    = "task.cancel"
	TypeTaskAbort     = "task.abort"
	TypeStreamWant    = "stream.want"
	TypeTaskClaim     = "task.claim"
	TypeTaskRefused   = "task.refused"
	TypeTaskPause     = "task.pause"
	TypeTaskPaused    = "task.paused"
	TypePermitRequest = "permit.request"
	TypePermitResult  = "permit.result"
)

const FailedNotClaimed = "not_claimed"

const (
	StageDownloading = "downloading"
	StageUploading   = "uploading"
	StageQueued      = "queued"
)

const (
	SourceTypeMagnet     = "magnet"
	SourceTypeTorrentURL = "torrent_url"
	SourceTypeHTTP       = "http"
)

const (
	UploadStatusOpen      = "open"
	UploadStatusCompleted = "completed"
	UploadStatusCanceled  = "canceled"
)

const (
	UploadModeMultipart    = "multipart"
	UploadModeContentRange = "content_range"
	UploadModeResumable    = "resumable"
	UploadModeSequential   = "sequential"
	UploadModeResumeParts  = "resume_parts"
)

type ManifestFile struct {
	Path        string       `json:"path"`
	SizeBytes   int64        `json:"sizeBytes"`
	FileIdx     *int         `json:"fileIdx,omitempty"`
	Tags        *FileTags    `json:"tags,omitempty"`
	DurationMs  *int64       `json:"durationMs,omitempty"`
	ContentHash *ContentHash `json:"contentHash,omitempty"`
	Digests     *DriveHashes `json:"digests,omitempty"`
}

type ContentHash struct {
	SHA1  string `json:"sha1"`
	Proof string `json:"proof"`
}

type DriveHashes struct {
	MD5           string      `json:"md5,omitempty"`
	SHA1          string      `json:"sha1,omitempty"`
	SHA256        string      `json:"sha256,omitempty"`
	GCID          string      `json:"gcid,omitempty"`
	PrefixMD5     string      `json:"prefixMd5,omitempty"`
	PrefixSHA1    string      `json:"prefixSha1,omitempty"`
	PartMD5       []string    `json:"partMd5,omitempty"`
	PartSizeBytes int64       `json:"partSizeBytes,omitempty"`
	Proof         *DriveProof `json:"proof,omitempty"`
}

type DriveProof struct {
	Key   string   `json:"key"`
	SHA1  string   `json:"sha1,omitempty"`
	Codes []string `json:"codes,omitempty"`
}

type UploadChallenge struct {
	Algorithms    []string `json:"algorithms,omitempty"`
	PartSizeBytes int64    `json:"partSizeBytes,omitempty"`
	Seed          string   `json:"seed"`
	Ticket        string   `json:"ticket"`
}

type UploadChallengeResponse struct {
	Challenge *UploadChallenge `json:"challenge"`
}

type FileTags struct {
	Album       string `json:"album,omitempty"`
	AlbumArtist string `json:"albumArtist,omitempty"`
	Artist      string `json:"artist,omitempty"`
	Title       string `json:"title,omitempty"`
	DiscNumber  int    `json:"discNumber,omitempty"`
	TrackNumber int    `json:"trackNumber,omitempty"`
}

type ManifestRequest struct {
	Files         []ManifestFile `json:"files"`
	PartSizeBytes int64          `json:"partSizeBytes,omitempty"`
	UploadModes   []string       `json:"uploadModes,omitempty"`
	UploadTicket  string         `json:"uploadTicket,omitempty"`
}

var SupportedUploadModes = []string{UploadModeContentRange, UploadModeResumable, UploadModeSequential, UploadModeResumeParts}

type ManifestEntry struct {
	SourcePath string        `json:"sourcePath"`
	Upload     UploadSession `json:"upload"`
}

type ManifestResponse struct {
	Files []ManifestEntry `json:"files"`
}

type UploadPartGrant struct {
	ResponseCheck string            `json:"responseCheck,omitempty"`
	PartNumber    int               `json:"partNumber"`
	URL           string            `json:"url"`
	Method        string            `json:"method"`
	Headers       map[string]string `json:"headers,omitempty"`
	ContentRange  string            `json:"contentRange,omitempty"`
	RangeStart    *int64            `json:"rangeStart,omitempty"`
	RangeEnd      *int64            `json:"rangeEnd,omitempty"`
	Mode          string            `json:"mode,omitempty"`
	ExpiresAt     int64             `json:"expiresAt"`
}

type UploadSession struct {
	ID            string            `json:"id"`
	DownloadID    string            `json:"downloadId"`
	StorageID     string            `json:"storageId"`
	ObjectKey     string            `json:"objectKey"`
	FileName      string            `json:"fileName"`
	ContentType   string            `json:"contentType"`
	TotalBytes    int64             `json:"totalBytes"`
	PartSizeBytes int64             `json:"partSizeBytes"`
	PartCount     int               `json:"partCount"`
	Status        string            `json:"status"`
	ResultETag    string            `json:"resultEtag"`
	InstantUpload bool              `json:"instantUpload,omitempty"`
	Skipped       bool              `json:"skipped,omitempty"`
	UploadMode    string            `json:"uploadMode,omitempty"`
	UploadURL     string            `json:"uploadUrl,omitempty"`
	PartHashState string            `json:"partHashState,omitempty"`
	ExpiresAt     int64             `json:"expiresAt"`
	CompletedAt   *int64            `json:"completedAt"`
	CanceledAt    *int64            `json:"canceledAt"`
	Parts         []UploadPartGrant `json:"parts,omitempty"`
	UploadedParts []CompletedPart   `json:"uploadedParts,omitempty"`
}

func (s UploadSession) IsInstantUpload() bool {
	return s.InstantUpload || s.Skipped || s.Status == UploadStatusCompleted
}

func (s UploadSession) HeldBytes() int64 {
	if s.IsInstantUpload() {
		return s.TotalBytes
	}
	var held int64
	seen := make(map[int]bool, len(s.UploadedParts))
	for _, part := range s.UploadedParts {
		if seen[part.PartNumber] || part.PartNumber < 1 || part.PartNumber > s.PartCount {
			continue
		}
		seen[part.PartNumber] = true
		remaining := s.TotalBytes - int64(part.PartNumber-1)*s.PartSizeBytes
		held += max(int64(0), min(remaining, s.PartSizeBytes))
	}
	return held
}

type PartGrantsRequest struct {
	PartNumbers []int `json:"partNumbers"`
}

type PartGrantsResponse struct {
	UploadID string            `json:"uploadId"`
	Grants   []UploadPartGrant `json:"grants"`
}

type CompletedPart struct {
	PartNumber int    `json:"partNumber"`
	ETag       string `json:"etag"`
}

type CompletionRequest struct {
	Parts []CompletedPart `json:"parts"`
}

func StreamPieceURL(uploadBaseURL string, piece int) (string, error) {
	base := strings.TrimRight(uploadBaseURL, "/")
	if !strings.HasSuffix(base, "/uploads") {
		return "", fmt.Errorf("upload base URL %q does not end in /uploads", uploadBaseURL)
	}
	return fmt.Sprintf("%s/stream-pieces/%d", strings.TrimSuffix(base, "/uploads"), piece), nil
}

func ResolveUploadBaseURL(assign TaskAssign) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(assign.UploadBaseURL), "/")
	if base == "" {
		return "", errors.New("task.assign has no uploadBaseUrl")
	}
	return base, nil
}
