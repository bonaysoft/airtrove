package aria2

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

type fixedSource struct {
	downloads []Download
	stopped   int
	disk      *Disk
	limit     int
}

func (f fixedSource) Downloads() []Download { return f.downloads }
func (f fixedSource) StoppedTotal() int     { return f.stopped }
func (f fixedSource) DownloadDir() string   { return "/downloads" }
func (f fixedSource) MaxConcurrentTasks() int {
	return f.limit
}
func (f fixedSource) Disk() (Disk, bool) {
	if f.disk == nil {
		return Disk{}, false
	}
	return *f.disk, true
}

func httpDownload() Download {
	return Download{
		ID:              "dl-http",
		Status:          StatusActive,
		Dir:             "/downloads",
		TotalLength:     34896138,
		CompletedLength: 901120,
		DownloadSpeed:   15158,
		Detail: &engine.Detail{
			PieceLength: 1048576,
			Pieces:      make([]bool, 34),
			Connections: 1,
			Files: []engine.FileDetail{{
				Path:      "/downloads/file",
				Length:    34896138,
				Completed: 34896138,
				URIs:      []string{"http://example.org/file"},
			}},
			Servers: []engine.ServerDetail{{URI: "http://example.org/file", DownloadSpeed: 15158}},
		},
	}
}

var manualPeerID = [20]byte{'a', 'r', 'i', 'a', '2', '/', '1', '.', '1', '0', '.', '5', '-', 0x87, '*', 0xED, 'z', '/', 0xF7, 0xE6}

func torrentDownload() Download {
	return Download{
		ID:              "dl-torrent",
		Status:          StatusActive,
		Dir:             "/downloads",
		TotalLength:     2 * 1048576,
		CompletedLength: 1048576,
		DownloadSpeed:   10602,
		Detail: &engine.Detail{
			InfoHash:    "0123456789abcdef0123456789abcdef01234567",
			Name:        "Film",
			PieceLength: 1048576,
			Pieces:      []bool{true, false},
			Seeders:     1,
			Connections: 2,
			Files: []engine.FileDetail{
				{Path: "/downloads/Film/a.mkv", Length: 1048576, Completed: 1048576},
				{Path: "/downloads/Film/b.srt", Length: 1048576, Completed: 0},
			},
			Peers: []engine.PeerDetail{
				{PeerID: manualPeerID, IP: "10.0.0.9", Port: 6881, PiecesHeld: 2, DownloadSpeed: 10602},
				{PeerID: manualPeerID, IP: "10.0.0.30", Port: 6881, PiecesHeld: 1, UploadSpeed: 6890},
			},
		},
	}
}

