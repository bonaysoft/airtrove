package engine

import (
	"net"
	"path/filepath"
	"strconv"
	"sync"

	"github.com/anacrolix/torrent"
)

type Detail struct {
	InfoHash    string
	Name        string
	PieceLength int64
	Pieces      []bool
	PieceHashes []byte
	Files       []FileDetail
	Peers       []PeerDetail
	Seeders     int
	Connections int
	UploadBytes int64
	Servers     []ServerDetail
}

type FileDetail struct {
	Path      string
	Length    int64
	Completed int64
	URIs      []string
}

type PeerDetail struct {
	PeerID        [20]byte
	IP            string
	Port          int
	PiecesHeld    int
	DownloadSpeed int64
	UploadSpeed   int64
}

type ServerDetail struct {
	URI           string
	DownloadSpeed int64
}

func (r *Router) Detail(sourceType, downloadID string) (Detail, bool) {
	eng, err := r.engineFor(sourceType)
	if err != nil {
		return Detail{}, false
	}
	return eng.Detail(downloadID)
}

func (e *TorrentEngine) Detail(downloadID string) (Detail, bool) {
	e.mu.Lock()
	held := e.tasks[downloadID]
	e.mu.Unlock()
	if held == nil {
		return Detail{}, false
	}
	return torrentDetail(held.torrent, held.dir), true
}

func torrentDetail(t *torrent.Torrent, dir string) Detail {
	stats := t.Stats()
	out := Detail{
		InfoHash:    t.InfoHash().HexString(),
		Name:        t.Name(),
		Seeders:     stats.ConnectedSeeders,
		Connections: stats.ActivePeers,
		UploadBytes: stats.BytesWrittenData.Int64(),
	}
	info := t.Info()
	numPieces := 0
	if info != nil {
		numPieces = t.NumPieces()
		out.PieceLength = info.PieceLength
		out.PieceHashes = info.Pieces
		out.Pieces = make([]bool, 0, numPieces)
		for _, run := range t.PieceStateRuns() {
			for range run.Length {
				out.Pieces = append(out.Pieces, run.Complete)
			}
		}
		for _, file := range t.Files() {
			out.Files = append(out.Files, FileDetail{
				Path:      filepath.Join(dir, filepath.FromSlash(file.Path())),
				Length:    file.Length(),
				Completed: file.BytesCompleted(),
			})
		}
	}
	for _, conn := range t.PeerConns() {
		peer := conn.Stats()
		ip, port := splitAddr(conn.RemoteAddr.String())
		held := peer.RemotePieceCount
		if numPieces > 0 {
			held = min(held, numPieces)
		}
		out.Peers = append(out.Peers, PeerDetail{
			PeerID:        conn.PeerID,
			IP:            ip,
			Port:          port,
			PiecesHeld:    held,
			DownloadSpeed: int64(peer.DownloadRate),
			UploadSpeed:   int64(peer.LastWriteUploadRate),
		})
	}
	return out
}

func splitAddr(addr string) (string, int) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return addr, 0
	}
	n, _ := strconv.Atoi(port)
	return host, n
}

type httpTransfers struct {
	mu   sync.Mutex
	held map[string]*httpTransfer
}

type httpTransfer struct {
	uri        string
	path       string
	total      int64
	downloaded int64
	speed      int64
}

func (h *httpTransfers) begin(downloadID, uri string) *httpTransfer {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.held == nil {
		h.held = map[string]*httpTransfer{}
	}
	t := &httpTransfer{uri: uri}
	h.held[downloadID] = t
	return t
}

func (h *httpTransfers) update(t *httpTransfer, apply func(*httpTransfer)) {
	h.mu.Lock()
	apply(t)
	h.mu.Unlock()
}

func (h *httpTransfers) end(downloadID string) {
	h.mu.Lock()
	delete(h.held, downloadID)
	h.mu.Unlock()
}

func (h *httpTransfers) detail(downloadID string) (Detail, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	t := h.held[downloadID]
	if t == nil {
		return Detail{}, false
	}
	connections := 0
	if t.speed > 0 || t.downloaded < t.total || t.total == 0 {
		connections = 1
	}
	return Detail{
		Files:       []FileDetail{{Path: t.path, Length: t.total, Completed: t.downloaded, URIs: []string{t.uri}}},
		Connections: connections,
		Servers:     []ServerDetail{{URI: t.uri, DownloadSpeed: t.speed}},
	}, true
}
