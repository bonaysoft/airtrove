package runner

import (
	"errors"
	"syscall"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

// [spec: downloads/tasks/progress/previous-instance-served]
func (r *Runner) progressFrame(p aria2.Progress) any {
	r.mu.Lock()
	instance := r.instance
	r.mu.Unlock()
	if instance >= protocol.ProgressNotificationProtocolVersion {
		return aria2.ProgressNotification(p)
	}
	return legacyTaskProgress(p)
}

// workaround: https://github.com/bonaysoft/airtrove/issues/869
func legacyTaskProgress(p aria2.Progress) protocol.TaskProgress {
	return protocol.TaskProgress{
		Type:                 protocol.TypeTaskProgress,
		DownloadID:           p.DownloadID,
		Stage:                protocol.TaskProgressStage(p.Stage),
		DownloadedBytes:      p.CompletedLength,
		StorageUploadedBytes: p.StorageUploaded,
		TotalBytes:           p.TotalLength,
		DownloadBps:          p.DownloadSpeed,
		StorageUploadBps:     p.StorageUploadBps,
	}
}

// [spec: downloads/tasks/progress/connections-and-seeders-reported]
func (r *Runner) observePeers(assign protocol.TaskAssign, p *aria2.Progress) {
	p.Torrent = assign.Resource.SourceType != protocol.SourceTypeHTTP
	detail, ok := r.engine.Detail(string(assign.Resource.SourceType), r.engineID(assign.DownloadID))
	if !ok {
		return
	}
	p.Connections = detail.Connections
	p.Seeders = detail.Seeders
	p.UploadLength = detail.UploadBytes
	for _, peer := range detail.Peers {
		p.UploadSpeed += peer.UploadSpeed
	}
}

type storageError struct{ err error }

func (e *storageError) Error() string { return e.err.Error() }

func (e *storageError) Unwrap() error { return e.err }

// [spec: downloads/tasks/progress/failure-coded]
func failureCode(err error) protocol.FailureCode {
	var source *engine.SourceError
	var storage *storageError
	switch {
	case errors.Is(err, syscall.ENOSPC):
		return protocol.FailureCodeDiskFull
	case errors.Is(err, engine.ErrNoMetadata):
		return protocol.FailureCodeMetadataTimeout
	case errors.Is(err, engine.ErrTorrentStalled):
		return protocol.FailureCodeStalled
	case errors.As(err, &source):
		return protocol.FailureCodeSourceUnreachable
	case errors.As(err, &storage):
		return protocol.FailureCodeStorageRejected
	}
	return protocol.FailureCodeInternal
}
