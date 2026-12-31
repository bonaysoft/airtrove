package runner

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

func probeError(req protocol.RpcRequest, timeout bool) protocol.RpcErrorResponse {
	failure := protocol.RpcError{Code: -32000, Message: "Upload test failed"}
	if timeout {
		failure = protocol.RpcError{Code: -32001, Message: "Upload test timed out"}
	}
	return protocol.RpcErrorResponse{Jsonrpc: "2.0", ID: req.ID, Error: failure}
}

func allowedProbeTarget(raw string, target *url.URL) bool {
	if target.User != nil || target.Host == "" || (target.Scheme != "https" && target.Scheme != "http") {
		return false
	}
	if instance, err := url.Parse(raw); err == nil && instance.Scheme == target.Scheme && strings.EqualFold(instance.Host, target.Host) && strings.HasPrefix(target.Path, "/api/upload-test-parts/") && !strings.Contains(target.Path, "..") {
		return true
	}
	if target.Scheme != "https" || target.Port() != "" {
		return false
	}
	host := strings.ToLower(target.Hostname())
	for _, suffix := range []string{".aliyundrive.net", ".aliyuncs.com", ".aliyundrive.com", ".alipan.com", ".pds.quark.cn", ".pds.uc.cn"} {
		if _, subdomain := strings.CutSuffix(host, suffix); subdomain || host == suffix[1:] {
			return true
		}
	}
	return false
}

// [spec: upload-lines/measure]
func (r *Runner) testUpload(ctx context.Context, req protocol.RpcRequest) any {
	var test protocol.UploadTest
	if len(req.Params) != 1 || json.Unmarshal(req.Params[0], &test) != nil || test.Size < 1 || test.Size > 4<<20 || len(test.Seed) != 64 {
		return probeError(req, false)
	}
	seed, err := hex.DecodeString(test.Seed)
	if err != nil {
		return probeError(req, false)
	}
	payload := bytes.Repeat(seed, (test.Size+31)/32)[:test.Size]
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	put, err := http.NewRequestWithContext(ctx, http.MethodPut, test.URL, bytes.NewReader(payload))
	if err != nil || !allowedProbeTarget(r.cfg.InstanceURL, put.URL) {
		return probeError(req, false)
	}
	put.GetBody = nil
	for name, value := range test.Headers {
		put.Header.Set(name, value)
	}
	client := *r.cfg.HTTPClient
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	start := time.Now()
	resp, err := client.Do(put)
	if err != nil {
		return probeError(req, errors.Is(err, context.DeadlineExceeded))
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusNoContent {
		return probeError(req, false)
	}
	if n, err := io.Copy(io.Discard, io.LimitReader(resp.Body, 8193)); err != nil || n > 8192 {
		return probeError(req, errors.Is(err, context.DeadlineExceeded))
	}
	var colo *string
	if v := resp.Header.Get("X-Airtrove-Colo"); v != "" {
		colo = &v
	}
	return protocol.RpcResult{Jsonrpc: "2.0", ID: req.ID, Result: map[string]any{"elapsedMs": max(1, time.Since(start).Milliseconds()), "colo": colo}}
}
