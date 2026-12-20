package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
)

func fetchManifest(ctx context.Context, client *http.Client, url string) (Manifest, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return Manifest{}, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return Manifest{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Manifest{}, fmt.Errorf("fetch manifest: HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return Manifest{}, err
	}
	return ParseManifest(data)
}

func downloadAsset(ctx context.Context, client *http.Client, asset Asset, w io.Writer) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, asset.URL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download: HTTP %d", resp.StatusCode)
	}
	hasher := sha256.New()
	var size int64
	n, err := io.Copy(io.MultiWriter(w, hasher), resp.Body)
	size = n
	if err != nil {
		return err
	}
	if asset.Size > 0 && size != asset.Size {
		return fmt.Errorf("download size %d does not match the manifest's %d", size, asset.Size)
	}
	if asset.SHA256 != "" {
		sum := hex.EncodeToString(hasher.Sum(nil))
		if sum != asset.SHA256 {
			return fmt.Errorf("download sha256 %s does not match the manifest's %s", sum, asset.SHA256)
		}
	}
	return nil
}
