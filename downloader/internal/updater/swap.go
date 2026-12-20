package updater

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func ResolveExe() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(exe)
}

func swap(exePath, newPath string) error {
	if err := os.Chmod(newPath, 0o755); err != nil {
		return fmt.Errorf("chmod the new binary: %w", err)
	}
	old := exePath + ".old"
	if err := os.Remove(old); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove the previous backup: %w", err)
	}
	if err := os.Rename(exePath, old); err != nil {
		return fmt.Errorf("back up the current binary: %w", err)
	}
	if err := os.Rename(newPath, exePath); err != nil {
		_ = os.Rename(old, exePath)
		return fmt.Errorf("install the new binary: %w", err)
	}
	return nil
}

func rollback(exePath string) error {
	old := exePath + ".old"
	if _, err := os.Stat(old); err != nil {
		return fmt.Errorf("no backup to roll back to: %w", err)
	}
	if err := os.Remove(exePath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove the failed binary: %w", err)
	}
	if err := os.Rename(old, exePath); err != nil {
		return fmt.Errorf("restore the previous binary: %w", err)
	}
	return nil
}

func smokeTest(newPath, version string) error {
	out, err := exec.Command(newPath, "--version").CombinedOutput()
	if err != nil {
		return fmt.Errorf("smoke test: %w: %s", err, strings.TrimSpace(string(out)))
	}
	if !strings.Contains(string(out), version) {
		return fmt.Errorf("smoke test: %s --version printed %q, want the manifest version %q", newPath, strings.TrimSpace(string(out)), version)
	}
	return nil
}