func call(t *testing.T, s *Server, method string, params ...any) string {
	t.Helper()
	var raw []json.RawMessage
	for _, p := range params {
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		raw = append(raw, data)
	}
	result, rpcErr := s.Call(method, raw)
	if rpcErr != nil {
		t.Fatalf("%s: %s", method, rpcErr.Message)
	}
	out, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func assertJSON(t *testing.T, got, want string) {
	t.Helper()
	var g, w any
	if err := json.Unmarshal([]byte(got), &g); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(want), &w); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(g, w) {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestTellStatusAnswersInAria2sShape(t *testing.T) {
	d := httpDownload()
	s := &Server{Source: fixedSource{downloads: []Download{d}}}
	gid := GID(d.ID)
	want := `{"bitfield":"0000000000","completedLength":"901120","connections":"1","dir":"/downloads","downloadSpeed":"15158",
		"files":[{"index":"1","length":"34896138","completedLength":"34896138","path":"/downloads/file","selected":"true",
		"uris":[{"status":"used","uri":"http://example.org/file"}]}],
		"gid":"` + gid + `","numPieces":"34","pieceLength":"1048576","status":"active","totalLength":"34896138",
		"uploadLength":"0","uploadSpeed":"0"}`
	assertJSON(t, call(t, s, "aria2.tellStatus", gid), want)
	assertJSON(t, call(t, s, "aria2.tellStatus", "token:secret", gid, []string{"gid", "totalLength", "completedLength"}),
		`{"gid":"`+gid+`","totalLength":"34896138","completedLength":"901120"}`)
}

func TestTellStatusDescribesATorrent(t *testing.T) {
	d := torrentDownload()
	s := &Server{Source: fixedSource{downloads: []Download{d}}}
	got := call(t, s, "aria2.tellStatus", GID(d.ID), []string{"bitfield", "numSeeders", "seeder", "connections", "infoHash", "bittorrent", "uploadSpeed"})
	assertJSON(t, got, `{"bitfield":"80","numSeeders":"1","seeder":"false","connections":"2",
		"infoHash":"0123456789abcdef0123456789abcdef01234567","uploadSpeed":"6890",
		"bittorrent":{"info":{"name":"Film"},"mode":"multi"}}`)
}

func TestGetFilesAnswersInAria2sShape(t *testing.T) {
	d := httpDownload()
	s := &Server{Source: fixedSource{downloads: []Download{d}}}
	assertJSON(t, call(t, s, "aria2.getFiles", GID(d.ID)), `[{"index":"1","length":"34896138","completedLength":"34896138",
		"path":"/downloads/file","selected":"true","uris":[{"status":"used","uri":"http://example.org/file"}]}]`)
	assertJSON(t, call(t, s, "aria2.getUris", GID(d.ID)), `[{"status":"used","uri":"http://example.org/file"}]`)
	assertJSON(t, call(t, s, "aria2.getServers", GID(d.ID)), `[{"index":"1","servers":[{"uri":"http://example.org/file",
		"currentUri":"http://example.org/file","downloadSpeed":"15158"}]}]`)
}

func TestGetPeersAnswersInAria2sShape(t *testing.T) {
	d := torrentDownload()
	s := &Server{Source: fixedSource{downloads: []Download{d}}}
	assertJSON(t, call(t, s, "aria2.getPeers", GID(d.ID)), `[
		{"bitfield":"c0","downloadSpeed":"10602","ip":"10.0.0.9","peerId":"aria2%2F1%2E10%2E5%2D%87%2A%EDz%2F%F7%E6",
		 "port":"6881","seeder":"true","uploadSpeed":"0"},
		{"bitfield":"80","downloadSpeed":"0","ip":"10.0.0.30","peerId":"aria2%2F1%2E10%2E5%2D%87%2A%EDz%2F%F7%E6",
		 "port":"6881","seeder":"false","uploadSpeed":"6890"}]`)
}

func TestGetGlobalStatAnswersInAria2sShape(t *testing.T) {
	waiting := httpDownload()
	waiting.ID, waiting.Status = "dl-waiting", StatusWaiting
	stopped := httpDownload()
	stopped.ID, stopped.Status = "dl-done", StatusComplete
	s := &Server{Source: fixedSource{downloads: []Download{httpDownload(), torrentDownload(), waiting, stopped}, stopped: 3}}
	assertJSON(t, call(t, s, "aria2.getGlobalStat"), `{"downloadSpeed":"25760","numActive":"2","numStopped":"1",
		"numStoppedTotal":"3","numWaiting":"1","uploadSpeed":"6890","airtrove.maxConcurrentTasks":"0"}`)
}

func TestGetGlobalStatAddsTheNodesDiskAndConcurrency(t *testing.T) {
	s := &Server{Source: fixedSource{disk: &Disk{Free: 1 << 30, Total: 4 << 30}, limit: 3}}
	assertJSON(t, call(t, s, "aria2.getGlobalStat"), `{"downloadSpeed":"0","numActive":"0","numStopped":"0",
		"numStoppedTotal":"0","numWaiting":"0","uploadSpeed":"0","airtrove.diskFree":"1073741824",
		"airtrove.diskTotal":"4294967296","airtrove.maxConcurrentTasks":"3"}`)
}

func TestTellListsPageLikeAria2(t *testing.T) {
	var downloads []Download
	for _, id := range []string{"a", "b", "c"} {
		downloads = append(downloads, Download{ID: id, Status: StatusComplete})
	}
	downloads = append(downloads, Download{ID: "w", Status: StatusPaused}, Download{ID: "x", Status: StatusActive})
	s := &Server{Source: fixedSource{downloads: downloads}}
	gids := func(raw string) []string {
		var list []map[string]string
		_ = json.Unmarshal([]byte(raw), &list)
		var out []string
		for _, item := range list {
			out = append(out, item["gid"])
		}
		return out
	}
	if got := gids(call(t, s, "aria2.tellStopped", 1, 5, []string{"gid"})); !reflect.DeepEqual(got, []string{GID("b"), GID("c")}) {
		t.Fatalf("tellStopped(1, 5) = %v", got)
	}
	if got := gids(call(t, s, "aria2.tellStopped", -1, 2, []string{"gid"})); !reflect.DeepEqual(got, []string{GID("c"), GID("b")}) {
		t.Fatalf("tellStopped(-1, 2) = %v", got)
	}
	if got := gids(call(t, s, "aria2.tellWaiting", 0, 10, []string{"gid"})); !reflect.DeepEqual(got, []string{GID("w")}) {
		t.Fatalf("tellWaiting = %v", got)
	}
	if got := gids(call(t, s, "aria2.tellActive", []string{"gid"})); !reflect.DeepEqual(got, []string{GID("x")}) {
		t.Fatalf("tellActive = %v", got)
	}
}

func TestMulticallAnswersEachCall(t *testing.T) {
	d := httpDownload()
	s := &Server{Source: fixedSource{downloads: []Download{d}}, Version: "1.2.0", SessionID: "s1"}
	got := call(t, s, "system.multicall", []map[string]any{
		{"methodName": "aria2.tellStatus", "params": []any{GID(d.ID), []string{"status"}}},
		{"methodName": "aria2.getVersion"},
		{"methodName": "aria2.getSessionInfo"},
		{"methodName": "aria2.tellStatus", "params": []any{"0000000000000000"}},
		{"methodName": "aria2.pause", "params": []any{GID(d.ID)}},
	})
	assertJSON(t, got, `[[{"status":"active"}],[{"version":"1.2.0","enabledFeatures":["BitTorrent","HTTPS"]}],
		[{"sessionId":"s1"}],{"code":1,"message":"GID 0000000000000000 is not found"},
		{"code":1,"message":"aria2.pause is refused: a download on this node is started, paused and removed only by its instance"}]`)
}

// [spec: downloads/hash-cache/torrents/torrent-needs-check]
func TestPieceHashesAreToldForTheAskedPieces(t *testing.T) {
	d := torrentDownload()
	d.Detail.PieceHashes = append(bytes.Repeat([]byte{0xab}, 20), bytes.Repeat([]byte{0x01}, 20)...)
	web := httpDownload()
	s := &Server{Source: fixedSource{downloads: []Download{d, web}}}
	first, second := strings.Repeat("ab", 20), strings.Repeat("01", 20)
	assertJSON(t, call(t, s, "airtrove.getPieceHashes", GID(d.ID), []int{1, 0}), `["`+second+`","`+first+`"]`)
	for _, params := range [][]any{{GID(d.ID), []int{2}}, {GID(d.ID), []int{-1}}, {GID(web.ID), []int{0}}, {"0000000000000000", []int{0}}, {GID(d.ID), "all"}} {
		raw := make([]json.RawMessage, 0, len(params))
		for _, param := range params {
			encoded, _ := json.Marshal(param)
			raw = append(raw, encoded)
		}
		if got, err := s.Call("airtrove.getPieceHashes", raw); err == nil {
			t.Fatalf("%v answered %v", params, got)
		}
	}
}

func TestListsItsMethodsAndNotifications(t *testing.T) {
	s := &Server{Source: fixedSource{}}
	methods := call(t, s, "system.listMethods")
	for _, m := range []string{"aria2.tellStatus", "aria2.getPeers", "airtrove.getPieceHashes", "system.multicall", "aria2.addUri"} {
		if !strings.Contains(methods, `"`+m+`"`) {
			t.Fatalf("listMethods lacks %s: %s", m, methods)
		}
	}
	assertJSON(t, call(t, s, "system.listNotifications"), `["aria2.onDownloadStart","aria2.onDownloadPause",
		"aria2.onDownloadStop","aria2.onDownloadComplete","aria2.onDownloadError","aria2.onBtDownloadComplete"]`)
}

func TestRefusesWritesAndUnknownMethods(t *testing.T) {
	s := &Server{Source: fixedSource{downloads: []Download{httpDownload()}}}
	for _, method := range writeMethods {
		if _, err := s.Call(method, nil); err == nil || err.Code != 1 || !strings.Contains(err.Message, "refused") {
			t.Fatalf("%s answered %+v", method, err)
		}
	}
	if _, err := s.Call("aria2.frobnicate", nil); err == nil || err.Message != "No such method: aria2.frobnicate" {
		t.Fatalf("an unknown method answered %+v", err)
	}
}

func TestRespondKeepsTheRequestID(t *testing.T) {
	s := &Server{Source: fixedSource{}}
	ok, _ := json.Marshal(s.Respond(protocol.RpcRequest{Jsonrpc: "2.0", ID: json.RawMessage(`"q1"`), Method: "aria2.getGlobalStat"}))
	if err := protocol.Validate(protocol.NodeToInstanceFrames, ok); err != nil || !strings.Contains(string(ok), `"id":"q1"`) {
		t.Fatalf("result %s: %v", ok, err)
	}
	refused, _ := json.Marshal(s.Respond(protocol.RpcRequest{Jsonrpc: "2.0", ID: json.RawMessage(`7`), Method: "aria2.remove"}))
	if err := protocol.Validate(protocol.NodeToInstanceFrames, refused); err != nil || !strings.Contains(string(refused), `"id":7`) || !strings.Contains(string(refused), `"error"`) {
		t.Fatalf("error %s: %v", refused, err)
	}
}

func TestGIDIsStableSixteenHexDigits(t *testing.T) {
	gid := GID("0192f3a4-0000-7000-8000-000000000001")
	if gid != "bd58049c015e70db" {
		t.Fatalf("gid %q", gid)
	}
	if gid == GID("0192f3a4-0000-7000-8000-000000000002") {
		t.Fatal("two downloads share a gid")
	}
}
