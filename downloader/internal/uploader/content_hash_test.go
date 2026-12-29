package uploader

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestHashForChallengeTakesTheBytesTheSeedSelectsUpToTheEnd(t *testing.T) {
	path := filepath.Join(t.TempDir(), "track.flac")
	if err := os.WriteFile(path, []byte("0123456789"), 0o644); err != nil {
		t.Fatal(err)
	}
	hash, err := HashForChallenge(path, 10, "0000000000000011", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if hash.SHA1 != "87ACEC17CD9DCD20A716CC2CF67417B71C8A7016" {
		t.Fatalf("unexpected SHA-1 %s", hash.SHA1)
	}
	if hash.Proof != base64.StdEncoding.EncodeToString([]byte("789")) {
		t.Fatalf("expected the bytes from offset 17 %% 10 to the end, got %s", hash.Proof)
	}
	if _, err := HashForChallenge(path, 11, "0000000000000011", nil, nil); err == nil {
		t.Fatal("expected a file whose size changed to be refused")
	}
}

func TestOpenUploadChallengeReadsTheChallengeAndToleratesAnInstanceWithoutOne(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer upl" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/old" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"challenge":{"seed":"00000000000000ff","ticket":"t-1"}}`))
	}))
	defer srv.Close()
	u := New(Config{HTTPClient: srv.Client()})

	challenge, err := u.OpenUploadChallenge(context.Background(), srv.URL+"/new", "upl")
	if err != nil || challenge == nil || challenge.Seed != "00000000000000ff" || challenge.Ticket != "t-1" {
		t.Fatalf("expected the challenge, got %+v err=%v", challenge, err)
	}
	challenge, err = u.OpenUploadChallenge(context.Background(), srv.URL+"/old", "upl")
	if err != nil || challenge != nil {
		t.Fatalf("expected no challenge from an instance without the endpoint, got %+v err=%v", challenge, err)
	}
}
