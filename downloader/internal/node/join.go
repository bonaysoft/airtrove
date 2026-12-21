package node

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type NodeInfo struct {
	NodeName     string
	AgentVersion string
	AgentCommit  string
	Platform     string
}

type JoinError struct {
	Status int
	Type   string
	Detail string
}

func (e *JoinError) Error() string {
	return fmt.Sprintf("join refused (HTTP %d, %s): %s", e.Status, e.Type, e.Detail)
}

func Join(ctx context.Context, client *http.Client, key *Key, instanceURL, joinCode string, info NodeInfo, now time.Time) (Attachment, error) {
	return join(ctx, client, key, instanceURL, "", map[string]any{"joinCode": strings.TrimSpace(joinCode)}, info, now, SourceManual)
}

func JoinCloud(ctx context.Context, client *http.Client, key *Key, instanceURL, joinURL, joinCode, attachmentID string, info NodeInfo, now time.Time) (Attachment, error) {
	if strings.TrimSpace(attachmentID) == "" {
		return Attachment{}, errors.New("join request omitted attachmentId")
	}
	endpoint, err := url.Parse(strings.TrimSpace(joinURL))
	if err != nil || endpoint.Host == "" || (endpoint.Scheme != "http" && endpoint.Scheme != "https") {
		return Attachment{}, fmt.Errorf("join URL %q must be an http(s) URL", joinURL)
	}
	attachment, err := join(ctx, client, key, instanceURL, endpoint.String(), map[string]any{"joinCode": strings.TrimSpace(joinCode)}, info, now, SourceCloud)
	if err != nil {
		return Attachment{}, err
	}
	attachment.AttachmentID = attachmentID
	return attachment, nil
}

func join(ctx context.Context, client *http.Client, key *Key, instanceURL, endpoint string, credentials map[string]any, info NodeInfo, now time.Time, source string) (Attachment, error) {
	instanceURL, err := NormalizeInstanceURL(instanceURL)
	if err != nil {
		return Attachment{}, err
	}
	if client == nil {
		client = http.DefaultClient
	}
	if endpoint == "" {
		endpoint = instanceURL + "/api/downloaders/joins"
	}
	proof, err := key.Proof(http.MethodPost, endpoint, now)
	if err != nil {
		return Attachment{}, err
	}
	fields := map[string]any{
		"nodePublicKey": key.PublicJWK(),
		"nodeName":      info.NodeName,
		"agentVersion":  info.AgentVersion,
		"platform":      info.Platform,
	}
	if commit := strings.TrimSpace(info.AgentCommit); commit != "" {
		fields["agentCommit"] = commit
	}
	for name, value := range credentials {
		fields[name] = value
	}
	body, err := json.Marshal(fields)
	if err != nil {
		return Attachment{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return Attachment{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("DPoP", proof)
	resp, err := client.Do(req)
	if err != nil {
		return Attachment{}, fmt.Errorf("join %s: %w", instanceURL, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return Attachment{}, fmt.Errorf("join %s: %w", instanceURL, err)
	}
	if resp.StatusCode != http.StatusCreated {
		var problem struct {
			Type   string `json:"type"`
			Detail string `json:"detail"`
		}
		_ = json.Unmarshal(data, &problem)
		return Attachment{}, &JoinError{Status: resp.StatusCode, Type: problem.Type, Detail: problem.Detail}
	}
	var joined struct {
		DownloaderID      string `json:"downloaderId"`
		SessionURL        string `json:"sessionUrl"`
		NodeKeyThumbprint string `json:"nodeKeyThumbprint"`
	}
	if err := json.Unmarshal(data, &joined); err != nil {
		return Attachment{}, fmt.Errorf("join %s: parse response: %w", instanceURL, err)
	}
	if joined.DownloaderID == "" || joined.SessionURL == "" {
		return Attachment{}, errors.New("join response omitted downloaderId or sessionUrl")
	}
	if joined.NodeKeyThumbprint != key.Thumbprint() {
		return Attachment{}, errors.New("the instance bound a key other than this node's")
	}
	return Attachment{
		InstanceURL:  instanceURL,
		DownloaderID: joined.DownloaderID,
		SessionURL:   joined.SessionURL,
		JoinedAt:     now.UTC(),
		Source:       source,
	}, nil
}

func NormalizeInstanceURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("instance URL %q must be an http(s) URL", raw)
	}
	return strings.TrimRight(u.Scheme+"://"+u.Host+u.Path, "/"), nil
}
