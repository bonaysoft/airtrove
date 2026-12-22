package node

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestLoadOrCreateKeyPersistsOnePKCS8Key(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	first, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	info, err := os.Stat(filepath.Join(dir, "node.key"))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("node.key mode = %v, want 0600", info.Mode().Perm())
	}
	data, _ := os.ReadFile(filepath.Join(dir, "node.key"))
	if block, _ := pem.Decode(data); block == nil || block.Type != "PRIVATE KEY" {
		t.Fatalf("node.key is not a PKCS#8 PEM: %q", data)
	}
	second, err := LoadOrCreateKey(dir)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if first.Thumbprint() != second.Thumbprint() {
		t.Fatal("a restart changed the node key")
	}
}

func TestLoadOrCreateKeyRejectsAFileThatIsNotAKey(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "node.key"), []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreateKey(dir); err == nil {
		t.Fatal("a garbage node.key loaded")
	}
}

func TestThumbprintFollowsRFC7638(t *testing.T) {
	key := testKey(t)
	jwk := key.PublicJWK()
	if jwk.Kty != "OKP" || jwk.Crv != "Ed25519" || len(jwk.X) != 43 {
		t.Fatalf("unexpected JWK %+v", jwk)
	}
	sum := sha256.Sum256([]byte(`{"crv":"Ed25519","kty":"OKP","x":"` + jwk.X + `"}`))
	if want := base64.RawURLEncoding.EncodeToString(sum[:]); key.Thumbprint() != want {
		t.Fatalf("thumbprint = %s, want %s", key.Thumbprint(), want)
	}
}

func TestProofIsASignedDPoPJWTForTheHTTPFormOfTheURL(t *testing.T) {
	key := testKey(t)
	now := time.Unix(1_800_000_000, 0)
	proof, err := key.Proof("get", "wss://airtrove.example/api/downloaders/d/session?x=1#f", now)
	if err != nil {
		t.Fatalf("Proof: %v", err)
	}
	header, claims := verifyProof(t, key, proof)
	if header["typ"] != "dpop+jwt" || header["alg"] != "EdDSA" {
		t.Fatalf("header = %v", header)
	}
	if jwk := header["jwk"].(map[string]any); jwk["x"] != key.PublicJWK().X || jwk["d"] != nil {
		t.Fatalf("header jwk = %v", jwk)
	}
	if claims["htm"] != "GET" || claims["htu"] != "https://airtrove.example/api/downloaders/d/session" || claims["iat"] != float64(now.Unix()) {
		t.Fatalf("claims = %v", claims)
	}
	again, _ := key.Proof("GET", "ws://localhost:8787/s", now)
	_, againClaims := verifyProof(t, key, again)
	if againClaims["htu"] != "http://localhost:8787/s" || againClaims["jti"] == claims["jti"] {
		t.Fatalf("second proof claims = %v", againClaims)
	}
	if _, err := key.Proof("GET", "ftp://x/y", now); err == nil {
		t.Fatal("a proof for an ftp URL was signed")
	}
}

func TestBoundProofNamesTheAccessTokenItComesWith(t *testing.T) {
	key := testKey(t)
	now := time.Unix(1_800_000_000, 0)
	bound, err := key.BoundProof("put", "https://cloud.example/v1/reports/1", "the.permit.itself", now)
	if err != nil {
		t.Fatalf("BoundProof: %v", err)
	}
	_, claims := verifyProof(t, key, bound)
	sum := sha256.Sum256([]byte("the.permit.itself"))
	if claims["ath"] != base64.RawURLEncoding.EncodeToString(sum[:]) || claims["htm"] != "PUT" || claims["htu"] != "https://cloud.example/v1/reports/1" {
		t.Fatalf("claims = %v", claims)
	}
	plain, _ := key.Proof("PUT", "https://cloud.example/v1/reports/1", now)
	if _, claims := verifyProof(t, key, plain); claims["ath"] != nil {
		t.Fatalf("an unbound proof has ath: %v", claims)
	}
}

