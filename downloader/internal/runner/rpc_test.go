package runner

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

var errNoPeers = errors.New("no peers")

func blockingEngine() fakeEngine {
	return newFakeEngine(func(ctx context.Context, _ engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error) {
		cb.OnProgress(engine.Progress{DownloadedBytes: 5, TotalBytes: 10, DownloadBps: 7})
		<-ctx.Done()
		return nil, ctx.Err()
	})
}

func rpc(id, method string, params ...any) protocol.RpcRequest {
	req := protocol.RpcRequest{Jsonrpc: "2.0", ID: json.RawMessage(`"` + id + `"`), Method: method}
	for _, p := range params {
		raw, _ := json.Marshal(p)
		req.Params = append(req.Params, raw)
	}
	return req
}

func answerTo(t *testing.T, sender *recordingSender, id string) string {
	t.Helper()
	found := sender.waitSent(t, "the answer to "+id, func(msg any) bool {
		raw, _ := json.Marshal(msg)
		return strings.Contains(string(raw), `"id":"`+id+`"`)
	})
	raw, _ := json.Marshal(found)
	if err := protocol.Validate(protocol.NodeToInstanceFrames, raw); err != nil {
		t.Fatalf("the answer breaks the channel schema: %v", err)
	}
	return string(raw)
}

func running(t *testing.T, r *Runner, downloadID string) {
	t.Helper()
	sender := r.sender.(*recordingSender)
	sender.waitSent(t, "the start of "+downloadID, func(msg any) bool {
		n, ok := msg.(protocol.RpcNotification)
		return ok && n.Method == aria2.OnDownloadStart && n.Params[0].Gid == aria2.GID(downloadID)
	})
}

// [spec: downloads/nodes/rpc-answers-own-instance-only]
func TestANodeAnswersOnAnInstancesChannelOnlyForItsDownloads(t *testing.T) {
	eng := blockingEngine()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	first, second := &recordingSender{}, &recordingSender{}
	a := New(Config{DownloadDir: t.TempDir(), Scope: "instance-a"}, eng, &fakeUploader{})
	b := New(Config{DownloadDir: t.TempDir(), Scope: "instance-b"}, eng, &fakeUploader{})
	a.SetSender(first)
	b.SetSender(second)
	a.OnTaskAssign(ctx, assignOf("dl-a"))
	b.OnTaskAssign(ctx, assignOf("dl-b"))
	running(t, a, "dl-a")
	running(t, b, "dl-b")

	a.OnRPCRequest(ctx, rpc("q1", "aria2.tellActive", []string{"gid"}))
	if got := answerTo(t, first, "q1"); !strings.Contains(got, `"result":[{"gid":"`+aria2.GID("dl-a")+`"}]`) {
		t.Fatalf("instance A's channel listed %s", got)
	}
	a.OnRPCRequest(ctx, rpc("q2", "aria2.tellStatus", aria2.GID("dl-b")))
	if got := answerTo(t, first, "q2"); !strings.Contains(got, `"error":{"code":1,"message":"GID `+aria2.GID("dl-b")+` is not found"}`) {
		t.Fatalf("instance A's channel answered for instance B's download: %s", got)
	}
	b.OnRPCRequest(ctx, rpc("q3", "aria2.getGlobalStat"))
	if got := answerTo(t, second, "q3"); !strings.Contains(got, `"numActive":"1"`) {
		t.Fatalf("instance B's channel counted %s", got)
	}
}

// [spec: downloads/nodes/rpc-refuses-writes]
func TestANodeRefusesAria2WriteMethods(t *testing.T) {
	eng := blockingEngine()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sender := &recordingSender{}
	r := New(Config{DownloadDir: t.TempDir()}, eng, &fakeUploader{})
	r.SetSender(sender)
	r.OnTaskAssign(ctx, assignOf("dl-1"))
	running(t, r, "dl-1")

	gid := aria2.GID("dl-1")
	for _, call := range []protocol.RpcRequest{
		rpc("w1", "aria2.pause", gid),
		rpc("w2", "aria2.remove", gid),
		rpc("w3", "aria2.addUri", []string{"http://example.org/file"}),
		rpc("w4", "aria2.changeOption", gid, map[string]string{"max-download-limit": "1"}),
		rpc("w5", "aria2.shutdown"),
	} {
		r.OnRPCRequest(ctx, call)
		got := answerTo(t, sender, strings.Trim(string(call.ID), `"`))
		if !strings.Contains(got, `"error":{"code":1,"message":"`+call.Method+` is refused`) {
			t.Fatalf("%s answered %s", call.Method, got)
		}
	}
	r.OnRPCRequest(ctx, rpc("s1", "aria2.tellStatus", gid, []string{"status", "completedLength", "downloadSpeed"}))
	if got := answerTo(t, sender, "s1"); !strings.Contains(got, `"result":{"completedLength":"5","downloadSpeed":"7","status":"active"}`) {
		t.Fatalf("the download changed after refused writes: %s", got)
	}
}

