package uploader

import (
	"bytes"
	"context"
	sha1state "crypto/sha1"
	"encoding"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

const (
	defaultPartSizeBytes   = 8 * 1024 * 1024
	defaultConcurrency     = 4
	defaultMaxRetries      = 3
	defaultRetryBackoff    = 500 * time.Millisecond
	defaultGrantBufferMs   = 60_000
	defaultMaxGrantBatch   = 50
	defaultProgressCadence = 10 * time.Second
	maxHeldPartBytes       = 128 << 20
)

type Config struct {
	HTTPClient       *http.Client
	Concurrency      int
	PartSizeBytes    int64
	MaxRetries       int
	RetryBackoff     time.Duration
	ProgressInterval time.Duration
	NowFn            func() time.Time
	SleepFn          func(ctx context.Context, d time.Duration) error
}

type UploadRequest struct {
	UploadBaseURL string
	UploadToken   string
	FilePath      string
	Hashes        *HashSet
	OnProgress    func(uploadedBytes, totalBytes, uploadBps int64)
	hashStates    *partHashStates
}

type UploadResult struct {
	UploadID   string
	ObjectKey  string
	ResultETag string
	Skipped    bool
	TotalBytes int64
}

type Uploader struct {
	cfg   Config
	http  *http.Client
	nowFn func() time.Time
	sleep func(ctx context.Context, d time.Duration) error
}

func New(cfg Config) *Uploader {
	if cfg.Concurrency <= 0 {
		cfg.Concurrency = defaultConcurrency
	}
	if cfg.PartSizeBytes <= 0 {
		cfg.PartSizeBytes = defaultPartSizeBytes
	}
	if cfg.MaxRetries <= 0 {
		cfg.MaxRetries = defaultMaxRetries
	}
	if cfg.RetryBackoff <= 0 {
		cfg.RetryBackoff = defaultRetryBackoff
	}
	if cfg.ProgressInterval <= 0 {
		cfg.ProgressInterval = defaultProgressCadence
	}
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 5 * time.Minute}
	}
	nowFn := cfg.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	sleepFn := cfg.SleepFn
	if sleepFn == nil {
		sleepFn = sleepWithContext
	}
	return &Uploader{
		cfg:   cfg,
		http:  httpClient,
		nowFn: nowFn,
		sleep: sleepFn,
	}
}

func (u *Uploader) OpenUploadChallenge(ctx context.Context, challengeURL, token string) (*protocol.UploadChallenge, error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, challengeURL, nil)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("X-Airtrove-Upload-Digests", "1")
	resp, err := u.http.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("open upload challenge: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if resp.StatusCode != http.StatusCreated {
		return nil, readAPIError("open upload challenge", resp)
	}
	var body protocol.UploadChallengeResponse
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("decode upload challenge: %w", err)
	}
	return body.Challenge, nil
}