func TestAttachmentsSaveOnePerInstanceAndRemove(t *testing.T) {
	store := OpenAttachments(filepath.Join(t.TempDir(), "state"))
	if items, err := store.List(); err != nil || len(items) != 0 {
		t.Fatalf("empty store = %v, %v", items, err)
	}
	a := Attachment{InstanceURL: "https://a.example", DownloaderID: "d1", SessionURL: "wss://a.example/s", Source: SourceManual}
	b := Attachment{InstanceURL: "https://b.example", DownloaderID: "d2", SessionURL: "wss://b.example/s", Source: SourceManual}
	for _, item := range []Attachment{a, b, {InstanceURL: "https://A.example/", DownloaderID: "d3", Source: SourceManual}} {
		if err := store.Save(item); err != nil {
			t.Fatalf("Save: %v", err)
		}
	}
	items, _ := store.List()
	if len(items) != 2 || items[0].DownloaderID != "d2" || items[1].DownloaderID != "d3" {
		t.Fatalf("attachments = %+v", items)
	}
	if got, ok, _ := store.ForInstance("https://a.example"); !ok || got.DownloaderID != "d3" {
		t.Fatalf("ForInstance = %+v, %v", got, ok)
	}
	if err := store.Remove("d3"); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	if _, ok, _ := store.ForInstance("https://a.example"); ok {
		t.Fatal("a removed attachment is still there")
	}
}

func TestAttachmentsDropKeepsAnAttachmentSavedSince(t *testing.T) {
	store := OpenAttachments(t.TempDir())
	old := Attachment{InstanceURL: "https://a.example", DownloaderID: "d1", SessionURL: "wss://a.example/d1", Source: SourceManual}
	other := Attachment{InstanceURL: "https://b.example", DownloaderID: "d1", SessionURL: "wss://b.example/d1", Source: SourceManual}
	for _, item := range []Attachment{old, other} {
		if err := store.Save(item); err != nil {
			t.Fatal(err)
		}
	}
	rejoined := Attachment{InstanceURL: "https://a.example", DownloaderID: "d2", SessionURL: "wss://a.example/d2", Source: SourceManual}
	if err := store.Save(rejoined); err != nil {
		t.Fatal(err)
	}
	if err := store.Drop(old); err != nil {
		t.Fatal(err)
	}
	if items, _ := store.List(); len(items) != 2 {
		t.Fatalf("attachments = %+v, want the rejoined one and the other instance's kept", items)
	}
	if err := store.Drop(rejoined); err != nil {
		t.Fatal(err)
	}
	if items, _ := store.List(); len(items) != 1 || items[0].InstanceURL != "https://b.example" {
		t.Fatalf("attachments = %+v, want only the other instance's, though it has the same downloader id", items)
	}
}

func TestDetachedRecordSurvivesReopeningAndClears(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	store := OpenAttachments(dir)
	if items, err := store.Detached(); err != nil || len(items) != 0 {
		t.Fatalf("empty record = %v, %v", items, err)
	}
	if err := store.AddDetached("key-b", "key-a", "key-b"); err != nil {
		t.Fatalf("AddDetached: %v", err)
	}
	if items, err := store.Detached(); err != nil || len(items) != 2 || items[0] != "key-a" || items[1] != "key-b" {
		t.Fatalf("record = %v, %v, want key-a and key-b", items, err)
	}
	if err := store.AddDetached("key-c"); err != nil {
		t.Fatalf("AddDetached: %v", err)
	}
	if err := store.ClearDetached("key-b"); err != nil {
		t.Fatalf("ClearDetached: %v", err)
	}
	reopened := OpenAttachments(dir)
	if items, err := reopened.Detached(); err != nil || len(items) != 2 || items[0] != "key-a" || items[1] != "key-c" {
		t.Fatalf("reopened record = %v, %v, want key-a and key-c", items, err)
	}
	if err := reopened.ClearDetached("key-a", "key-c"); err != nil {
		t.Fatalf("ClearDetached: %v", err)
	}
	if items, err := reopened.Detached(); err != nil || len(items) != 0 {
		t.Fatalf("cleared record = %v, %v, want empty", items, err)
	}
}

func TestDetachedRecordOverwritesAFileThatIsNotJSON(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "detached.json"), []byte("not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	store := OpenAttachments(dir)
	if _, err := store.Detached(); err == nil {
		t.Fatal("Detached() = nil error, want a parse error")
	}
	if err := store.AddDetached("key-a"); err != nil {
		t.Fatalf("AddDetached: %v", err)
	}
	reopened := OpenAttachments(dir)
	if items, err := reopened.Detached(); err != nil || len(items) != 1 || items[0] != "key-a" {
		t.Fatalf("reopened record = %v, %v, want [key-a]", items, err)
	}
}

func TestNormalizeInstanceURL(t *testing.T) {
	instance, err := NormalizeInstanceURL(" https://airtrove.example/ ")
	if err != nil || instance != "https://airtrove.example" {
		t.Fatalf("NormalizeInstanceURL = %q, %v", instance, err)
	}
	for _, bad := range []string{"", "ftp://x", "airtrove.example", "https://"} {
		if _, err := NormalizeInstanceURL(bad); err == nil {
			t.Fatalf("NormalizeInstanceURL(%q) succeeded", bad)
		}
	}
}