func TestANodeAnnouncesAria2Notifications(t *testing.T) {
	eng := newPausableEngine()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sender := &recordingSender{}
	up := &fakeUploader{res: &uploader.UploadResult{UploadID: "up-1"}}
	r := New(Config{DownloadDir: t.TempDir()}, eng, up)
	r.SetSender(sender)
	notified := func(method, downloadID string) func(any) bool {
		return func(msg any) bool {
			n, ok := msg.(protocol.RpcNotification)
			return ok && n.Method == method && n.Params[0].Gid == aria2.GID(downloadID)
		}
	}

	r.OnTaskAssign(ctx, assignOf("dl-1"))
	sender.waitSent(t, "onDownloadStart", notified(aria2.OnDownloadStart, "dl-1"))
	eng.waitStarted(t, "first")
	r.OnTaskPause(ctx, protocol.TaskControl{Type: protocol.TypeTaskPause, DownloadID: "dl-1"})
	sender.waitSent(t, "onDownloadPause", notified(aria2.OnDownloadPause, "dl-1"))
	r.OnTaskAssign(ctx, assignOf("dl-1"))
	sender.waitSent(t, "onBtDownloadComplete", notified(aria2.OnBtDownloadComplete, "dl-1"))
	sender.waitSent(t, "onDownloadComplete", notified(aria2.OnDownloadComplete, "dl-1"))

	r.OnRPCRequest(ctx, rpc("q1", "aria2.tellStopped", 0, 10, []string{"gid", "status", "completedLength"}))
	if got := answerTo(t, sender, "q1"); !strings.Contains(got, `"result":[{"completedLength":"22","gid":"`+aria2.GID("dl-1")+`","status":"complete"}]`) {
		t.Fatalf("tellStopped answered %s", got)
	}
	for _, msg := range sender.sent() {
		raw, _ := json.Marshal(msg)
		if err := protocol.Validate(protocol.NodeToInstanceFrames, raw); err != nil {
			t.Fatalf("the node sent %s, which breaks the channel schema: %v", raw, err)
		}
	}
}

func TestAFailedDownloadIsAnErrorAndACanceledOneIsRemoved(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	failing := newFakeEngine(func(context.Context, engine.DownloadRequest, engine.Callbacks) (*engine.DownloadResult, error) {
		return nil, errNoPeers
	})
	sender := &recordingSender{}
	r := New(Config{DownloadDir: t.TempDir()}, failing, &fakeUploader{})
	r.SetSender(sender)
	r.OnTaskAssign(ctx, assignOf("dl-fail"))
	sender.waitSent(t, "onDownloadError", func(msg any) bool {
		n, ok := msg.(protocol.RpcNotification)
		return ok && n.Method == aria2.OnDownloadError
	})

	blocking := blockingEngine()
	other := &recordingSender{}
	s := New(Config{DownloadDir: t.TempDir()}, blocking, &fakeUploader{})
	s.SetSender(other)
	s.OnTaskAssign(ctx, assignOf("dl-cancel"))
	running(t, s, "dl-cancel")
	s.OnTaskCancel(ctx, protocol.TaskControl{Type: protocol.TypeTaskCancel, DownloadID: "dl-cancel"})
	other.waitSent(t, "onDownloadStop", func(msg any) bool {
		n, ok := msg.(protocol.RpcNotification)
		return ok && n.Method == aria2.OnDownloadStop
	})

	r.OnRPCRequest(ctx, rpc("e1", "aria2.tellStatus", aria2.GID("dl-fail"), []string{"status", "errorCode", "errorMessage"}))
	if got := answerTo(t, sender, "e1"); !strings.Contains(got, `"status":"error"`) || !strings.Contains(got, `"errorCode":"1"`) || !strings.Contains(got, "no peers") {
		t.Fatalf("a failed download answered %s", got)
	}
	s.OnRPCRequest(ctx, rpc("e2", "aria2.tellStatus", aria2.GID("dl-cancel"), []string{"status"}))
	if got := answerTo(t, other, "e2"); !strings.Contains(got, `"result":{"status":"removed"}`) {
		t.Fatalf("a canceled download answered %s", got)
	}
}

func TestRunnerReportsItsDiskAndConcurrencyInTheGlobalStat(t *testing.T) {
	dir := t.TempDir()
	sender := &recordingSender{}
	r := New(Config{DownloadDir: dir, Gate: NewGate(3)}, newPausableEngine(), &fakeUploader{})
	r.SetSender(sender)

	disk, ok := r.Disk()
	if !ok || disk.Total <= 0 || disk.Free <= 0 || disk.Free > disk.Total {
		t.Fatalf("Disk() = %+v, %v, want the disk of %s", disk, ok, dir)
	}
	if got := r.MaxConcurrentTasks(); got != 3 {
		t.Fatalf("MaxConcurrentTasks() = %d, want 3", got)
	}
	r.OnRPCRequest(context.Background(), rpc("g1", "aria2.getGlobalStat"))
	var answer struct {
		Result map[string]string `json:"result"`
	}
	if err := json.Unmarshal([]byte(answerTo(t, sender, "g1")), &answer); err != nil {
		t.Fatal(err)
	}
	if answer.Result["airtrove.maxConcurrentTasks"] != "3" || answer.Result["airtrove.diskTotal"] == "" || answer.Result["airtrove.diskFree"] == "" {
		t.Fatalf("getGlobalStat answered %v", answer.Result)
	}

	unlimited := New(Config{DownloadDir: filepath.Join(dir, "missing")}, newPausableEngine(), &fakeUploader{})
	if _, ok := unlimited.Disk(); ok {
		t.Fatal("Disk() read a directory that does not exist")
	}
	if got := unlimited.MaxConcurrentTasks(); got != 0 {
		t.Fatalf("MaxConcurrentTasks() without a gate = %d, want 0", got)
	}
}