func (u *Uploader) SubmitManifest(ctx context.Context, manifestURL, token, ticket string, files []protocol.ManifestFile) ([]protocol.ManifestEntry, error) {
	if strings.TrimSpace(manifestURL) == "" {
		return nil, errors.New("manifestUrl is required")
	}
	if strings.TrimSpace(token) == "" {
		return nil, errors.New("UploadToken is required")
	}
	body, err := json.Marshal(protocol.ManifestRequest{
		Files:         files,
		PartSizeBytes: u.cfg.PartSizeBytes,
		UploadModes:   protocol.SupportedUploadModes,
		UploadTicket:  ticket,
	})
	if err != nil {
		return nil, err
	}
	backoff := u.cfg.RetryBackoff
	for attempt := range u.cfg.MaxRetries + 1 {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, manifestURL, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("Authorization", "Bearer "+token)
		httpReq.Header.Set("Content-Type", "application/json")

		resp, err := u.http.Do(httpReq)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if attempt == u.cfg.MaxRetries {
				return nil, fmt.Errorf("submit manifest: %w", err)
			}
			if sleepErr := u.sleep(ctx, backoff); sleepErr != nil {
				return nil, sleepErr
			}
			backoff *= 2
			continue
		}
		if resp.StatusCode == http.StatusConflict {
			problemBody, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
			resp.Body.Close()
			var problem struct {
				Type  string        `json:"type"`
				Proof *ProofRequest `json:"proof"`
			}
			if json.Unmarshal(problemBody, &problem) == nil && problem.Proof != nil {
				if kind, parseErr := url.Parse(problem.Type); parseErr == nil && kind.Path == "/problems/upload-proof-required" {
					return nil, problem.Proof
				}
			}
			return nil, fmt.Errorf("submit manifest failed with HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(problemBody)))
		}
		if resp.StatusCode != http.StatusOK {
			if resp.StatusCode >= 500 && attempt < u.cfg.MaxRetries {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
				resp.Body.Close()
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				if sleepErr := u.sleep(ctx, backoff); sleepErr != nil {
					return nil, sleepErr
				}
				backoff *= 2
				continue
			}
			apiErr := readAPIError("submit manifest", resp)
			resp.Body.Close()
			return nil, apiErr
		}
		var manifest protocol.ManifestResponse
		decodeErr := json.NewDecoder(resp.Body).Decode(&manifest)
		resp.Body.Close()
		if decodeErr != nil {
			return nil, fmt.Errorf("decode manifest: %w", decodeErr)
		}
		if len(manifest.Files) == 0 {
			return nil, errors.New("the instance archives none of the downloaded files")
		}
		return manifest.Files, nil
	}
	return nil, errors.New("exhausted manifest submission retries")
}