func TestJoinPostsTheKeyWithAProofAndReturnsTheAttachment(t *testing.T) {
	key := testKey(t)
	now := time.Now()
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/downloaders/joins" {
			http.NotFound(w, r)
			return
		}
		_, claims := verifyProof(t, key, r.Header.Get("DPoP"))
		if claims["htm"] != "POST" || claims["htu"] != "http://"+r.Host+"/api/downloaders/joins" {
			t.Errorf("proof claims = %v", claims)
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"downloaderId":      "dl-1",
			"sessionUrl":        "ws://" + r.Host + "/api/downloaders/dl-1/session",
			"nodeKeyThumbprint": key.Thumbprint(),
		})
	}))
	defer srv.Close()

	attachment, err := Join(context.Background(), srv.Client(), key, srv.URL+"/", "akj_code", NodeInfo{NodeName: "nas", AgentVersion: "0.3.0", Platform: "linux/amd64"}, now)
	if err != nil {
		t.Fatalf("Join: %v", err)
	}
	if attachment.InstanceURL != srv.URL || attachment.DownloaderID != "dl-1" || attachment.Source != SourceManual || !attachment.JoinedAt.Equal(now.UTC()) {
		t.Fatalf("attachment = %+v", attachment)
	}
	if body["joinCode"] != "akj_code" || body["nodeName"] != "nas" || body["agentVersion"] != "0.3.0" || body["platform"] != "linux/amd64" {
		t.Fatalf("body = %v", body)
	}
	if jwk := body["nodePublicKey"].(map[string]any); jwk["x"] != key.PublicJWK().X || jwk["kty"] != "OKP" {
		t.Fatalf("nodePublicKey = %v", jwk)
	}
}

func TestJoinReportsTheRefusal(t *testing.T) {
	key := testKey(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"type":"https://airtrove.example/problems/invalid-join-code","detail":"The join code is unknown, used or expired."}`))
	}))
	defer srv.Close()
	_, err := Join(context.Background(), srv.Client(), key, srv.URL, "akj_used", NodeInfo{}, time.Now())
	var refused *JoinError
	if !errors.As(err, &refused) || refused.Status != http.StatusUnauthorized || !strings.HasSuffix(refused.Type, "/invalid-join-code") {
		t.Fatalf("Join error = %v", err)
	}
}

func TestSaveRecordsTheDownloaderItReplaced(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	store := OpenAttachments(dir)
	save := func(item Attachment) Attachment {
		t.Helper()
		if err := store.Save(item); err != nil {
			t.Fatalf("Save %+v: %v", item, err)
		}
		got, ok, err := store.ForInstance(item.InstanceURL)
		if err != nil || !ok {
			t.Fatalf("ForInstance(%q) = %v, %v", item.InstanceURL, ok, err)
		}
		return got
	}
	b := save(Attachment{InstanceURL: "https://b.example", DownloaderID: "d1", SessionURL: "wss://b.example/1", Source: SourceManual})
	if len(b.Replaced) != 0 {
		t.Fatalf("first save of b = %+v, want no replaced ids", b)
	}
	a1 := save(Attachment{InstanceURL: "https://a.example", DownloaderID: "d1", SessionURL: "wss://a.example/1", Source: SourceManual})
	if len(a1.Replaced) != 0 {
		t.Fatalf("first save of a = %+v, want no replaced ids", a1)
	}
	data, err := os.ReadFile(filepath.Join(dir, attachmentsFile))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), `"replaced"`) {
		t.Fatalf("attachments.json = %s, want no replaced key yet", data)
	}
	a2 := save(Attachment{InstanceURL: "https://A.example/", DownloaderID: "d2", SessionURL: "wss://a.example/2", Source: SourceManual})
	if a2.DownloaderID != "d2" || !slices.Equal(a2.Replaced, []string{"d1"}) {
		t.Fatalf("second save of a = %+v, want d2 replacing [d1]", a2)
	}
	a3 := save(Attachment{InstanceURL: "https://a.example", DownloaderID: "d3", SessionURL: "wss://a.example/3", Source: SourceManual})
	if !slices.Equal(a3.Replaced, []string{"d1", "d2"}) {
		t.Fatalf("third save of a = %+v, want replacing [d1 d2]", a3)
	}
	a3again := save(Attachment{InstanceURL: "https://a.example", DownloaderID: "d3", SessionURL: "wss://a.example/3b", Source: SourceManual})
	if !slices.Equal(a3again.Replaced, []string{"d1", "d2"}) {
		t.Fatalf("same downloader saved again = %+v, want replacing [d1 d2]", a3again)
	}
	a1again := save(Attachment{InstanceURL: "https://a.example", DownloaderID: "d1", SessionURL: "wss://a.example/1b", Source: SourceManual})
	if !slices.Equal(a1again.Replaced, []string{"d2", "d3"}) {
		t.Fatalf("d1 saved again = %+v, want replacing [d2 d3]", a1again)
	}
	bStill := save(Attachment{InstanceURL: "https://b.example", DownloaderID: "d1", SessionURL: "wss://b.example/2", Source: SourceManual})
	if len(bStill.Replaced) != 0 {
		t.Fatalf("b with the same downloader id = %+v, want no replaced ids", bStill)
	}
	if err := store.Save(b); err != nil {
		t.Fatal(err)
	}
	reopened := OpenAttachments(dir)
	gotA, ok, err := reopened.ForInstance("https://a.example")
	if err != nil || !ok || gotA.DownloaderID != "d1" || !slices.Equal(gotA.Replaced, []string{"d2", "d3"}) {
		t.Fatalf("reopened a = %+v ok=%v err=%v, want d1 replacing [d2 d3]", gotA, ok, err)
	}
	gotB, ok, err := reopened.ForInstance("https://b.example")
	if err != nil || !ok || len(gotB.Replaced) != 0 {
		t.Fatalf("reopened b = %+v ok=%v err=%v, want no replaced ids", gotB, ok, err)
	}
}

func TestAFailedSaveRecordsNothingReplaced(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, attachmentsFile)
	if err := os.WriteFile(path, []byte("not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	store := OpenAttachments(dir)
	if err := store.Save(Attachment{InstanceURL: "https://a.example", DownloaderID: "d2", SessionURL: "wss://a.example/2", Source: SourceManual}); err == nil {
		t.Fatal("Save = nil error, want a parse error")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "not json" {
		t.Fatalf("attachments.json = %q, want it unchanged", data)
	}
	if _, err := os.Stat(filepath.Join(dir, detachedFile)); !os.IsNotExist(err) {
		t.Fatalf("detached.json exists after a failed save: %v", err)
	}
}

func TestJoinRefusesAResponseBindingAnotherKey(t *testing.T) {
	key := testKey(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"downloaderId":"d","sessionUrl":"ws://x/s","nodeKeyThumbprint":"other"}`))
	}))
	defer srv.Close()
	if _, err := Join(context.Background(), srv.Client(), key, srv.URL, "akj", NodeInfo{}, time.Now()); err == nil {
		t.Fatal("a join binding another key succeeded")
	}
}

