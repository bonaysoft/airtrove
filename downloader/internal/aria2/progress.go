package aria2

import "github.com/bonaysoft/airtrove/downloader/internal/protocol"

const OnDownloadProgress = "airtrove.onDownloadProgress"

type Progress struct {
	DownloadID       string
	Stage            protocol.DownloadProgressAirtroveStage
	TotalLength      int64
	CompletedLength  int64
	DownloadSpeed    int64
	UploadLength     int64
	UploadSpeed      int64
	Connections      int
	Torrent          bool
	Seeders          int
	StorageUploaded  int64
	StorageUploadBps int64
	Checking         bool
	Checked          int64
}

// [spec: downloads/tasks/progress/connections-and-seeders-reported]
func ProgressNotification(p Progress) protocol.DownloadProgressNotification {
	status := protocol.DownloadProgressStatusActive
	if p.Stage == protocol.DownloadProgressAirtroveStageQueued {
		status = protocol.DownloadProgressStatusWaiting
	}
	out := protocol.DownloadProgress{
		Gid:             GID(p.DownloadID),
		Status:          status,
		TotalLength:     number(p.TotalLength),
		CompletedLength: number(p.CompletedLength),
		UploadLength:    number(p.UploadLength),
		DownloadSpeed:   number(p.DownloadSpeed),
		UploadSpeed:     number(p.UploadSpeed),
		Connections:     number(int64(p.Connections)),
		Airtrove: protocol.DownloadProgressAirtrove{
			DownloadID:            p.DownloadID,
			Stage:                 p.Stage,
			StorageUploadedLength: number(p.StorageUploaded),
			StorageUploadSpeed:    number(p.StorageUploadBps),
		},
	}
	if p.Torrent {
		out.NumSeeders = number(int64(p.Seeders))
	}
	if p.Checking {
		out.Airtrove.CheckedLength = number(p.Checked)
	}
	return protocol.DownloadProgressNotification{
		Jsonrpc: "2.0",
		Method:  OnDownloadProgress,
		Params:  []protocol.DownloadProgress{out},
	}
}
