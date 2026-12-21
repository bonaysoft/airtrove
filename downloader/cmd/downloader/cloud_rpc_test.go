package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"

	"golang.org/x/time/rate"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

var cloudRequestSeq atomic.Int64

func cloudRPC(t *testing.T, service *fakeService, method string, params ...any) frame {
	t.Helper()
	id := fmt.Sprintf("tab-3/%d", cloudRequestSeq.Add(1))
	return cloudRPCWithID(t, service, id, method, params...)
}

func cloudRPCWithID(t *testing.T, service *fakeService, id any, method string, params ...any) frame {
	t.Helper()
	rawID, _ := json.Marshal(id)
	raw := make([]json.RawMessage, 0, len(params))
	for _, p := range params {
		b, _ := json.Marshal(p)
		raw = append(raw, b)
	}
	req := protocol.RpcRequest{Jsonrpc: "2.0", ID: rawID, Method: method, Params: raw}
	if data, _ := json.Marshal(req); protocol.Validate(protocol.CloudToNodeFrames, data) != nil {
		t.Fatalf("the request %s breaks the CloudToNode schema", data)
	}
	service.send(t, req)
	answer := service.frames.wait(t, fmt.Sprintf("the answer to %s %v", method, id), func(f frame) bool {
		got, _ := json.Marshal(f["id"])
		return f["jsonrpc"] == "2.0" && bytes.Equal(got, rawID) && (f["result"] != nil || f["error"] != nil)
	})
	if data, _ := json.Marshal(answer); protocol.Validate(protocol.NodeToCloudFrames, data) != nil {
		t.Fatalf("the answer %s breaks the NodeToCloud schema", data)
	}
	return answer
}

func result[T any](t *testing.T, f frame) T {
	t.Helper()
	var out T
	if f["error"] != nil {
		t.Fatalf("answer %v is an error, want a result", f)
	}
	raw, _ := json.Marshal(f["result"])
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode result %s: %v", raw, err)
	}
	return out
}

func rpcError(t *testing.T, f frame) protocol.RpcError {
	t.Helper()
	var out protocol.RpcError
	raw, _ := json.Marshal(f["error"])
	if f["error"] == nil || json.Unmarshal(raw, &out) != nil {
		t.Fatalf("answer %v is not an error", f)
	}
	return out
}

type hostedDownloads struct {
	service    *fakeService
	seed       loopbackSeeder
	torrentGID string
	httpGID    string
}

func startHostedDownloads(t *testing.T) hostedDownloads {
	t.Helper()
	seed := newLoopbackSeeder(t, 4<<20, 64<<10, 256<<10)
	torrentInst := newFakeInstance(t, &fakeTask{id: "dl-hosted-torrent", magnet: seed.magnet})
	httpInst := newFakeInstance(t, &fakeTask{id: "dl-hosted-http", content: bytes.Repeat([]byte("h"), 64<<10), holdUpload: true})
	service := newFakeService(t)
	startNode(t, service, nil)
	service.waitHello(t, 1)
	if joined := joinThroughService(t, service, torrentInst, "req-1", testJoinCode); !joined.flag("ok") {
		t.Fatalf("join.result = %v", joined)
	}
	service.send(t, protocol.JoinRequest{
		Type:         protocol.TypeJoinRequest,
		RequestID:    "req-2",
		AttachmentID: "att-2",
		InstanceURL:  httpInst.srv.URL,
		JoinURL:      httpInst.joinURL(),
		JoinCode:     testJoinCode,
	})
	if joined := service.frames.wait(t, "join.result req-2", func(f frame) bool {
		return f.str("type") == protocol.TypeJoinResult && f.str("requestId") == "req-2"
	}); !joined.flag("ok") {
		t.Fatalf("join.result = %v", joined)
	}
	startTask(t, service, torrentInst, "dl-hosted-torrent", false)
	httpInst.waitSession(t)
	service.send(t, protocol.TaskStart{Type: protocol.TypeTaskStart, AttachmentID: "att-2", DownloadID: "dl-hosted-http"})
	waitUntil(t, "the held upload starts", func() bool {
		return httpInst.state(func(i *fakeInstance) bool { return i.uploadStarted["dl-hosted-http"] })
	})
	torrentInst.frames.wait(t, "the torrent is under way", func(f frame) bool {
		return f.str("type") == protocol.TypeTaskProgress && f.str("downloadId") == "dl-hosted-torrent" && f.num("downloadedBytes") > 0
	})
	return hostedDownloads{service: service, seed: seed, torrentGID: aria2.GID("dl-hosted-torrent"), httpGID: aria2.GID("dl-hosted-http")}
}

func gids(statuses []map[string]any) []string {
	var out []string
	for _, s := range statuses {
		gid, _ := s["gid"].(string)
		out = append(out, gid)
	}
	return out
}

