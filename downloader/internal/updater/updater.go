package updater

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

type Config struct {
	Client        *http.Client
	ExePath       string
	StateDir      string
	Version       string
	Commit        string
	BuiltAt       time.Time
	Channel       string
	BaseURL       string
	CheckInterval time.Duration
	NowFn         func() time.Time
	Logger        *slog.Logger
}

type Updater struct {
	cfg    Config
	logger *slog.Logger
}

func New(cfg Config) *Updater {
	if cfg.Client == nil {
		cfg.Client = &http.Client{Timeout: 5 * time.Minute}
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://github.com/bonaysoft/airtrove/releases"
	}
	if cfg.NowFn == nil {
		cfg.NowFn = time.Now
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	return &Updater{cfg: cfg, logger: cfg.Logger}
}

func (u *Updater) Platform() string {
	return runtime.GOOS + "/" + runtime.GOARCH
}

func (u *Updater) manifestURL() string {
	switch u.cfg.Channel {
	case ChannelEdge:
		return u.cfg.BaseURL + "/download/downloader-edge/manifest.json"
	case ChannelNightly:
		return u.cfg.BaseURL + "/download/downloader-nightly/manifest.json"
	default:
		return u.cfg.BaseURL + "/latest/download/manifest.json"
	}
}

func (u *Updater) Available(ctx context.Context) (Manifest, bool, error) {
	m, err := fetchManifest(ctx, u.cfg.Client, u.manifestURL())
	if err != nil {
		return Manifest{}, false, err
	}
	if u.blocked(m.Version) {
		u.logger.Info("skipping a version that failed to come up", "version", m.Version)
		return m, false, nil
	}
	cur := Current{Version: u.cfg.Version, Commit: u.cfg.Commit, BuiltAt: u.cfg.BuiltAt}
	if !Newer(cur, m) {
		return m, false, nil
	}
	return m, true, nil
}

func (u *Updater) Check(ctx context.Context) (bool, error) {
	m, ok, err := u.Available(ctx)
	if err != nil || !ok {
		return false, err
	}
	asset, ok := m.Assets[u.Platform()]
	if !ok {
		return false, fmt.Errorf("manifest has no asset for %s", u.Platform())
	}
	newPath := u.cfg.ExePath + ".new"
	if err := u.download(ctx, asset, newPath); err != nil {
		return false, err
	}
	if err := smokeTest(newPath, m.Version); err != nil {
		_ = os.Remove(newPath)
		return false, err
	}
	if err := swap(u.cfg.ExePath, newPath); err != nil {
		_ = os.Remove(newPath)
		return false, err
	}
	prev, _ := u.readMarker()
	if err := u.writeMarker(marker{From: u.cfg.Version, To: m.Version, Bad: prev.Bad}); err != nil {
		return false, fmt.Errorf("record the pending update: %w", err)
	}
	u.logger.Info("updated the downloader", "from", u.cfg.Version, "to", m.Version, "channel", u.cfg.Channel)
	return true, nil
}

func (u *Updater) download(ctx context.Context, asset Asset, dest string) error {
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if err := downloadAsset(ctx, u.cfg.Client, asset, f); err != nil {
		f.Close()
		_ = os.Remove(dest)
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return nil
}

type marker struct {
	From     string `json:"from"`
	To       string `json:"to"`
	Attempts int    `json:"attempts"`
	Bad      string `json:"bad,omitempty"`
}

func (u *Updater) markerPath() string {
	return filepath.Join(u.cfg.StateDir, "update.json")
}

func (u *Updater) writeMarker(m marker) error {
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return os.WriteFile(u.markerPath(), data, 0o644)
}

func (u *Updater) readMarker() (marker, bool) {
	data, err := os.ReadFile(u.markerPath())
	if err != nil {
		return marker{}, false
	}
	var m marker
	if json.Unmarshal(data, &m) != nil {
		return marker{}, false
	}
	return m, true
}

func (u *Updater) blocked(version string) bool {
	m, ok := u.readMarker()
	return ok && m.Bad != "" && m.Bad == version
}

func (u *Updater) Pending() (marker, bool) {
	return u.readMarker()
}

func (u *Updater) ClearPending() error {
	return os.Remove(u.markerPath())
}

// Outcome is what Recover decided about a pending update.
type Outcome int

const (
	// OutcomeNone: no update was pending for the running version.
	OutcomeNone Outcome = iota
	// OutcomeHealthy: the update came up healthy and is kept.
	OutcomeHealthy
	// OutcomeRetry: the update did not come up healthy yet; restart and try again.
	OutcomeRetry
	// OutcomeRolledBack: the previous binary is restored; restart into it.
	OutcomeRolledBack
)

// Recover settles a pending update when the node starts. It counts the attempt
// before waiting, so a binary that crashes on startup is still rolled back after
// maxAttempts starts, and it keeps the bad-version record across the rollback.
func (u *Updater) Recover(healthy func() bool, wait time.Duration, maxAttempts int) (Outcome, error) {
	m, ok := u.readMarker()
	if !ok || m.To == "" {
		return OutcomeNone, nil
	}
	if m.To != u.cfg.Version {
		// Not running the pending version (it was already rolled back or replaced).
		return OutcomeNone, u.settle(m)
	}
	m.Attempts++
	if m.Attempts > maxAttempts {
		return u.rollBack(m)
	}
	if err := u.writeMarker(m); err != nil {
		return OutcomeNone, err
	}
	deadline := u.cfg.NowFn().Add(wait)
	for {
		if healthy() {
			u.logger.Info("the update came up healthy", "version", m.To)
			return OutcomeHealthy, u.settle(m)
		}
		if !u.cfg.NowFn().Before(deadline) {
			break
		}
		time.Sleep(time.Second)
	}
	if m.Attempts >= maxAttempts {
		return u.rollBack(m)
	}
	u.logger.Warn("the update has not come up healthy; restarting to retry", "version", m.To, "attempt", m.Attempts)
	return OutcomeRetry, nil
}

func (u *Updater) rollBack(m marker) (Outcome, error) {
	u.logger.Error("the update failed to come up healthy; restoring the previous binary", "attempts", m.Attempts, "bad", m.To)
	if err := rollback(u.cfg.ExePath); err != nil {
		return OutcomeNone, err
	}
	m.Bad = m.To
	if err := u.settle(m); err != nil {
		return OutcomeNone, err
	}
	return OutcomeRolledBack, nil
}

// settle ends the pending update and keeps only the bad-version record, if any.
func (u *Updater) settle(m marker) error {
	if m.Bad == "" {
		if err := u.ClearPending(); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return u.writeMarker(marker{Bad: m.Bad})
}
