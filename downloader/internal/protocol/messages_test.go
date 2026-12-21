package protocol

import (
	"encoding/json"
	"testing"
)

func TestResolveUploadBaseURL(t *testing.T) {
	got, err := ResolveUploadBaseURL(TaskAssign{
		DownloadID:    "dl-1",
		UploadBaseURL: "https://app.test/api/downloads/dl-1/uploads/",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != "https://app.test/api/downloads/dl-1/uploads" {
		t.Fatalf("got %q", got)
	}
	if _, err := ResolveUploadBaseURL(TaskAssign{DownloadID: "dl-2"}); err == nil {
		t.Fatal("expected a task without uploadBaseUrl to be rejected")
	}
}

func TestUploadSessionInstantUploadDetection(t *testing.T) {
	if !(UploadSession{Status: UploadStatusCompleted}).IsInstantUpload() {
		t.Fatal("expected completed session to count as instant upload")
	}
	if !(UploadSession{InstantUpload: true}).IsInstantUpload() {
		t.Fatal("expected instantUpload=true to count as instant upload")
	}
	if !(UploadSession{Skipped: true}).IsInstantUpload() {
		t.Fatal("expected skipped=true to count as instant upload")
	}
	if (UploadSession{Status: UploadStatusOpen}).IsInstantUpload() {
		t.Fatal("expected open session not to count as instant upload")
	}
}

func TestTaskAssignStrictJSONRoundTrip(t *testing.T) {
	raw := []byte(`{
		"type":"task.assign",
		"downloadId":"11111111-1111-7111-8111-111111111111",
		"storageId":"22222222-2222-7222-8222-222222222222",
		"uploadToken":"upl_abc",
		"manifestUrl":"https://app.test/api/downloads/11111111-1111-7111-8111-111111111111/manifest",
		"uploadBaseUrl":"https://app.test/api/downloads/11111111-1111-7111-8111-111111111111/uploads",
		"resource":{
			"sourceType":"magnet",
			"uri":"magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
			"title":"Fight Club (1999)"
		},
		"issuedAt":1700000000000
	}`)
	frame, err := Decode(InstanceToNodeFrames, raw)
	if err != nil || frame.Type != TypeTaskAssign {
		t.Fatalf("Decode = (%+v, %v)", frame, err)
	}
	var assign TaskAssign
	if err := json.Unmarshal(raw, &assign); err != nil {
		t.Fatalf("unmarshal TaskAssign: %v", err)
	}
	if assign.ManifestURL != "https://app.test/api/downloads/11111111-1111-7111-8111-111111111111/manifest" ||
		assign.Resource.Title != "Fight Club (1999)" {
		t.Fatalf("unexpected task.assign: %+v", assign)
	}
}

// [spec: downloads/tasks/progress/zero-speed-stored]
func TestTaskProgressSerializesZeroSpeed(t *testing.T) {
	raw, err := json.Marshal(TaskProgress{
		Type:             TypeTaskProgress,
		DownloadID:       "dl-1",
		Stage:            StageDownloading,
		DownloadBps:      0,
		StorageUploadBps: 0,
	})
	if err != nil {
		t.Fatalf("marshal TaskProgress: %v", err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatalf("unmarshal TaskProgress JSON: %v", err)
	}
	for _, name := range []string{"downloadBps", "storageUploadBps"} {
		value, ok := fields[name]
		if !ok {
			t.Fatalf("expected %q to be sent when zero, got JSON %s", name, raw)
		}
		if n, ok := value.(float64); !ok || n != 0 {
			t.Fatalf("%q = %v, want 0", name, value)
		}
	}
}

// [spec: cloud-drives/uploads]
func TestHeldBytesCountsEachValidPartOnce(t *testing.T) {
	session := UploadSession{TotalBytes: 10, PartSizeBytes: 4, PartCount: 3, UploadedParts: []CompletedPart{{PartNumber: -1}, {PartNumber: 0}, {PartNumber: 1}, {PartNumber: 3}, {PartNumber: 3}, {PartNumber: 4}}}
	if got := session.HeldBytes(); got != 6 {
		t.Fatalf("got %d, want first and last piece", got)
	}
	session.PartCount = 2
	if got := session.HeldBytes(); got != 4 {
		t.Fatalf("counted a piece outside the session: %d", got)
	}
	session.PartSizeBytes = 0
	if got := session.HeldBytes(); got != 0 {
		t.Fatalf("counted an invalid session: %d", got)
	}
	session.Status = UploadStatusCompleted
	if got := session.HeldBytes(); got != 10 {
		t.Fatalf("did not count an instant hit: %d", got)
	}
}

// [spec: downloads/nodes/version-and-commit-shown]
func TestHelloFramesAcceptAnAgentCommitOrOmitItForOlderNodes(t *testing.T) {
	for _, tc := range []struct {
		name       string
		raw        string
		wantCommit string
	}{
		{"worker hello with commit", `{"type":"worker.hello","agentVersion":"1.2.0","agentCommit":"abc1234"}`, "abc1234"},
		{"worker hello without commit", `{"type":"worker.hello","agentVersion":"0.8.7"}`, ""},
	} {
		if err := Validate(NodeToInstanceFrames, []byte(tc.raw)); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		var hello WorkerHello
		if err := json.Unmarshal([]byte(tc.raw), &hello); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if hello.AgentCommit != tc.wantCommit {
			t.Fatalf("%s: agentCommit = %q, want %q", tc.name, hello.AgentCommit, tc.wantCommit)
		}
	}
	if err := Validate(NodeToInstanceFrames, []byte(`{"type":"worker.hello","agentVersion":"1.2.0","agentCommit":123}`)); err == nil {
		t.Fatal("a non-string agentCommit was accepted")
	}

	for _, tc := range []struct {
		name       string
		commit     string
		wantCommit string
	}{
		{"node hello with commit", "abc1234", "abc1234"},
		{"node hello without commit", "", ""},
	} {
		hello := NodeHello{
			Type:              TypeNodeHello,
			NodeKeyThumbprint: "thumb-1",
			AgentVersion:      "1.2.0",
			Platform:          "linux/amd64",
			Attachments:       []CloudAttachment{},
			ActiveTasks:       []CloudActiveTask{},
		}
		hello.AgentCommit = tc.commit
		raw, err := json.Marshal(hello)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if err := Validate(NodeToCloudFrames, raw); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		var decoded NodeHello
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if decoded.AgentCommit != tc.wantCommit {
			t.Fatalf("%s: agentCommit = %q, want %q", tc.name, decoded.AgentCommit, tc.wantCommit)
		}
	}
}