// [spec: downloads/hosted/cloud-reads-every-download]
func TestCloudReadsEveryDownloadAHostedNodeRuns(t *testing.T) {
	h := startHostedDownloads(t)
	service := h.service

	active := result[[]map[string]any](t, cloudRPC(t, service, "aria2.tellActive", []string{"gid", "status"}))
	if got := gids(active); len(got) != 2 || !strings.Contains(strings.Join(got, ","), h.torrentGID) || !strings.Contains(strings.Join(got, ","), h.httpGID) {
		t.Fatalf("tellActive gids = %v, want both instances' downloads %s and %s", got, h.torrentGID, h.httpGID)
	}

	var status protocol.Aria2Status
	waitUntil(t, "tellStatus names the torrent and its file", func() bool {
		status = result[protocol.Aria2Status](t, cloudRPC(t, service, "aria2.tellStatus", h.torrentGID))
		return status.Bittorrent != nil && status.Bittorrent.Info != nil && len(status.Files) == 1
	})
	if status.Gid != h.torrentGID || status.Status != aria2.StatusActive || status.Bittorrent.Info.Name != h.seed.name || !strings.HasSuffix(status.Files[0].Path, h.seed.name) {
		t.Fatalf("tellStatus = %+v, want the active torrent named %q with its file's path", status, h.seed.name)
	}

	var peers []protocol.Aria2Peer
	waitUntil(t, "getPeers lists the seeder", func() bool {
		peers = result[[]protocol.Aria2Peer](t, cloudRPC(t, service, "aria2.getPeers", h.torrentGID))
		return len(peers) > 0
	})
	if peers[0].IP != "127.0.0.1" || peers[0].Seeder != protocol.Aria2BoolTrue {
		t.Fatalf("getPeers = %+v, want the loopback seeder", peers)
	}

	stat := result[protocol.Aria2GlobalStat](t, cloudRPC(t, service, "aria2.getGlobalStat"))
	if stat.NumActive != "2" {
		t.Fatalf("getGlobalStat = %+v, want numActive 2 across both instances", stat)
	}

	missing := rpcError(t, cloudRPC(t, service, "aria2.tellStatus", "0123456789abcdef"))
	if missing.Code != 1 || missing.Message != "GID 0123456789abcdef is not found" {
		t.Fatalf("tellStatus of an unknown gid = %+v, want aria2's not-found error", missing)
	}

	calls := []map[string]any{
		{"methodName": "aria2.tellStatus", "params": []any{h.httpGID, []string{"gid"}}},
		{"methodName": "aria2.getVersion", "params": []any{}},
		{"methodName": "aria2.tellStatus", "params": []any{"0123456789abcdef"}},
	}
	multi := result[[]json.RawMessage](t, cloudRPC(t, service, "system.multicall", calls))
	if len(multi) != 3 || !strings.Contains(string(multi[0]), h.httpGID) || !strings.HasPrefix(string(multi[1]), "[{") || !strings.Contains(string(multi[2]), `"code":1`) {
		t.Fatalf("system.multicall = %s, want the status, the version and aria2's error for the unknown gid", multi)
	}

	numbered := cloudRPCWithID(t, service, 9007199254740991, "aria2.getVersion")
	if result[protocol.Aria2Version](t, numbered).Version == "" {
		t.Fatalf("getVersion under a numeric id = %v, want the version", numbered)
	}
}

// [spec: downloads/hosted/cloud-write-refused]
func TestHostedNodeRefusesAWriteTheCloudRelays(t *testing.T) {
	h := startHostedDownloads(t)
	service := h.service

	for _, call := range []struct {
		method string
		params []any
	}{
		{"aria2.pause", []any{h.torrentGID}},
		{"aria2.remove", []any{h.httpGID}},
		{"aria2.addUri", []any{[]string{"https://example.com/file"}}},
	} {
		refused := rpcError(t, cloudRPC(t, service, call.method, call.params...))
		if refused.Code != 1 || !strings.Contains(refused.Message, "refused") {
			t.Fatalf("%s = %+v, want it refused", call.method, refused)
		}
	}
	active := result[[]map[string]any](t, cloudRPC(t, service, "aria2.tellActive", []string{"gid"}))
	if len(active) != 2 {
		t.Fatalf("tellActive after the refused writes = %v, want both downloads still running", active)
	}
}

// [spec: downloads/hosted/cloud-told-of-finished-download]
func TestHostedNodeTellsTheCloudADownloadFinished(t *testing.T) {
	h := startHostedDownloads(t)
	notified := func(method string) func(frame) bool {
		return func(f frame) bool {
			params, _ := f["params"].([]any)
			if f.str("method") != method || f["id"] != nil || len(params) != 1 {
				return false
			}
			event, _ := params[0].(map[string]any)
			return event["gid"] == h.torrentGID
		}
	}
	h.service.frames.wait(t, "aria2.onDownloadStart for the torrent", notified(aria2.OnDownloadStart))
	h.seed.limiter.SetLimit(rate.Inf)
	h.service.frames.wait(t, "aria2.onDownloadComplete for the torrent", notified(aria2.OnDownloadComplete))
}
