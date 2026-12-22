package node

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
)

const detachedFile = "detached.json"

func (a *Attachments) Detached() ([]string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.readDetached()
}

func (a *Attachments) AddDetached(keys ...string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	items, err := a.readDetached()
	if err != nil {
		var parse *detachedParseError
		if !errors.As(err, &parse) {
			return err
		}
		items = nil
	}
	set := make(map[string]bool, len(items)+len(keys))
	for _, key := range items {
		set[key] = true
	}
	for _, key := range keys {
		set[key] = true
	}
	out := make([]string, 0, len(set))
	for key := range set {
		out = append(out, key)
	}
	sort.Strings(out)
	return writeJSON(a.detachedPath, detachedFile, out)
}

func (a *Attachments) ClearDetached(keys ...string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	items, err := a.readDetached()
	if err != nil {
		var parse *detachedParseError
		if !errors.As(err, &parse) {
			return err
		}
		items = nil
	}
	drop := make(map[string]bool, len(keys))
	for _, key := range keys {
		drop[key] = true
	}
	kept := make([]string, 0, len(items))
	for _, item := range items {
		if !drop[item] {
			kept = append(kept, item)
		}
	}
	return writeJSON(a.detachedPath, detachedFile, kept)
}

func (a *Attachments) readDetached() ([]string, error) {
	data, err := os.ReadFile(a.detachedPath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read detached attachments: %w", err)
	}
	var items []string
	if err := json.Unmarshal(data, &items); err != nil {
		return nil, &detachedParseError{path: a.detachedPath, err: err}
	}
	return items, nil
}

type detachedParseError struct {
	path string
	err  error
}

func (e *detachedParseError) Error() string {
	return fmt.Sprintf("parse %s: %v", e.path, e.err)
}

func (e *detachedParseError) Unwrap() error { return e.err }

func writeJSON(path, name string, value any) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("create state directory: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), name+".*")
	if err != nil {
		return fmt.Errorf("save %s: %w", name, err)
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		tmp.Close()
		return fmt.Errorf("save %s: %w", name, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("save %s: %w", name, err)
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return fmt.Errorf("save %s: %w", name, err)
	}
	return nil
}
