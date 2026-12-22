package hashcache

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

type fakeCache struct {
	*httptest.Server
	mu       sync.Mutex
	answers  []func(http.ResponseWriter)
	requests []cacheRequest
}

type cacheRequest struct {
	id, permit, ath, jti string
	body                 map[string]any
}

func problem(status int, code string) func(http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		w.WriteHeader(status)
		fmt.Fprintf(w, `{"type":"https://cloud.test/problems/%s","detail":"no"}`, code)
	}
}

func newFakeCache(t *testing.T, answers ...func(http.ResponseWriter)) *fakeCache {
	t.Helper()
	c := &fakeCache{answers: answers}
	c.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(r.Header.Get("DPoP"), ".")
		raw, _ := base64.RawURLEncoding.DecodeString(parts[1])
		var claims struct{ ATH, JTI, HTM, HTU string }
		_ = json.Unmarshal(raw, &claims)
		if claims.HTM != http.MethodPut || claims.HTU != "http://"+r.Host+r.URL.Path || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("bad request %s %v", r.URL, r.Header)
		}
		request := cacheRequest{id: path.Base(r.URL.Path), permit: r.Header.Get("Authorization"), ath: claims.ATH, jti: claims.JTI}
		_ = json.NewDecoder(r.Body).Decode(&request.body)
		c.mu.Lock()
		defer c.mu.Unlock()
		c.requests = append(c.requests, request)
		if len(c.answers) == 0 {
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"isVerified":true}`)
			return
		}
		answer := c.answers[0]
		c.answers = c.answers[1:]
		answer(w)
	}))
	t.Cleanup(c.Close)
	return c
}

func (c *fakeCache) seen() []cacheRequest {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]cacheRequest(nil), c.requests...)
}

func (c *fakeCache) ids() (ids []string) {
	for _, request := range c.seen() {
		ids = append(ids, request.id)
	}
	return ids
}

func testKey(t *testing.T) *node.Key {
	t.Helper()
	key, err := node.LoadOrCreateKey(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func start(t *testing.T, r *Reporter, permits ...protocol.PermitResult) (asked *atomic.Int32, stop func()) {
	t.Helper()
	asked = &atomic.Int32{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.Run(ctx, func(context.Context) error {
			n := int(asked.Add(1))
			if n > len(permits) {
				return errors.New("not connected")
			}
			go r.OnPermit(permits[n-1])
			return nil
		})
	}()
	stop = func() {
		cancel()
		<-done
	}
	t.Cleanup(stop)
	return asked, stop
}

func eventually(t *testing.T, what string, holds func() bool) {
	t.Helper()
	poll := time.NewTicker(2 * time.Millisecond)
	defer poll.Stop()
	deadline := time.After(5 * time.Second)
	for !holds() {
		select {
		case <-poll.C:
		case <-deadline:
			t.Fatalf("never: %s", what)
		}
	}
}

func keptIn(t *testing.T, dir string) int {
	t.Helper()
	kept, err := outbox{dir: dir}.list()
	if err != nil {
		t.Fatal(err)
	}
	return len(kept)
}

var film = Report{Size: 4, Hashes: []Hash{{Type: MD5, Value: "aa"}, {Type: Part4MMD5, Value: []string{"aa"}}}, TorrentFile: &TorrentFile{InfoHash: "bb", Path: "Film/film.mkv"}}

func permit(token string) protocol.PermitResult {
	return protocol.PermitResult{Type: protocol.TypePermitResult, Permit: token, ExpiresIn: 3600}
}

func keep(t *testing.T, r *Reporter, cache *fakeCache, ids ...string) {
	t.Helper()
	for _, id := range ids {
		if err := r.Keep(cache.URL+"/v1/hash-cache/reports/", id, film); err != nil {
			t.Fatal(err)
		}
	}
}

// [spec: downloads/hash-cache/reporting/reported]
func TestAReportGoesToTheCacheWithThePermitAndAProofThatNamesIt(t *testing.T) {
	cache := newFakeCache(t)
	dir := t.TempDir()
	r := NewReporter(Config{Dir: dir, Key: testKey(t)})
	asked, _ := start(t, r, permit("the.permit"))
	keep(t, r, cache, "r1", "r2")
	eventually(t, "both sent", func() bool { return len(cache.seen()) == 2 && keptIn(t, dir) == 0 })

	sum := sha256.Sum256([]byte("the.permit"))
	requests := cache.seen()
	for _, request := range requests {
		if request.permit != "DPoP the.permit" || request.ath != base64.RawURLEncoding.EncodeToString(sum[:]) {
			t.Fatalf("got %+v", request)
		}
	}
	if requests[0].jti == requests[1].jti {
		t.Fatal("two requests share a proof")
	}
	want := map[string]any{
		"size":        float64(4),
		"hashes":      []any{map[string]any{"type": "md5", "value": "aa"}, map[string]any{"type": "part4mMd5", "value": []any{"aa"}}},
		"torrentFile": map[string]any{"infoHash": "bb", "path": "Film/film.mkv"},
	}
	if !reflect.DeepEqual(requests[0].body, want) {
		t.Fatalf("sent %v", requests[0].body)
	}
	if asked.Load() != 1 {
		t.Fatalf("asked for %d permits", asked.Load())
	}
}

// [spec: downloads/hash-cache/reporting/report-retried]
func TestAReportThatCannotBeSentIsKeptAndSentAgainAsTheSame(t *testing.T) {
	for name, answer := range map[string]func(http.ResponseWriter){
		"outage":          problem(http.StatusServiceUnavailable, "service-unavailable"),
		"gateway":         func(w http.ResponseWriter) { w.WriteHeader(http.StatusBadGateway) },
		"blocked":         func(w http.ResponseWriter) { w.WriteHeader(http.StatusForbidden) },
		"clock":           problem(http.StatusUnauthorized, "invalid-dpop-proof"),
		"dead connection": func(http.ResponseWriter) { panic(http.ErrAbortHandler) },
	} {
		t.Run(name, func(t *testing.T) {
			cache := newFakeCache(t, answer)
			dir := t.TempDir()
			r := NewReporter(Config{Dir: dir, Key: testKey(t), FirstRetry: time.Millisecond})
			r.OnPermit(permit("p1"))
			start(t, r, permit("p2"))
			keep(t, r, cache, "r1")
			if strings.HasPrefix(name, "clock") {
				eventually(t, "asked again", func() bool { return len(cache.seen()) == 2 })
			}
			eventually(t, "sent again", func() bool { return keptIn(t, dir) == 0 })
			if ids := cache.ids(); !reflect.DeepEqual(ids, []string{"r1", "r1"}) {
				t.Fatalf("sent %v", ids)
			}
		})
	}
}

// [spec: downloads/hash-cache/reporting/report-waits]
func TestReportsWaitOutTheWriteLimitAndARestart(t *testing.T) {
	cache := newFakeCache(t, func(w http.ResponseWriter) {
		w.Header().Set("Retry-After", "3600")
		problem(http.StatusTooManyRequests, "write-limit-reached")(w)
	})
	dir, key := t.TempDir(), testKey(t)
	first := NewReporter(Config{Dir: dir, Key: key})
	first.OnPermit(permit("p1"))
	for _, id := range []string{"r1", "r2"} {
		keep(t, first, cache, id)
		if wait := first.flush(t.Context(), nil); wait < 59*time.Minute {
			t.Fatalf("the reporter tries again in %s", wait)
		}
	}
	if len(cache.seen()) != 1 || keptIn(t, dir) != 2 {
		t.Fatalf("%d requests, %d kept while the account may not write", len(cache.seen()), keptIn(t, dir))
	}

	second := NewReporter(Config{Dir: dir, Key: key})
	start(t, second, permit("p2"))
	eventually(t, "sent after the restart", func() bool { return keptIn(t, dir) == 0 })
	if ids := cache.ids(); !reflect.DeepEqual(ids, []string{"r1", "r1", "r2"}) {
		t.Fatalf("sent %v", ids)
	}
}

// [spec: downloads/hash-cache/reporting/permit-renewed]
func TestANewPermitIsAskedForWhenTheOldOneIsOverOrRefused(t *testing.T) {
	cache := newFakeCache(t, problem(http.StatusUnauthorized, "invalid-permit"))
	dir := t.TempDir()
	r := NewReporter(Config{Dir: dir, Key: testKey(t), FirstRetry: time.Millisecond})
	r.OnPermit(protocol.PermitResult{Permit: "over", ExpiresIn: 30})
	keep(t, r, cache, "r1")
	asked, _ := start(t, r, permit("p1"))
	eventually(t, "p1 refused", func() bool { return len(cache.seen()) == 1 })
	r.OnPermit(permit("p2"))
	eventually(t, "sent", func() bool { return keptIn(t, dir) == 0 })
	if requests := cache.seen(); requests[0].permit != "DPoP p1" || requests[1].permit != "DPoP p2" || asked.Load() != 1 {
		t.Fatalf("got %+v after asking %d times", requests, asked.Load())
	}
}

func TestARefusedPermitDoesNotTakeItsSuccessorWithIt(t *testing.T) {
	r := NewReporter(Config{Dir: t.TempDir(), Key: testKey(t)})
	r.OnPermit(permit("p1"))
	r.OnPermit(permit("p2"))
	r.settle(keptFile{path: filepath.Join(t.TempDir(), "r1.json")}, "p1", &refusal{status: http.StatusUnauthorized})
	if r.currentPermit() != "p2" {
		t.Fatalf("the reporter holds %q", r.currentPermit())
	}
}

func TestAPermitIsAskedForAgainOnceTheSessionIsBack(t *testing.T) {
	cache := newFakeCache(t)
	r := NewReporter(Config{Dir: t.TempDir(), Key: testKey(t)})
	keep(t, r, cache, "r1")
	asked := 0
	ask := func(context.Context) error {
		asked++
		return errors.New("not connected")
	}
	r.flush(t.Context(), ask)
	r.flush(t.Context(), ask)
	if asked != 1 {
		t.Fatalf("asked %d times without a session", asked)
	}
	r.OnWelcome()
	r.flush(t.Context(), ask)
	if asked != 2 {
		t.Fatalf("asked %d times once the session was back", asked)
	}
}

// [spec: downloads/hash-cache/reporting/turned-off]
func TestReportsAreDroppedOnceTheInstanceOrTheCacheWantsNone(t *testing.T) {
	cache := newFakeCache(t, problem(http.StatusForbidden, "reporting-off"), problem(http.StatusUnprocessableEntity, "validation-error"))
	dir := t.TempDir()
	r := NewReporter(Config{Dir: dir, Key: testKey(t)})
	_, stop := start(t, r, permit("p1"))
	keep(t, r, cache, "r1", "r2")
	eventually(t, "both dropped", func() bool { return len(cache.seen()) == 2 && keptIn(t, dir) == 0 })
	stop()

	keep(t, r, cache, "r3")
	r.OnPermit(protocol.PermitResult{Type: protocol.TypePermitResult, Refusal: "reporting-off"})
	if keptIn(t, dir) != 0 || r.currentPermit() != "" {
		t.Fatalf("%d reports kept after the instance refused", keptIn(t, dir))
	}
	keep(t, r, cache, "r4")
	if err := r.Discard(); err != nil || keptIn(t, dir) != 0 {
		t.Fatalf("%d kept, %v", keptIn(t, dir), err)
	}
}

func TestAReportRemovedWhileTheOutboxIsListedIsSkipped(t *testing.T) {
	dir := t.TempDir()
	write := func(id string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, id+reportSuffix), []byte(`{}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("gone")
	o := outbox{dir: dir, beforeInfo: func(name string) {
		if name == "gone.json" {
			if err := os.Remove(filepath.Join(dir, name)); err != nil {
				t.Fatal(err)
			}
		}
	}}
	kept, err := o.list()
	if err != nil || len(kept) != 0 {
		t.Fatalf("%d kept, %v", len(kept), err)
	}

	write("other")
	r := NewReporter(Config{Dir: dir, Key: testKey(t)})
	r.outbox.beforeInfo = func(name string) {
		if name == "other.json" {
			if err := os.Remove(filepath.Join(dir, name)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := r.Keep("https://cloud.test/v1/hash-cache/reports/", "new", film); err != nil {
		t.Fatal(err)
	}
	kept, err = outbox{dir: dir}.list()
	if err != nil || len(kept) != 1 || kept[0].id() != "new" {
		t.Fatalf("%d kept, %v", len(kept), err)
	}
}

func TestTheOldestReportMakesRoomForANewOne(t *testing.T) {
	dir := t.TempDir()
	o := outbox{dir: dir}
	at := time.Now().Add(-time.Hour)
	for i := range maxKeptReports {
		file := filepath.Join(dir, fmt.Sprintf("r%04d.json", i))
		if err := errors.Join(os.WriteFile(file, []byte(`{}`), 0o600), os.Chtimes(file, at, at.Add(time.Duration(i)*time.Second))); err != nil {
			t.Fatal(err)
		}
	}
	if err := o.keep("newest", keptReport{URL: "https://cloud.test", Body: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}
	kept, err := o.list()
	if err != nil || len(kept) != maxKeptReports || kept[0].id() != "r0001" || kept[len(kept)-1].id() != "newest" {
		t.Fatalf("%d kept, %v", len(kept), err)
	}
}

// [spec: downloads/hash-cache/reporting/report-retried]
func TestReportIDsAreStableUUIDs(t *testing.T) {
	id := ReportID("dl", "a/film.mkv")
	if !regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").MatchString(id) {
		t.Fatalf("not a UUID: %s", id)
	}
	if id != ReportID("dl", "a/film.mkv") {
		t.Fatal("the same file got two ids")
	}
	for _, other := range []string{ReportID("dl", "a/film2.mkv"), ReportID("dl2", "a/film.mkv"), ReportID("dl", "film.mkv")} {
		if other == id {
			t.Fatal("two files share an id")
		}
	}
}

func TestAReportThatCannotBeReadMakesWayForTheNext(t *testing.T) {
	cache := newFakeCache(t)
	dir := t.TempDir()
	broken := filepath.Join(dir, "broken.json")
	at := time.Now().Add(-time.Hour)
	if err := errors.Join(os.WriteFile(broken, []byte("{"), 0o600), os.Chtimes(broken, at, at)); err != nil {
		t.Fatal(err)
	}
	r := NewReporter(Config{Dir: dir, Key: testKey(t)})
	r.OnPermit(permit("p1"))
	keep(t, r, cache, "r1")
	r.flush(t.Context(), nil)
	if ids := cache.ids(); keptIn(t, dir) != 0 || !reflect.DeepEqual(ids, []string{"r1"}) {
		t.Fatalf("%d kept, sent %v", keptIn(t, dir), ids)
	}
}
