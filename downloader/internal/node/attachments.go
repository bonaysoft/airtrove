package node

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const attachmentsFile = "attachments.json"

const (
	SourceManual = "manual"
	SourceCloud  = "cloud"
)

type Attachment struct {
	InstanceURL  string    `json:"instanceUrl"`
	DownloaderID string    `json:"downloaderId"`
	SessionURL   string    `json:"sessionUrl"`
	JoinedAt     time.Time `json:"joinedAt"`
	Source       string    `json:"source"`
	AttachmentID string    `json:"attachmentId,omitempty"`
	Replaced     []string  `json:"replaced,omitempty"`
}

type Attachments struct {
	path         string
	detachedPath string
	mu           sync.Mutex
}

func OpenAttachments(stateDir string) *Attachments {
	return &Attachments{
		path:         filepath.Join(stateDir, attachmentsFile),
		detachedPath: filepath.Join(stateDir, detachedFile),
	}
}

func (a *Attachments) List() ([]Attachment, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.read()
}

func (a *Attachments) ForInstance(instanceURL string) (Attachment, bool, error) {
	items, err := a.List()
	if err != nil {
		return Attachment{}, false, err
	}
	for _, item := range items {
		if sameInstance(item.InstanceURL, instanceURL) {
			return item, true, nil
		}
	}
	return Attachment{}, false, nil
}

func (a *Attachments) Save(attachment Attachment) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	items, err := a.read()
	if err != nil {
		return err
	}
	kept := items[:0]
	var replaced []string
	found := false
	for _, item := range items {
		if !sameInstance(item.InstanceURL, attachment.InstanceURL) {
			kept = append(kept, item)
			continue
		}
		found = true
		for _, id := range item.Replaced {
			replaced = appendReplaced(replaced, id, attachment.DownloaderID)
		}
		replaced = appendReplaced(replaced, item.DownloaderID, attachment.DownloaderID)
	}
	if found {
		attachment.Replaced = replaced
	}
	return a.write(append(kept, attachment))
}

func (a *Attachments) Remove(downloaderID string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	items, err := a.read()
	if err != nil {
		return err
	}
	kept := items[:0]
	for _, item := range items {
		if item.DownloaderID != downloaderID {
			kept = append(kept, item)
		}
	}
	return a.write(kept)
}

func (a *Attachments) Drop(attachment Attachment) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	items, err := a.read()
	if err != nil {
		return err
	}
	kept := items[:0]
	for _, item := range items {
		if item.SameAs(attachment) {
			continue
		}
		kept = append(kept, item)
	}
	return a.write(kept)
}

func (a Attachment) SameAs(other Attachment) bool {
	return sameInstance(a.InstanceURL, other.InstanceURL) &&
		a.DownloaderID == other.DownloaderID &&
		a.SessionURL == other.SessionURL
}

func (a *Attachments) read() ([]Attachment, error) {
	data, err := os.ReadFile(a.path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read attachments: %w", err)
	}
	var items []Attachment
	if err := json.Unmarshal(data, &items); err != nil {
		return nil, fmt.Errorf("parse %s: %w", a.path, err)
	}
	return items, nil
}

func (a *Attachments) write(items []Attachment) error {
	if items == nil {
		items = []Attachment{}
	}
	return writeJSON(a.path, attachmentsFile, items)
}

func appendReplaced(replaced []string, id, current string) []string {
	if id == "" || id == current || slices.Contains(replaced, id) {
		return replaced
	}
	return append(replaced, id)
}

func sameInstance(a, b string) bool {
	return strings.TrimRight(strings.ToLower(a), "/") == strings.TrimRight(strings.ToLower(b), "/")
}
