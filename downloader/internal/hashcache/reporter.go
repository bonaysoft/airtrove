package hashcache

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

const (
	defaultFirstRetry = time.Minute
	defaultMaxRetry   = time.Hour
	permitAnswerWait  = time.Minute
	permitMargin      = time.Minute
	sendTimeout       = time.Minute
)

var finalRefusals = []string{"reporting-off", "account-required", "validation-error", "malformed-json"}

type Config struct {
	Dir        string
	Key        *node.Key
	HTTPClient *http.Client
	FirstRetry time.Duration
	Logger     *slog.Logger
}

type Reporter struct {
	cfg    Config
	outbox outbox
	wake   chan struct{}

	mu          sync.Mutex
	permit      string
	permitUntil time.Time
	askedAt     time.Time

	notBefore time.Time
	retry     time.Duration
}

func NewReporter(cfg Config) *Reporter {
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: sendTimeout}
	}
	if cfg.FirstRetry <= 0 {
		cfg.FirstRetry = defaultFirstRetry
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	return &Reporter{cfg: cfg, outbox: outbox{dir: cfg.Dir}, wake: make(chan struct{}, 1), retry: cfg.FirstRetry}
}

func (r *Reporter) Keep(reportsURL, id string, report Report) error {
	body, err := json.Marshal(report)
	if err != nil {
		return err
	}
	if err := r.outbox.keep(id, keptReport{URL: strings.TrimRight(reportsURL, "/") + "/" + id, Body: body}); err != nil {
		return err
	}
	r.nudge()
	return nil
}

func (r *Reporter) OnWelcome() {
	r.mu.Lock()
	r.askedAt = time.Time{}
	r.mu.Unlock()
	r.nudge()
}

func (r *Reporter) OnPermit(msg protocol.PermitResult) {
	r.mu.Lock()
	r.permit = msg.Permit
	r.permitUntil = time.Now().Add(time.Duration(msg.ExpiresIn)*time.Second - permitMargin)
	r.mu.Unlock()
	if msg.Refusal != "" {
		r.cfg.Logger.Info("the instance takes no hash reports; dropping those kept", "reason", msg.Refusal)
		if err := r.outbox.clear(); err != nil {
			r.cfg.Logger.Warn("cannot drop the kept hash reports", "error", err)
		}
	}
	r.nudge()
}

func (r *Reporter) Discard() error {
	return r.outbox.clear()
}

func (r *Reporter) nudge() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

type AskPermit func(ctx context.Context) error

func (r *Reporter) Run(ctx context.Context, ask AskPermit) {
	for ctx.Err() == nil {
		timer := time.NewTimer(r.flush(ctx, ask))
		select {
		case <-ctx.Done():
		case <-r.wake:
		case <-timer.C:
		}
		timer.Stop()
	}
}

func (r *Reporter) flush(ctx context.Context, ask AskPermit) time.Duration {
	for ctx.Err() == nil {
		if wait := time.Until(r.notBefore); wait > 0 {
			return wait
		}
		kept, err := r.outbox.list()
		if err != nil {
			r.cfg.Logger.Warn("cannot read the kept hash reports", "error", err)
			return defaultMaxRetry
		}
		if len(kept) == 0 {
			return defaultMaxRetry
		}
		report, err := r.outbox.read(kept[0])
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			r.cfg.Logger.Warn("cannot read a kept hash report", "error", err)
			r.drop(kept[0])
			continue
		}
		permit := r.currentPermit()
		if permit == "" {
			r.askPermit(ctx, ask)
			return permitAnswerWait
		}
		r.settle(kept[0], permit, r.send(ctx, permit, kept[0].id(), report))
	}
	return 0
}

func (r *Reporter) settle(file keptFile, permit string, err error) {
	var refused *refusal
	log := r.cfg.Logger.With("report", file.id())
	switch {
	case err == nil:
		r.retry = r.cfg.FirstRetry
		r.drop(file)
		return
	case errors.As(err, &refused) && refused.isFinal():
		log.Warn("the hash cache refused a report", "error", err)
		r.drop(file)
		return
	case errors.As(err, &refused) && refused.retryAfter > 0:
		r.notBefore = time.Now().Add(refused.retryAfter)
	default:
		if refused != nil && refused.status == http.StatusUnauthorized {
			r.forget(permit)
		}
		r.notBefore = time.Now().Add(r.retry)
		r.retry = min(r.retry*2, defaultMaxRetry)
		if err := r.outbox.moveLast(file, time.Now()); err != nil {
			log.Warn("cannot put a hash report off", "error", err)
		}
	}
	log.Info("keeping a hash report for later", "error", err, "retryIn", time.Until(r.notBefore).Round(time.Second).String())
}

func (r *Reporter) drop(file keptFile) {
	if err := os.Remove(file.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		r.cfg.Logger.Warn("cannot remove a hash report", "error", err)
		r.notBefore = time.Now().Add(defaultMaxRetry)
	}
}

func (r *Reporter) currentPermit() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if time.Now().After(r.permitUntil) {
		return ""
	}
	return r.permit
}

func (r *Reporter) forget(refused string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.permit == refused {
		r.permit = ""
	}
}

func (r *Reporter) askPermit(ctx context.Context, ask AskPermit) {
	r.mu.Lock()
	recently := time.Since(r.askedAt) < permitAnswerWait
	if !recently {
		r.askedAt = time.Now()
	}
	r.mu.Unlock()
	if recently {
		return
	}
	if err := ask(ctx); err != nil {
		r.cfg.Logger.Debug("cannot ask the instance for a permit yet", "error", err)
	}
}

func (r *Reporter) send(ctx context.Context, permit, id string, report keptReport) error {
	proof, err := r.cfg.Key.BoundProof(http.MethodPut, report.URL, permit, time.Now())
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, report.URL, bytes.NewReader(report.Body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "DPoP "+permit)
	req.Header.Set("DPoP", proof)
	req.Header.Set("Content-Type", "application/json")
	resp, err := r.cfg.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusCreated {
		var receipt struct {
			IsVerified bool `json:"isVerified"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&receipt)
		r.cfg.Logger.Info("reported a file's hashes", "report", id, "isNew", resp.StatusCode == http.StatusCreated, "isVerified", receipt.IsVerified)
		return nil
	}
	var problem struct {
		Type   string `json:"type"`
		Detail string `json:"detail"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&problem)
	seconds, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
	return &refusal{
		status:     resp.StatusCode,
		code:       problem.Type[strings.LastIndex(problem.Type, "/")+1:],
		detail:     problem.Detail,
		retryAfter: time.Duration(seconds) * time.Second,
	}
}

type refusal struct {
	status     int
	code       string
	detail     string
	retryAfter time.Duration
}

func (r *refusal) Error() string {
	return fmt.Sprintf("the hash cache answered %d %s: %s", r.status, r.code, r.detail)
}

func (r *refusal) isFinal() bool {
	return slices.Contains(finalRefusals, r.code)
}