func (u *Uploader) Transfer(ctx context.Context, req UploadRequest, session *protocol.UploadSession) (*UploadResult, error) {
	if strings.TrimSpace(req.UploadBaseURL) == "" {
		return nil, errors.New("UploadBaseURL is required")
	}
	if strings.TrimSpace(req.UploadToken) == "" {
		return nil, errors.New("UploadToken is required")
	}
	file, err := os.Open(req.FilePath)
	if err != nil {
		return nil, fmt.Errorf("open upload file: %w", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat upload file: %w", err)
	}
	totalBytes := info.Size()
	if totalBytes != session.TotalBytes {
		return nil, fmt.Errorf("upload file %q has %d bytes, its session expects %d", req.FilePath, totalBytes, session.TotalBytes)
	}
	partSize := u.cfg.PartSizeBytes

	if session.IsInstantUpload() {
		if req.OnProgress != nil {
			req.OnProgress(totalBytes, totalBytes, 0)
		}
		return &UploadResult{
			UploadID:   session.ID,
			ObjectKey:  session.ObjectKey,
			ResultETag: session.ResultETag,
			Skipped:    true,
			TotalBytes: totalBytes,
		}, nil
	}

	if session.PartSizeBytes > 0 {
		partSize = session.PartSizeBytes
	}
	partCount := session.PartCount
	if partCount <= 0 {
		partCount = int((totalBytes + partSize - 1) / partSize)
	}
	if session.PartHashState == "sha1" {
		req.hashStates = newPartHashStates(file, partSize)
	}

	tracker := newProgressTracker(totalBytes, u.cfg.ProgressInterval, u.nowFn, req.OnProgress)

	var source io.ReaderAt = file
	if req.Hashes != nil {
		source = &orderedTap{from: file, set: req.Hashes}
	}
	var completedParts []protocol.CompletedPart
	if isSingleURLContentRange(session) {
		completedParts, err = u.uploadContentRangeSequential(ctx, source, totalBytes, partSize, partCount, session, tracker)
	} else {
		completedParts, err = u.uploadMultipartConcurrent(ctx, req, source, totalBytes, partSize, partCount, session, tracker)
	}
	if err != nil {
		if ctx.Err() != nil {
			u.cancelSessionBestEffort(req, session.ID)
		}
		return nil, err
	}

	sort.Slice(completedParts, func(i, j int) bool {
		return completedParts[i].PartNumber < completedParts[j].PartNumber
	})

	finalSession, err := u.completeSession(ctx, req, session.ID, completedParts)
	if err != nil {
		return nil, err
	}

	tracker.Finish()
	return &UploadResult{
		UploadID:   finalSession.ID,
		ObjectKey:  finalSession.ObjectKey,
		ResultETag: finalSession.ResultETag,
		Skipped:    false,
		TotalBytes: totalBytes,
	}, nil
}

func isSingleURLContentRange(s *protocol.UploadSession) bool {
	mode := strings.ToLower(strings.TrimSpace(s.UploadMode))
	if mode == protocol.UploadModeContentRange || mode == protocol.UploadModeResumable {
		return s.UploadURL != ""
	}
	return s.UploadURL != "" && len(s.Parts) == 0
}

func (u *Uploader) uploadContentRangeSequential(
	ctx context.Context,
	file io.ReaderAt,
	totalBytes int64,
	partSize int64,
	partCount int,
	session *protocol.UploadSession,
	tracker *progressTracker,
) ([]protocol.CompletedPart, error) {
	var offset int64
	var finalETag string
	failures := 0
	maxFailures := u.cfg.MaxRetries * 2
	backoff := u.cfg.RetryBackoff
	for offset < totalBytes {
		length := min(partSize, totalBytes-offset)
		if length == 0 {
			return nil, fmt.Errorf("empty content-range at offset %d of %d bytes", offset, totalBytes)
		}
		grant := protocol.UploadPartGrant{
			PartNumber:   int(offset/partSize) + 1,
			URL:          session.UploadURL,
			Method:       http.MethodPut,
			ContentRange: fmt.Sprintf("bytes %d-%d/%d", offset, offset+length-1, totalBytes),
			Mode:         protocol.UploadModeContentRange,
		}
		etag, err := u.putPartAttempts(ctx, 0, file, offset, length, totalBytes, grant, nil, tracker.Add)
		if err == nil {
			finalETag = etag
			offset += length
			failures = 0
			backoff = u.cfg.RetryBackoff
			continue
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		failures++
		if failures > maxFailures {
			return nil, fmt.Errorf("upload content-range bytes %d-%d/%d: %w", offset, offset+length-1, totalBytes, err)
		}
		if sleepErr := u.sleep(ctx, backoff); sleepErr != nil {
			return nil, sleepErr
		}
		backoff *= 2
		committed, done, qerr := u.queryResumableOffset(ctx, session.UploadURL, totalBytes)
		if qerr != nil {
			continue
		}
		if done {
			committed = totalBytes
		}
		if committed > offset {
			tracker.Add(committed - offset)
		}
		offset = committed
	}
	completed := make([]protocol.CompletedPart, partCount)
	for i := range completed {
		partNum := i + 1
		etag := fmt.Sprintf(`"part-%d"`, partNum)
		if partNum == partCount && finalETag != "" {
			etag = finalETag
		}
		completed[i] = protocol.CompletedPart{PartNumber: partNum, ETag: etag}
	}
	return completed, nil
}

func (u *Uploader) queryResumableOffset(ctx context.Context, uploadURL string, totalBytes int64) (int64, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, uploadURL, http.NoBody)
	if err != nil {
		return 0, false, err
	}
	req.ContentLength = 0
	req.Header.Set("Content-Range", fmt.Sprintf("bytes */%d", totalBytes))
	resp, err := u.http.Do(req)
	if err != nil {
		return 0, false, err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 8192))
	resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated:
		return totalBytes, true, nil
	case http.StatusPermanentRedirect:
		return parseCommittedRange(resp.Header.Get("Range")), false, nil
	}
	return u.queryExpectedRanges(ctx, uploadURL)
}

