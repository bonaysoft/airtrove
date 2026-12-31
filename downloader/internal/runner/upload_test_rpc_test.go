package runner

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

func TestUploadProbe(t *testing.T) {
	seed := strings.Repeat("ab", 32)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, err := io.ReadAll(r.Body)
		if err != nil || !bytes.Equal(payload, bytes.Repeat([]byte{0xab}, 67)) || r.Method != "PUT" || r.ContentLength != 67 || r.Header.Get("Authorization") != "Bearer part" {
			t.Error("unexpected upload")
		}
		if r.URL.Path == "/api/upload-test-parts/redirect" {
			http.Redirect(w, r, "/wrong", http.StatusTemporaryRedirect)
			return
		}
		w.Header().Set("X-Airtrove-Colo", "HKG")
	}))
	defer server.Close()
	r := New(Config{InstanceURL: server.URL}, blockingEngine(), &fakeUploader{})
	sender := &recordingSender{}
	r.SetSender(sender)
	input := protocol.UploadTest{URL: server.URL + "/api/upload-test-parts/id", Size: 67, Seed: seed, Headers: protocol.UploadTestHeaders{"Authorization": "Bearer part"}}
	r.OnRPCRequest(t.Context(), rpc("ok", "airtrove.testUpload", input))
	if answer := answerTo(t, sender, "ok"); !strings.Contains(answer, `"colo":"HKG"`) || !strings.Contains(answer, `"elapsedMs":`) {
		t.Fatalf("probe failed %s", answer)
	}
	input.URL = server.URL + "/api/upload-test-parts/redirect"
	r.OnRPCRequest(t.Context(), rpc("redirect", "airtrove.testUpload", input))
	if answer := answerTo(t, sender, "redirect"); !strings.Contains(answer, `"error"`) || strings.Contains(answer, server.URL) {
		t.Fatalf("unsafe redirect answer %s", answer)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 0)
	defer cancel()
	if reply, ok := r.testUpload(ctx, rpc("timeout", "airtrove.testUpload", input)).(protocol.RpcErrorResponse); !ok || reply.Error.Code != -32001 {
		t.Fatalf("unexpected timeout response %v", reply)
	}
	for _, bad := range []protocol.UploadTest{
		{URL: "https://wrong.invalid/part", Seed: seed, Size: 1},
		{URL: server.URL + "/api/upload-test-parts/id", Seed: seed, Size: 4<<20 + 1},
		{URL: server.URL + "/api/upload-test-parts/id", Seed: "no", Size: 10},
	} {
		if _, ok := r.testUpload(t.Context(), rpc("bad", "airtrove.testUpload", bad)).(protocol.RpcErrorResponse); !ok {
			t.Fatal("accepted unsafe input")
		}
	}
}

func TestProbeTarget(t *testing.T) {
	for raw, want := range map[string]bool{
		"https://cn-beijing-data.aliyundrive.net/part":   true,
		"https://ul-sz.pds.uc.cn/part":                   true,
		"https://pds.quark.cn/part":                      true,
		"https://unrelated.invalid/part":                 false,
		"https://pds.uc.cn.example.com/part":             false,
		"http://ul-sz.pds.uc.cn/part":                    false,
		"https://instance.test/api/upload-test-parts/id": true,
		"https://instance.test/api/other":                false,
	} {
		target, err := url.Parse(raw)
		if err != nil || allowedProbeTarget("https://instance.test", target) != want {
			t.Errorf("unexpected probe permission for %s", raw)
		}
	}
}