func testKey(t *testing.T) *Key {
	t.Helper()
	key, err := LoadOrCreateKey(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func verifyProof(t *testing.T, key *Key, proof string) (map[string]any, map[string]any) {
	t.Helper()
	parts := strings.Split(proof, ".")
	if len(parts) != 3 {
		t.Fatalf("proof %q is not a JWS", proof)
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatal(err)
	}
	public := key.private.Public().(ed25519.PublicKey)
	if !ed25519.Verify(public, []byte(parts[0]+"."+parts[1]), signature) {
		t.Fatal("the proof signature does not verify with the node key")
	}
	decode := func(segment string) map[string]any {
		data, err := base64.RawURLEncoding.DecodeString(segment)
		if err != nil {
			t.Fatal(err)
		}
		var out map[string]any
		if err := json.Unmarshal(data, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	return decode(parts[0]), decode(parts[1])
}

// [spec: downloads/nodes/version-and-commit-shown]
func TestJoinSendsTheCommitBesideTheVersion(t *testing.T) {
	key := testKey(t)
	now := time.Now()
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/downloaders/joins" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"downloaderId":      "dl-1",
			"sessionUrl":        "ws://" + r.Host + "/api/downloaders/dl-1/session",
			"nodeKeyThumbprint": key.Thumbprint(),
		})
	}))
	defer srv.Close()

	_, err := Join(context.Background(), srv.Client(), key, srv.URL, "akj_code", NodeInfo{
		NodeName:     "nas",
		AgentVersion: "1.2.0",
		AgentCommit:  "abc1234",
		Platform:     "linux/amd64",
	}, now)
	if err != nil {
		t.Fatalf("Join: %v", err)
	}
	if body["agentVersion"] != "1.2.0" || body["agentCommit"] != "abc1234" {
		t.Fatalf("join body = %v, want agentVersion 1.2.0 and agentCommit abc1234", body)
	}
}