func (u *Uploader) queryExpectedRanges(ctx context.Context, uploadURL string) (int64, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, uploadURL, nil)
	if err != nil {
		return 0, false, err
	}
	resp, err := u.http.Do(req)
	if err != nil {
		return 0, false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, false, fmt.Errorf("resumable upload status returned HTTP %d", resp.StatusCode)
	}
	var status struct {
		NextExpectedRanges []string `json:"nextExpectedRanges"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&status); err != nil {
		return 0, false, fmt.Errorf("decode resumable upload status: %w", err)
	}
	if len(status.NextExpectedRanges) == 0 {
		return 0, false, errors.New("resumable upload status has no expected ranges")
	}
	start, _, _ := strings.Cut(status.NextExpectedRanges[0], "-")
	var offset int64
	if _, err := fmt.Sscanf(start, "%d", &offset); err != nil {
		return 0, false, fmt.Errorf("parse expected range %q: %w", status.NextExpectedRanges[0], err)
	}
	return offset, false, nil
}

func parseCommittedRange(header string) int64 {
	value := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(header), "bytes="))
	_, end, ok := strings.Cut(value, "-")
	if !ok {
		return 0
	}
	var last int64
	if _, err := fmt.Sscanf(end, "%d", &last); err != nil {
		return 0
	}
	return last + 1
}

func (u *Uploader) uploadMultipartConcurrent(
	ctx context.Context,
	req UploadRequest,
	file io.ReaderAt,
	totalBytes int64,
	partSize int64,
	partCount int,
	session *protocol.UploadSession,
	tracker *progressTracker,
) ([]protocol.CompletedPart, error) {
	cache := newGrantCache(session.Parts, partCount, u.nowFn, func(ctx context.Context, parts []int) ([]protocol.UploadPartGrant, error) {
		return u.fetchPartGrants(ctx, req, session.ID, parts, req.hashStates)
	})

	workCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	// [spec: storages/parts-in-order-resumed]
	held := make(map[int]protocol.CompletedPart, len(session.UploadedParts))
	for _, part := range session.UploadedParts {
		if part.PartNumber >= 1 && part.PartNumber <= partCount {
			held[part.PartNumber] = part
		}
	}
	completed := make([]protocol.CompletedPart, 0, partCount)
	jobs := make(chan int, partCount)
	for partNum := 1; partNum <= partCount; partNum++ {
		if part, ok := held[partNum]; ok {
			completed = append(completed, part)
			tracker.Add(min(partSize, totalBytes-int64(partNum-1)*partSize))
			continue
		}
		jobs <- partNum
	}
	close(jobs)
	if len(completed) == partCount {
		return completed, nil
	}

	var (
		mu       sync.Mutex
		firstErr error
		errOnce  sync.Once
	)

	workers := min(u.cfg.Concurrency, partCount-len(completed))
	if strings.EqualFold(strings.TrimSpace(session.UploadMode), protocol.UploadModeSequential) {
		workers = 1
	}
	// [spec: downloads/hash-cache/reporting/hashed-while-read]
	hashing := req.Hashes != nil && len(completed) == 0
	if hashing && int64(workers)*partSize > maxHeldPartBytes {
		workers = int(max(1, maxHeldPartBytes/partSize))
	}
	var takeMu sync.Mutex
	take := func() (partNum int, part io.ReaderAt, ok bool, err error) {
		if !hashing || workers == 1 {
			partNum, ok = <-jobs
			return partNum, file, ok, nil
		}
		takeMu.Lock()
		defer takeMu.Unlock()
		if partNum, ok = <-jobs; !ok {
			return 0, nil, false, nil
		}
		offset := int64(partNum-1) * partSize
		data := make([]byte, min(partSize, totalBytes-offset))
		if n, err := file.ReadAt(data, offset); n < len(data) {
			return partNum, nil, true, err
		}
		return partNum, heldPart{offset: offset, data: bytes.NewReader(data)}, true, nil
	}
	var wg sync.WaitGroup
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			for workCtx.Err() == nil {
				partNum, part, ok, err := take()
				if !ok {
					return
				}
				if err != nil {
					errOnce.Do(func() {
						firstErr = fmt.Errorf("read part %d/%d: %w", partNum, partCount, err)
						cancel()
					})
					return
				}
				offset := int64(partNum-1) * partSize
				length := min(partSize, totalBytes-offset)

				grant, err := cache.Get(workCtx, partNum, false)
				if err != nil {
					errOnce.Do(func() {
						firstErr = fmt.Errorf("get part grant %d: %w", partNum, err)
						cancel()
					})
					return
				}

				etag, err := u.putPartWithRetry(workCtx, part, offset, length, totalBytes, grant, func(rctx context.Context) (protocol.UploadPartGrant, error) {
					return cache.Get(rctx, partNum, true)
				}, tracker.Add)
				if err != nil {
					errOnce.Do(func() {
						firstErr = fmt.Errorf("upload part %d/%d: %w", partNum, partCount, err)
						cancel()
					})
					return
				}

				mu.Lock()
				completed = append(completed, protocol.CompletedPart{
					PartNumber: partNum,
					ETag:       etag,
				})
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if firstErr != nil {
		return nil, firstErr
	}
	return completed, nil
}

func (u *Uploader) putPartWithRetry(
	ctx context.Context,
	file io.ReaderAt,
	offset int64,
	length int64,
	totalBytes int64,
	grant protocol.UploadPartGrant,
	renewFn func(context.Context) (protocol.UploadPartGrant, error),
	progress func(int64),
) (string, error) {
	return u.putPartAttempts(ctx, u.cfg.MaxRetries, file, offset, length, totalBytes, grant, renewFn, progress)
}

type heldPart struct {
	offset int64
	data   *bytes.Reader
}

func (p heldPart) ReadAt(b []byte, offset int64) (int, error) {
	return p.data.ReadAt(b, offset-p.offset)
}

type sentCounter struct {
	reader   io.Reader
	progress func(int64)
	mu       sync.Mutex
	sent     int64
	settled  bool
}

func (c *sentCounter) Read(p []byte) (int, error) {
	n, err := c.reader.Read(p)
	c.mu.Lock()
	defer c.mu.Unlock()
	if n > 0 && !c.settled {
		c.sent += int64(n)
		c.progress(int64(n))
	}
	return n, err
}

func (c *sentCounter) settle() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.settled = true
	return c.sent
}

func (u *Uploader) putPartAttempts(
	ctx context.Context,
	maxRetries int,
	file io.ReaderAt,
	offset int64,
	length int64,
	totalBytes int64,
	grant protocol.UploadPartGrant,
	renewFn func(context.Context) (protocol.UploadPartGrant, error),
	progress func(int64),
) (string, error) {
	currentGrant := grant
	backoff := u.cfg.RetryBackoff
	if progress == nil {
		progress = func(int64) {}
	}
	// [spec: downloads/tasks/progress/upload-within-part]
	var counter *sentCounter
	body := func() io.ReadCloser {
		counter = &sentCounter{reader: io.NewSectionReader(file, offset, length), progress: progress}
		return io.NopCloser(counter)
	}
	unsend := func() { progress(-counter.settle()) }

	for attempt := 0; attempt <= maxRetries; attempt++ {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}

		method := currentGrant.Method
		if method == "" {
			method = http.MethodPut
		}
		httpReq, err := http.NewRequestWithContext(ctx, method, currentGrant.URL, body())
		if err != nil {
			return "", errors.New("invalid upload part URL")
		}
		httpReq.ContentLength = length
		httpReq.GetBody = func() (io.ReadCloser, error) {
			unsend()
			return body(), nil
		}

		for k, v := range currentGrant.Headers {
			httpReq.Header.Set(k, v)
		}
		if currentGrant.ContentRange != "" {
			httpReq.Header.Set("Content-Range", currentGrant.ContentRange)
		} else if strings.EqualFold(currentGrant.Mode, protocol.UploadModeContentRange) {
			httpReq.Header.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", offset, offset+length-1, totalBytes))
		}

		client := *u.http
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		resp, err := client.Do(httpReq)
		if err == nil {
			reply, readErr := io.ReadAll(io.LimitReader(resp.Body, 8193))
			resp.Body.Close()

			if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusCreated ||
				resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent ||
				(resp.StatusCode == http.StatusPermanentRedirect && resp.Header.Get("Location") == "" && currentGrant.Mode == protocol.UploadModeContentRange) {
				if currentGrant.ResponseCheck != "" {
					var result struct {
						XMLName xml.Name `xml:"result"`
						Codes   []string `xml:"resultCode"`
					}
					if currentGrant.ResponseCheck != "xml-result-code" || readErr != nil || len(reply) > 8192 || xml.Unmarshal(reply, &result) != nil || len(result.Codes) != 1 || strings.TrimSpace(result.Codes[0]) != "0" {
						unsend()
						return "", fmt.Errorf("storage did not confirm part %d", currentGrant.PartNumber)
					}
				}
				etag := strings.TrimSpace(resp.Header.Get("ETag"))
				if etag == "" {
					etag = fmt.Sprintf(`"part-%d-%d"`, currentGrant.PartNumber, length)
				}
				progress(length - counter.settle())
				return etag, nil
			}

			unsend()
			if resp.StatusCode >= 300 && resp.StatusCode < 400 {
				return "", fmt.Errorf("storage redirected part %d with HTTP %d", currentGrant.PartNumber, resp.StatusCode)
			}
			if (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) &&
				renewFn != nil && attempt < maxRetries {
				renewed, rerr := renewFn(ctx)
				if rerr != nil {
					return "", fmt.Errorf("renew expired part %d grant after HTTP %d: %w", currentGrant.PartNumber, resp.StatusCode, rerr)
				}
				currentGrant = renewed
				continue
			}

			if resp.StatusCode >= 400 && resp.StatusCode < 500 &&
				resp.StatusCode != http.StatusRequestTimeout && resp.StatusCode != http.StatusTooManyRequests {
				return "", withStorageAnswer(
					fmt.Sprintf("storage rejected part %d with HTTP %d", currentGrant.PartNumber, resp.StatusCode),
					storageAnswer(reply),
				)
			}
			err = withStorageAnswer(
				fmt.Sprintf("storage returned HTTP %d for part %d", resp.StatusCode, currentGrant.PartNumber),
				storageAnswer(reply),
			)
		} else {
			unsend()
			var requestErr *url.Error
			if errors.As(err, &requestErr) {
				err = fmt.Errorf("part %d request failed: %w", currentGrant.PartNumber, requestErr.Err)
			}
		}

		if attempt == maxRetries {
			return "", err
		}
		if sleepErr := u.sleep(ctx, backoff); sleepErr != nil {
			return "", sleepErr
		}
		backoff *= 2
	}
	return "", errors.New("exhausted part upload retries")
}

func (u *Uploader) fetchPartGrants(
	ctx context.Context,
	req UploadRequest,
	uploadID string,
	partNumbers []int,
	hashStates *partHashStates,
) ([]protocol.UploadPartGrant, error) {
	numbers := make([]string, len(partNumbers))
	for i, partNumber := range partNumbers {
		numbers[i] = strconv.Itoa(partNumber)
	}
	query := url.Values{"partNumbers": {strings.Join(numbers, ",")}}
	if hashStates != nil {
		states := make([]string, len(partNumbers))
		for i, partNumber := range partNumbers {
			state, err := hashStates.state(partNumber)
			if err != nil {
				return nil, fmt.Errorf("hash state for part %d: %w", partNumber, err)
			}
			states[i] = state
		}
		query.Set("sha1States", strings.Join(states, ","))
	}
	endpoint := strings.TrimRight(req.UploadBaseURL, "/") + "/" + uploadID + "/part-grants?" + query.Encode()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+req.UploadToken)

	resp, err := u.http.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("request part grants: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		return nil, readAPIError("request part grants", resp)
	}
	var out protocol.PartGrantsResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode part grants: %w", err)
	}
	return out.Grants, nil
}

func (u *Uploader) completeSession(
	ctx context.Context,
	req UploadRequest,
	uploadID string,
	parts []protocol.CompletedPart,
) (*protocol.UploadSession, error) {
	endpoint := strings.TrimRight(req.UploadBaseURL, "/") + "/" + uploadID + "/completion"
	body, err := json.Marshal(protocol.CompletionRequest{Parts: parts})
	if err != nil {
		return nil, err
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+req.UploadToken)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := u.http.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("complete upload session: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		return nil, readAPIError("complete upload session", resp)
	}
	var session protocol.UploadSession
	if err := json.NewDecoder(resp.Body).Decode(&session); err != nil {
		return nil, fmt.Errorf("decode completed session: %w", err)
	}
	return &session, nil
}

func (u *Uploader) cancelSessionBestEffort(req UploadRequest, uploadID string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	endpoint := strings.TrimRight(req.UploadBaseURL, "/") + "/" + uploadID + "/cancellation"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, nil)
	if err != nil {
		return
	}
	httpReq.Header.Set("Authorization", "Bearer "+req.UploadToken)
	resp, err := u.http.Do(httpReq)
	if err != nil {
		return
	}
	resp.Body.Close()
}

func readAPIError(op string, resp *http.Response) error {
	snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
	return fmt.Errorf("%s failed with HTTP %d: %s", op, resp.StatusCode, strings.TrimSpace(string(snippet)))
}

type grantCache struct {
	mu        sync.Mutex
	grants    map[int]protocol.UploadPartGrant
	partCount int
	nowFn     func() time.Time
	fetchFn   func(ctx context.Context, parts []int) ([]protocol.UploadPartGrant, error)
}

func newGrantCache(
	initial []protocol.UploadPartGrant,
	partCount int,
	nowFn func() time.Time,
	fetchFn func(ctx context.Context, parts []int) ([]protocol.UploadPartGrant, error),
) *grantCache {
	m := make(map[int]protocol.UploadPartGrant, len(initial))
	for _, g := range initial {
		m[g.PartNumber] = g
	}
	return &grantCache{
		grants:    m,
		partCount: partCount,
		nowFn:     nowFn,
		fetchFn:   fetchFn,
	}
}

func (c *grantCache) Get(ctx context.Context, partNumber int, forceRenew bool) (protocol.UploadPartGrant, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	nowMs := c.nowFn().UnixMilli()
	if !forceRenew {
		if g, ok := c.grants[partNumber]; ok && (g.ExpiresAt == 0 || nowMs+defaultGrantBufferMs < g.ExpiresAt) {
			return g, nil
		}
	}

	batch := []int{partNumber}
	if !forceRenew {
		for p := partNumber + 1; p <= c.partCount && len(batch) < defaultMaxGrantBatch; p++ {
			g, ok := c.grants[p]
			if !ok || (g.ExpiresAt > 0 && nowMs+defaultGrantBufferMs >= g.ExpiresAt) {
				batch = append(batch, p)
			}
		}
	}

	fetched, err := c.fetchFn(ctx, batch)
	if err != nil {
		return protocol.UploadPartGrant{}, err
	}
	for _, g := range fetched {
		c.grants[g.PartNumber] = g
	}
	g, ok := c.grants[partNumber]
	if !ok {
		return protocol.UploadPartGrant{}, fmt.Errorf("server did not return grant for part %d", partNumber)
	}
	return g, nil
}

type progressTracker struct {
	totalBytes int64
	interval   time.Duration
	nowFn      func() time.Time
	cb         func(uploadedBytes, totalBytes, uploadBps int64)

	uploaded  atomic.Int64
	mu        sync.Mutex
	lastEmit  time.Time
	lastBytes int64
}

func newProgressTracker(
	totalBytes int64,
	interval time.Duration,
	nowFn func() time.Time,
	cb func(uploadedBytes, totalBytes, uploadBps int64),
) *progressTracker {
	return &progressTracker{
		totalBytes: totalBytes,
		interval:   interval,
		nowFn:      nowFn,
		cb:         cb,
		lastEmit:   nowFn(),
	}
}

func (p *progressTracker) Add(delta int64) {
	if p.cb == nil {
		return
	}
	uploaded := p.uploaded.Add(delta)
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.nowFn()
	elapsed := now.Sub(p.lastEmit)
	if elapsed < p.interval {
		return
	}
	bps := int64(0)
	if secs := elapsed.Seconds(); secs > 0 {
		bps = max(0, int64(float64(uploaded-p.lastBytes)/secs))
	}
	p.lastEmit = now
	p.lastBytes = uploaded
	p.cb(uploaded, p.totalBytes, bps)
}

func (p *progressTracker) Finish() {
	if p.cb == nil {
		return
	}
	p.cb(p.totalBytes, p.totalBytes, 0)
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

type partHashStates struct {
	file     *os.File
	partSize int64
	hashed   int64
	hash     hash.Hash
	states   map[int]string
}

func newPartHashStates(file *os.File, partSize int64) *partHashStates {
	return &partHashStates{file: file, partSize: partSize, hash: sha1state.New(), states: map[int]string{}}
}

func (s *partHashStates) state(partNumber int) (string, error) {
	if state, ok := s.states[partNumber]; ok {
		return state, nil
	}
	if s.hashed == 0 {
		if err := s.record(1); err != nil {
			return "", err
		}
	}
	target := int64(partNumber-1) * s.partSize
	buf := make([]byte, 256<<10)
	for s.hashed < target {
		next := min((s.hashed/s.partSize+1)*s.partSize, target)
		for s.hashed < next {
			size := min(int64(len(buf)), next-s.hashed)
			read, err := s.file.ReadAt(buf[:size], s.hashed)
			if read > 0 {
				_, _ = s.hash.Write(buf[:read])
				s.hashed += int64(read)
			}
			if err != nil && s.hashed < next {
				return "", err
			}
		}
		if err := s.record(int(s.hashed/s.partSize) + 1); err != nil {
			return "", err
		}
	}
	return s.states[partNumber], nil
}

func (s *partHashStates) record(partNumber int) error {
	if _, ok := s.states[partNumber]; ok {
		return nil
	}
	marshaler, ok := s.hash.(encoding.BinaryMarshaler)
	if !ok {
		return errors.New("sha1 state is unavailable")
	}
	raw, err := marshaler.MarshalBinary()
	if err != nil {
		return err
	}
	if len(raw) < 24 {
		return errors.New("sha1 state is too short")
	}
	s.states[partNumber] = hex.EncodeToString(raw[4:24])
	return nil
}

var urlPattern = regexp.MustCompile(`(?i)https?://[^ \t\r\n<>"']+`)

func withStorageAnswer(message, answer string) error {
	if answer == "" {
		return errors.New(message)
	}
	return fmt.Errorf("%s: %s", message, answer)
}

func storageAnswer(reply []byte) string {
	if len(reply) == 0 {
		return ""
	}
	answer := xmlErrorAnswer(reply)
	if answer == "" {
		answer = jsonErrorAnswer(reply)
	}
	if answer == "" {
		return ""
	}
	answer = strings.Join(strings.Fields(answer), " ")
	answer = urlPattern.ReplaceAllStringFunc(answer, func(raw string) string {
		if i := strings.IndexByte(raw, '?'); i >= 0 {
			return raw[:i]
		}
		return raw
	})
	answer = strings.TrimSpace(answer)
	if runes := []rune(answer); len(runes) > 300 {
		answer = strings.TrimSpace(string(runes[:300]))
	}
	return answer
}

func xmlErrorAnswer(reply []byte) string {
	var parsed struct {
		XMLName xml.Name
		Code    string `xml:"Code"`
		Message string `xml:"Message"`
	}
	if err := xml.Unmarshal(reply, &parsed); err != nil || parsed.XMLName.Local != "Error" {
		return ""
	}
	return combineCodeMessage(parsed.Code, parsed.Message)
}

func jsonErrorAnswer(reply []byte) string {
	var parsed map[string]any
	if err := json.Unmarshal(reply, &parsed); err != nil {
		return ""
	}
	if answer := jsonCodeMessage(parsed); answer != "" {
		return answer
	}
	if nested, ok := parsed["error"].(map[string]any); ok {
		if answer := jsonCodeMessage(nested); answer != "" {
			return answer
		}
	}
	if detail, ok := parsed["detail"].(string); ok {
		return strings.TrimSpace(detail)
	}
	return ""
}

func jsonCodeMessage(value map[string]any) string {
	code, _ := value["code"].(string)
	message, _ := value["message"].(string)
	return combineCodeMessage(code, message)
}

func combineCodeMessage(code, message string) string {
	code = strings.TrimSpace(code)
	message = strings.TrimSpace(message)
	switch {
	case code != "" && message != "":
		return code + ": " + message
	case code != "":
		return code
	default:
		return message
	}
}
