package runner

import (
	"context"
	"slices"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

// [spec: downloads/nodes/rpc-answers-own-instance-only]
func (r *Runner) OnRPCRequest(ctx context.Context, req protocol.RpcRequest) {
	if req.Method == "airtrove.testUpload" {
		if !r.probe.TryLock() {
			r.emit(ctx, probeError(req, false))
			return
		}
		go func() {
			reply := r.testUpload(ctx, req)
			r.probe.Unlock()
			r.emit(ctx, reply)
		}()
		return
	}
	r.emit(ctx, r.rpc.Respond(req))
}

func (r *Runner) DownloadDir() string {
	return r.cfg.DownloadDir
}

func (r *Runner) MaxConcurrentTasks() int {
	return r.cfg.Gate.Cap()
}

func (r *Runner) Disk() (aria2.Disk, bool) {
	disk, err := aria2.DiskOf(r.cfg.DownloadDir)
	if err != nil {
		r.logger.Warn("cannot read the download directory's disk", "dir", r.cfg.DownloadDir, "error", err)
		return aria2.Disk{}, false
	}
	return disk, true
}

func (r *Runner) StoppedTotal() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.stoppedTotal
}

func (r *Runner) Downloads() []aria2.Download {
	type entry struct {
		seq      int
		download aria2.Download
	}
	type live struct {
		at     int
		source string
		id     string
	}
	r.mu.Lock()
	var entries []entry
	var lookups []live
	for id, state := range r.active {
		usage := state.usage.snapshot()
		d := aria2.Download{
			ID:              id,
			Status:          aria2.StatusActive,
			Dir:             r.taskDir(id),
			TotalLength:     usage.TotalBytes,
			CompletedLength: usage.DownloadedBytes,
			DownloadSpeed:   state.speed,
		}
		if state.waiting {
			d.Status = aria2.StatusWaiting
		}
		d.Detail = state.detail
		lookups = append(lookups, live{len(entries), string(state.assign.Resource.SourceType), r.engineID(id)})
		entries = append(entries, entry{state.seq, d})
	}
	for id, kept := range r.paused {
		entries = append(entries, entry{kept.seq, aria2.Download{
			ID:              id,
			Status:          aria2.StatusPaused,
			Dir:             r.taskDir(id),
			TotalLength:     kept.usage.TotalBytes,
			CompletedLength: kept.usage.DownloadedBytes,
			Detail:          kept.detail,
		}})
	}
	for _, task := range r.stopped {
		entries = append(entries, entry{task.seq, aria2.Download{
			ID:              task.assign.DownloadID,
			Status:          task.status,
			Dir:             r.taskDir(task.assign.DownloadID),
			TotalLength:     task.usage.TotalBytes,
			CompletedLength: task.usage.DownloadedBytes,
			ErrorMessage:    task.message,
			Detail:          task.detail,
		}})
	}
	r.mu.Unlock()
	for _, l := range lookups {
		if detail, ok := r.engine.Detail(l.source, l.id); ok {
			entries[l.at].download.Detail = &detail
		}
	}
	slices.SortFunc(entries, func(a, b entry) int { return a.seq - b.seq })
	out := make([]aria2.Download, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.download)
	}
	return out
}

func (r *Runner) keepStopped(task stoppedTask) {
	r.stoppedTotal++
	r.stopped = append(r.stopped, task)
	if len(r.stopped) > keptStoppedTasks {
		r.stopped = r.stopped[len(r.stopped)-keptStoppedTasks:]
	}
}

func (r *Runner) forgetStopped(downloadID string) int {
	for i, task := range r.stopped {
		if task.assign.DownloadID == downloadID {
			r.stopped = slices.Delete(r.stopped, i, i+1)
			return task.seq
		}
	}
	return -1
}

func (r *Runner) notify(method, downloadID string) {
	notification := aria2.Notification(method, downloadID)
	r.emit(context.Background(), notification)
	if r.cfg.OnNotify != nil {
		r.cfg.OnNotify(notification)
	}
}

func stopNotification(status protocol.Aria2StatusStatus) string {
	switch status {
	case aria2.StatusComplete:
		return aria2.OnDownloadComplete
	case aria2.StatusError:
		return aria2.OnDownloadError
	default:
		return aria2.OnDownloadStop
	}
}

func idle(detail *engine.Detail) *engine.Detail {
	if detail == nil {
		return nil
	}
	out := *detail
	out.Peers, out.Connections, out.Seeders, out.Servers, out.PieceHashes = nil, 0, 0, nil, nil
	return &out
}
