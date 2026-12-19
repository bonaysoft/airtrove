package engine

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const defaultHTTPFileName = "download"

type HTTPConfig struct {
	Client           *http.Client
	ProgressInterval time.Duration
	NowFn            func() time.Time
}

type HTTPEngine struct {
	client           *http.Client
	progressInterval time.Duration
	nowFn            func() time.Time
}

func NewHTTP(cfg HTTPConfig) *HTTPEngine {
	client := cfg.Client
	if client == nil {
		client = http.DefaultClient
	}
	interval := cfg.ProgressInterval
	if interval <= 0 {
		interval = defaultProgressInterval
	}
	nowFn := cfg.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	return &HTTPEngine{client: client, progressInterval: interval, nowFn: nowFn}
}

func (h *HTTPEngine) Download(ctx context.Context, req DownloadRequest, cb Callbacks) (*DownloadResult, error) {
	if len(req.Files) > 0 {
		return h.downloadFiles(ctx, req, cb)
	}
	source, err := httpURL(req.URI)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.Dir) == "" {
		return nil, errors.New("download Dir is required")
	}
	if err := os.MkdirAll(req.Dir, 0o755); err != nil {
		return nil, fmt.Errorf("create task dir: %w", err)
	}

	existing, existingName := existingDownload(req.Dir)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, source.String(), nil)
	if err != nil {
		return nil, err
	}
	if existing > 0 {
		httpReq.Header.Set("Range", "bytes="+strconv.FormatInt(existing, 10)+"-")
	}
	resp, err := h.client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && existing > 0 {
		return h.finish(filepath.Join(req.Dir, existingName), existing, cb)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, refusal(resp)
	}

	appendExisting := existing > 0 && resp.StatusCode == http.StatusPartialContent
	name := existingName
	if !appendExisting {
		existing = 0
		name = fileNameFor(resp, source)
		if err := clearDir(req.Dir); err != nil {
			return nil, err
		}
	}
	target := filepath.Join(req.Dir, name)
	file, err := openOutputFile(target, appendExisting)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	var total int64
	if resp.ContentLength > 0 {
		total = resp.ContentLength + existing
	}
	if cb.OnMetadata != nil {
		cb.OnMetadata(Metadata{TotalBytes: total, Name: name})
	}

	counter := &httpProgress{
		cb:         cb,
		total:      total,
		downloaded: existing,
		lastBytes:  existing,
		lastAt:     h.nowFn(),
		now:        h.nowFn,
		throttle:   throttle{interval: h.progressInterval, now: h.nowFn},
	}
	if _, err := io.Copy(file, io.TeeReader(resp.Body, counter)); err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	return h.finish(target, counter.downloaded, cb)
}

const maxProblemBytes = 16 << 10

// [spec: indexing/http-release-refused]
func refusal(resp *http.Response) error {
	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	retryAfter := retryAfterSuffix(resp.Header.Get("Retry-After"))
	if mediaType == "application/problem+json" || mediaType == "application/json" {
		var problem struct {
			Title  string `json:"title"`
			Detail string `json:"detail"`
		}
		if json.NewDecoder(io.LimitReader(resp.Body, maxProblemBytes)).Decode(&problem) == nil {
			if reason := strings.TrimSpace(cmp.Or(problem.Detail, problem.Title)); reason != "" {
				return fmt.Errorf("http source returned %s: %s%s", resp.Status, reason, retryAfter)
			}
		}
	}
	return fmt.Errorf("http source returned %s%s", resp.Status, retryAfter)
}

func retryAfterSuffix(header string) string {
	if header == "" {
		return ""
	}
	seconds, err := strconv.Atoi(strings.TrimSpace(header))
	if err != nil || seconds <= 0 {
		return ""
	}
	return fmt.Sprintf(" (retry after %ds)", seconds)
}

func (h *HTTPEngine) finish(target string, downloaded int64, cb Callbacks) (*DownloadResult, error) {
	info, err := os.Stat(target)
	if err != nil {
		return nil, err
	}
	if cb.OnProgress != nil {
		cb.OnProgress(Progress{DownloadedBytes: max(downloaded, info.Size()), TotalBytes: info.Size()})
	}
	return &DownloadResult{
		TotalBytes: info.Size(),
		Files:      []DownloadedFile{{Path: target, SizeBytes: info.Size()}},
	}, nil
}

