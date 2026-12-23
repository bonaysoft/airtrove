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
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const defaultHTTPFileName = "download"

const finishedRecordName = ".airtrove-finished"

type finishedRecord struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

type HTTPConfig struct {
	Client           *http.Client
	ProgressInterval time.Duration
	NowFn            func() time.Time
}

type HTTPEngine struct {
	client           *http.Client
	progressInterval time.Duration
	nowFn            func() time.Time
	transfers        httpTransfers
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

	transfer := h.transfers.begin(req.DownloadID, source.String())
	if name, size, ok := finishedDownload(req.Dir); ok {
		target := filepath.Join(req.Dir, name)
		h.transfers.update(transfer, func(t *httpTransfer) {
			t.path, t.total, t.downloaded, t.speed = target, size, size, 0
		})
		return &DownloadResult{
			TotalBytes: size,
			Files:      []DownloadedFile{{Path: target, SizeBytes: size}},
		}, nil
	}
	_ = os.Remove(filepath.Join(req.Dir, finishedRecordName))
	existing, existingName := existingDownload(req.Dir)
	resp, err := h.request(ctx, source, existing)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && existing > 0 {
		total, ok := contentRangeTotal(resp)
		resp.Body.Close()
		if ok && total != existing {
			existing, existingName = 0, ""
			if err := clearDir(req.Dir); err != nil {
				return nil, err
			}
			resp, err = h.request(ctx, source, 0)
			if err != nil {
				return nil, err
			}
		} else {
			return h.finish(transfer, filepath.Join(req.Dir, existingName), existing, cb)
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &SourceError{refusal(resp)}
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
	h.transfers.update(transfer, func(t *httpTransfer) { t.path, t.total, t.downloaded = target, total, existing })
	if cb.OnMetadata != nil {
		cb.OnMetadata(Metadata{TotalBytes: total, Name: name})
	}

	counter := &httpProgress{
		transfers:  &h.transfers,
		transfer:   transfer,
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
	return h.finish(transfer, target, counter.downloaded, cb)
}

const maxProblemBytes = 16 << 10

// [spec: indexing/releases/http-release-refused]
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

func (h *HTTPEngine) request(ctx context.Context, source *url.URL, from int64) (*http.Response, error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, source.String(), nil)
	if err != nil {
		return nil, err
	}
	if from > 0 {
		httpReq.Header.Set("Range", "bytes="+strconv.FormatInt(from, 10)+"-")
	}
	resp, err := h.client.Do(httpReq)
	if err != nil {
		return nil, &SourceError{err}
	}
	return resp, nil
}

func (h *HTTPEngine) finish(transfer *httpTransfer, target string, downloaded int64, cb Callbacks) (*DownloadResult, error) {
	info, err := os.Stat(target)
	if err != nil {
		return nil, err
	}
	_ = writeFinishedRecord(filepath.Dir(target), filepath.Base(target), info.Size())
	h.transfers.update(transfer, func(t *httpTransfer) {
		t.path, t.total, t.downloaded, t.speed = target, info.Size(), info.Size(), 0
	})
	if cb.OnProgress != nil {
		cb.OnProgress(Progress{DownloadedBytes: max(downloaded, info.Size()), TotalBytes: info.Size()})
	}
	return &DownloadResult{
		TotalBytes: info.Size(),
		Files:      []DownloadedFile{{Path: target, SizeBytes: info.Size()}},
	}, nil
}

func (h *HTTPEngine) Release(downloadID string, dir string, _ bool) {
	h.transfers.end(downloadID)
	if dir != "" {
		_ = os.RemoveAll(dir)
	}
}

func (h *HTTPEngine) Pause(downloadID, _ string) {
	h.transfers.end(downloadID)
}

func (h *HTTPEngine) Detail(downloadID string) (Detail, bool) {
	return h.transfers.detail(downloadID)
}

func (h *HTTPEngine) Close() error { return nil }

type httpProgress struct {
	transfers  *httpTransfers
	transfer   *httpTransfer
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
	if !w.throttle.due() {
		w.transfers.update(w.transfer, func(t *httpTransfer) { t.downloaded = w.downloaded })
		return len(data), nil
	}
	now := w.now()
	var bps int64
	if elapsed := now.Sub(w.lastAt).Seconds(); elapsed > 0 {
		bps = int64(float64(w.downloaded-w.lastBytes) / elapsed)
	}
	w.lastBytes, w.lastAt = w.downloaded, now
	w.transfers.update(w.transfer, func(t *httpTransfer) { t.downloaded, t.speed = w.downloaded, bps })
	if w.cb.OnProgress == nil {
		return len(data), nil
	}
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
	if name == "" || name == "." || name == ".." || name == "/" || name == finishedRecordName || strings.ContainsRune(name, 0) {
		return ""
	}
	return name
}

func writeFinishedRecord(dir, name string, size int64) error {
	data, err := json.Marshal(finishedRecord{Name: name, Size: size})
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, finishedRecordName), data, 0o644)
}

func finishedDownload(dir string) (string, int64, bool) {
	data, err := os.ReadFile(filepath.Join(dir, finishedRecordName))
	if err != nil {
		return "", 0, false
	}
	var rec finishedRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return "", 0, false
	}
	if rec.Name == "" || rec.Name == finishedRecordName || filepath.Base(rec.Name) != rec.Name {
		return "", 0, false
	}
	info, err := os.Stat(filepath.Join(dir, rec.Name))
	if err != nil || !info.Mode().IsRegular() || info.Size() != rec.Size {
		return "", 0, false
	}
	return rec.Name, rec.Size, true
}

func contentRangeTotal(resp *http.Response) (int64, bool) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(resp.Header.Get("Content-Range")), "bytes */")
	if !ok {
		return 0, false
	}
	total, err := strconv.ParseInt(strings.TrimSpace(rest), 10, 64)
	if err != nil || total < 0 {
		return 0, false
	}
	return total, true
}

func existingDownload(dir string) (int64, string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, ""
	}
	kept := make([]os.DirEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.Name() != finishedRecordName {
			kept = append(kept, entry)
		}
	}
	if len(kept) != 1 || !kept[0].Type().IsRegular() {
		return 0, ""
	}
	info, err := kept[0].Info()
	if err != nil {
		return 0, ""
	}
	return info.Size(), kept[0].Name()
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
