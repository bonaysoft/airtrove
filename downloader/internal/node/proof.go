package node

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"
)

func (k *Key) Proof(method, target string, now time.Time) (string, error) {
	return k.proof(method, target, "", now)
}

func (k *Key) BoundProof(method, target, accessToken string, now time.Time) (string, error) {
	sum := sha256.Sum256([]byte(accessToken))
	return k.proof(method, target, base64.RawURLEncoding.EncodeToString(sum[:]), now)
}

func (k *Key) proof(method, target, ath string, now time.Time) (string, error) {
	htu, err := proofTarget(target)
	if err != nil {
		return "", err
	}
	jti := make([]byte, 16)
	if _, err := rand.Read(jti); err != nil {
		return "", fmt.Errorf("generate proof id: %w", err)
	}
	header, err := json.Marshal(struct {
		Typ string    `json:"typ"`
		Alg string    `json:"alg"`
		JWK PublicJWK `json:"jwk"`
	}{"dpop+jwt", "EdDSA", k.PublicJWK()})
	if err != nil {
		return "", err
	}
	claims, err := json.Marshal(struct {
		JTI string `json:"jti"`
		HTM string `json:"htm"`
		HTU string `json:"htu"`
		IAT int64  `json:"iat"`
		ATH string `json:"ath,omitempty"`
	}{base64.RawURLEncoding.EncodeToString(jti), strings.ToUpper(method), htu, now.Unix(), ath})
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(claims)
	signature := ed25519.Sign(k.private, []byte(signingInput))
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(signature), nil
}

func proofTarget(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("proof target %q: %w", raw, err)
	}
	switch strings.ToLower(u.Scheme) {
	case "wss", "https":
		u.Scheme = "https"
	case "ws", "http":
		u.Scheme = "http"
	default:
		return "", fmt.Errorf("proof target %q has an unsupported scheme", raw)
	}
	u.RawQuery = ""
	u.Fragment = ""
	u.RawFragment = ""
	return u.String(), nil
}