func (h *HTTPEngine) Release(_ string, dir string, _ bool) {
	if dir != "" {
		_ = os.RemoveAll(dir)
	}
}

func (h *HTTPEngine) Pause(string, string) {}

func (h *HTTPEngine) Close() error { return nil }

type httpProgress struct {
	cb         Callbacks
	total      int64
	downloaded int64
	lastBytes  int64
	lastAt     time.Time
	now        func() time.Time
	throttle   throttle
}

func (w *httpProgress) Write(data []byte) (int, error) {
	w.downloaded += int64(len(data))
	if w.cb.OnProgress == nil || !w.throttle.due() {
		return len(data), nil
	}
	now := w.now()
	var bps int64
	if elapsed := now.Sub(w.lastAt).Seconds(); elapsed > 0 {
		bps = int64(float64(w.downloaded-w.lastBytes) / elapsed)
	}
	w.lastBytes, w.lastAt = w.downloaded, now
	w.cb.OnProgress(Progress{DownloadedBytes: w.downloaded, TotalBytes: w.total, DownloadBps: bps})
	return len(data), nil
}

func httpURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, err
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return nil, fmt.Errorf("unsupported http source url: %s", raw)
	}
	return parsed, nil
}

// [spec: downloads/nodes/web-download-name-fits]
func fileNameFor(resp *http.Response, source *url.URL) string {
	if name := dispositionName(resp); name != "" {
		return fitFileName(name)
	}
	final := source
	if resp.Request != nil && resp.Request.URL != nil {
		final = resp.Request.URL
	}
	if name := safeFileName(path.Base(final.Path)); name != "" && len(name) <= linuxMaxFileNameBytes {
		return name
	}
	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	return defaultHTTPFileName + contentExtensions[mediaType]
}

const linuxMaxFileNameBytes = 255

var contentExtensions = map[string]string{
	"audio/flac":           ".flac",
	"audio/x-flac":         ".flac",
	"audio/mpeg":           ".mp3",
	"audio/mp4":            ".m4a",
	"audio/x-m4a":          ".m4a",
	"audio/ogg":            ".ogg",
	"audio/wav":            ".wav",
	"audio/x-wav":          ".wav",
	"video/mp4":            ".mp4",
	"video/x-matroska":     ".mkv",
	"application/epub+zip": ".epub",
	"application/pdf":      ".pdf",
}

func fitFileName(name string) string {
	if len(name) <= linuxMaxFileNameBytes {
		return name
	}
	ext := filepath.Ext(name)
	cut := linuxMaxFileNameBytes - len(ext)
	for cut > 0 && !utf8.RuneStart(name[cut]) {
		cut--
	}
	return name[:cut] + ext
}

// [spec: downloads/nodes/web-download-named-by-its-link]
func dispositionName(resp *http.Response) string {
	var hops []*http.Response
	for hop := resp; hop != nil; {
		hops = append(hops, hop)
		if hop.Request == nil {
			break
		}
		hop = hop.Request.Response
	}
	for i := len(hops) - 1; i >= 0; i-- {
		if _, params, err := mime.ParseMediaType(hops[i].Header.Get("Content-Disposition")); err == nil {
			if name := safeFileName(params["filename"]); name != "" {
				return name
			}
		}
	}
	return ""
}

func safeFileName(name string) string {
	name = strings.TrimSpace(filepath.Base(strings.ReplaceAll(name, "\\", "/")))
	if name == "" || name == "." || name == ".." || name == "/" || strings.ContainsRune(name, 0) {
		return ""
	}
	return name
}

func existingDownload(dir string) (int64, string) {
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || !entries[0].Type().IsRegular() {
		return 0, ""
	}
	info, err := entries[0].Info()
	if err != nil {
		return 0, ""
	}
	return info.Size(), entries[0].Name()
}

