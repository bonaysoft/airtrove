package protocol

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const (
	TypeWorkerHello  = "worker.hello"
	TypeHubWelcome   = "hub.welcome"
	TypeHubError     = "hub.error"
	TypeTaskAssign   = "task.assign"
	TypeTaskMetadata = "task.metadata"
	TypeTaskProgress = "task.progress"
	TypeTaskFailed   = "task.failed"
	TypeTaskCancel   = "task.cancel"
	TypeTaskAbort    = "task.abort"
	TypeStreamWant   = "stream.want"
	TypeTaskClaim    = "task.claim"
	TypeTaskRefused  = "task.refused"
	TypeTaskPause    = "task.pause"
	TypeTaskPaused   = "task.paused"
	TypeTaskResume   = "task.resume"
)

const FailedNotClaimed = "not_claimed"

const (
	StageDownloading = "downloading"
	StageUploading   = "uploading"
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

type Envelope struct {
	Type string `json:"type"`
}

type WorkerHello struct {
	Type         string   `json:"type"`
	AgentVersion string   `json:"agentVersion,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`
	Platform     string   `json:"platform,omitempty"`
}

type HubWelcome struct {
	Type         string `json:"type"`
	DownloaderID string `json:"downloaderId"`
	ServerTime   int64  `json:"serverTime"`
}

type HubError struct {
	Type   string `json:"type"`
	Detail string `json:"detail"`
}

type TaskResource struct {
	SourceType string     `json:"sourceType"`
	URI        string     `json:"uri"`
	Title      string     `json:"title,omitempty"`
	Files      []TaskFile `json:"files,omitempty"`
}

type TaskFile struct {
	Path      string `json:"path"`
	SizeBytes int64  `json:"sizeBytes"`
	URI       string `json:"uri"`
}

type TaskAssign struct {
	Type          string       `json:"type"`
	DownloadID    string       `json:"downloadId"`
	StorageID     string       `json:"storageId"`
	UploadToken   string       `json:"uploadToken"`
	ManifestURL   string       `json:"manifestUrl"`
	ChallengeURL  string       `json:"uploadChallengeUrl,omitempty"`
	UploadBaseURL string       `json:"uploadBaseUrl"`
	Resource      TaskResource `json:"resource"`
	Stream        *TaskStream  `json:"stream,omitempty"`
	AcceptsTags   bool         `json:"acceptsTags,omitempty"`
	IssuedAt      int64        `json:"issuedAt"`
}

type TaskStream struct {
	FileIdx int `json:"fileIdx"`
}

type StreamWant struct {
	Type       string `json:"type"`
	DownloadID string `json:"downloadId"`
	ReaderID   string `json:"readerId,omitempty"`
	FileIdx    int    `json:"fileIdx"`
	Offset     int64  `json:"offset"`
	Length     int64  `json:"length"`
}

type TaskMetadata struct {
	Type        string        `json:"type"`
	DownloadID  string        `json:"downloadId"`
	InfoHash    string        `json:"infoHash,omitempty"`
	TotalBytes  int64         `json:"totalBytes,omitempty"`
	Name        string        `json:"name,omitempty"`
	PieceLength int64         `json:"pieceLength,omitempty"`
	PieceCount  int           `json:"pieceCount,omitempty"`
	Files       []TorrentFile `json:"files,omitempty"`
}

type TorrentFile struct {
	Index  int    `json:"index"`
	Path   string `json:"path"`
	Offset int64  `json:"offset"`
	Length int64  `json:"length"`
}

type TaskProgress struct {
	Type                 string `json:"type"`
	DownloadID           string `json:"downloadId"`
	Stage                string `json:"stage,omitempty"`
	DownloadedBytes      int64  `json:"downloadedBytes,omitempty"`
	StorageUploadedBytes int64  `json:"storageUploadedBytes,omitempty"`
	TotalBytes           int64  `json:"totalBytes,omitempty"`
	// [spec: downloads/tasks/progress/zero-speed-stored]
	DownloadBps      int64 `json:"downloadBps"`
	StorageUploadBps int64 `json:"storageUploadBps"`
}

type TaskFailed struct {
	Type       string `json:"type"`
	DownloadID string `json:"downloadId"`
	Error      string `json:"error"`
	Reason     string `json:"reason,omitempty"`
}

type TaskControl struct {
	Type       string `json:"type"`
	DownloadID string `json:"downloadId"`
	Reason     string `json:"reason,omitempty"`
}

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
	CID           string      `json:"cid,omitempty"`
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

func DecodeEnvelope(raw []byte) (string, error) {
	var env Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return "", fmt.Errorf("decode envelope: %w", err)
	}
	if env.Type == "" {
		return "", errors.New("missing message type")
	}
	return env.Type, nil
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
