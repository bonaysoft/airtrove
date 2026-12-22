package hashcache

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	maxKeptReports = 1000
	reportSuffix   = ".json"
)

type keptReport struct {
	URL  string          `json:"url"`
	Body json.RawMessage `json:"body"`
}

type outbox struct {
	dir        string
	beforeInfo func(name string)
}

type keptFile struct {
	path string
	at   time.Time
}

func (f keptFile) id() string {
	return strings.TrimSuffix(filepath.Base(f.path), reportSuffix)
}

func (o outbox) keep(id string, report keptReport) error {
	data, err := json.Marshal(report)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(o.dir, 0o700); err != nil {
		return fmt.Errorf("create the report directory: %w", err)
	}
	kept, err := o.list()
	if err != nil {
		return err
	}
	for len(kept) >= maxKeptReports {
		if err := os.Remove(kept[0].path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("make room for a report: %w", err)
		}
		kept = kept[1:]
	}
	tmp, err := os.CreateTemp(o.dir, id+".*")
	if err != nil {
		return fmt.Errorf("keep a report: %w", err)
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(data)
	if err = errors.Join(err, tmp.Close()); err != nil {
		return fmt.Errorf("keep a report: %w", err)
	}
	if err := os.Rename(tmp.Name(), filepath.Join(o.dir, id+reportSuffix)); err != nil {
		return fmt.Errorf("keep a report: %w", err)
	}
	return nil
}

func (o outbox) list() ([]keptFile, error) {
	entries, err := os.ReadDir(o.dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read the kept reports: %w", err)
	}
	var kept []keptFile
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), reportSuffix) {
			continue
		}
		if o.beforeInfo != nil {
			o.beforeInfo(entry.Name())
		}
		info, err := entry.Info()
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("read the kept reports: %w", err)
		}
		kept = append(kept, keptFile{path: filepath.Join(o.dir, entry.Name()), at: info.ModTime()})
	}
	slices.SortStableFunc(kept, func(a, b keptFile) int { return a.at.Compare(b.at) })
	return kept, nil
}

func (o outbox) read(file keptFile) (keptReport, error) {
	var report keptReport
	data, err := os.ReadFile(file.path)
	if err != nil {
		return report, err
	}
	if err := json.Unmarshal(data, &report); err != nil {
		return report, fmt.Errorf("parse %s: %w", file.path, err)
	}
	return report, nil
}

func (o outbox) moveLast(file keptFile, now time.Time) error {
	return os.Chtimes(file.path, now, now)
}

func (o outbox) clear() error {
	return os.RemoveAll(o.dir)
}