func clearDir(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := os.RemoveAll(filepath.Join(dir, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

func openOutputFile(target string, appendExisting bool) (*os.File, error) {
	if appendExisting {
		return os.OpenFile(target, os.O_WRONLY|os.O_APPEND, 0o644)
	}
	return os.Create(target)
}

// [spec: requests/share-multipart]
func (h *HTTPEngine) downloadFiles(ctx context.Context, req DownloadRequest, cb Callbacks) (*DownloadResult, error) {
	if err := os.MkdirAll(req.Dir, 0o755); err != nil {
		return nil, fmt.Errorf("create task dir: %w", err)
	}
	targets := make([]string, len(req.Files))
	var total int64
	for i, file := range req.Files {
		target, err := taskFileTarget(req.Dir, file.Path)
		if err != nil {
			return nil, err
		}
		targets[i] = target
		if file.SizeBytes > 0 {
			total += file.SizeBytes
		}
	}
	name := ""
	if len(req.Files) > 0 {
		name = filepath.Base(req.Files[0].Path)
	}
	if cb.OnMetadata != nil {
		cb.OnMetadata(Metadata{TotalBytes: total, Name: name})
	}

	counter := &httpProgress{
		cb:       cb,
		total:    total,
		lastAt:   h.nowFn(),
		now:      h.nowFn,
		throttle: throttle{interval: h.progressInterval, now: h.nowFn},
	}
	files := make([]DownloadedFile, 0, len(req.Files))
	for i, file := range req.Files {
		target := targets[i]
		// [spec: requests/share-multipart]
		if req.Resume {
			if info, err := os.Stat(target); err == nil && info.Mode().IsRegular() && file.SizeBytes > 0 && info.Size() == file.SizeBytes {
				counter.downloaded += info.Size()
				idx := i
				files = append(files, DownloadedFile{Path: target, SizeBytes: info.Size(), FileIndex: &idx})
				continue
			}
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return nil, err
		}
		if err := h.downloadFile(ctx, file.URI, target, counter, req.Resume); err != nil {
			return nil, err
		}
		info, err := os.Stat(target)
		if err != nil {
			return nil, err
		}
		idx := i
		files = append(files, DownloadedFile{Path: target, SizeBytes: info.Size(), FileIndex: &idx})
	}
	if cb.OnProgress != nil {
		cb.OnProgress(Progress{DownloadedBytes: counter.downloaded, TotalBytes: counter.downloaded})
	}
	return &DownloadResult{TotalBytes: counter.downloaded, Files: files}, nil
}

func (h *HTTPEngine) downloadFile(ctx context.Context, raw string, target string, counter *httpProgress, resume bool) error {
	source, err := httpURL(raw)
	if err != nil {
		return err
	}
	existing := int64(0)
	if resume {
		if info, statErr := os.Stat(target); statErr == nil && info.Mode().IsRegular() {
			existing = info.Size()
		} else {
			_ = os.Remove(target)
		}
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, source.String(), nil)
	if err != nil {
		return err
	}
	if existing > 0 {
		httpReq.Header.Set("Range", "bytes="+strconv.FormatInt(existing, 10)+"-")
	}
	resp, err := h.client.Do(httpReq)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && existing > 0 {
		return nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return refusal(resp)
	}

	appendExisting := existing > 0 && resp.StatusCode == http.StatusPartialContent
	if !appendExisting {
		existing = 0
	}
	file, err := openOutputFile(target, appendExisting)
	if err != nil {
		return err
	}
	defer file.Close()

	if _, err := io.Copy(file, io.TeeReader(resp.Body, counter)); err != nil {
		return err
	}
	return file.Close()
}

// [spec: requests/share-multipart]
func taskFileTarget(dir, rel string) (string, error) {
	segments := strings.Split(strings.ReplaceAll(rel, "\\", "/"), "/")
	if slices.Contains(segments, "..") {
		return "", fmt.Errorf("unsafe file path %q", rel)
	}
	kept := make([]string, 0, len(segments))
	for _, part := range segments {
		if part != "" && part != "." {
			kept = append(kept, part)
		}
	}
	if len(kept) == 0 {
		return "", fmt.Errorf("unsafe file path %q", rel)
	}
	return filepath.Join(append([]string{dir}, kept...)...), nil
}
