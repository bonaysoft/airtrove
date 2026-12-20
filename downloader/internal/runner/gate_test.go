package runner

import (
	"context"
	"testing"
	"time"
)

func TestNewGateNilForNonPositiveCap(t *testing.T) {
	if NewGate(0) != nil || NewGate(-1) != nil {
		t.Fatal("a non-positive cap must admit everything, so it has no gate")
	}
}

func TestGateAcquiresUpToItsCapAndQueuesTheRest(t *testing.T) {
	g := NewGate(2)
	if g == nil {
		t.Fatal("NewGate(2) returned nil")
	}
	if !g.TryAcquire() || !g.TryAcquire() {
		t.Fatal("two tasks must take the two slots")
	}
	if g.TryAcquire() {
		t.Fatal("a third task must not take a slot while both are held")
	}

	acquired := make(chan struct{})
	go func() {
		if err := g.Acquire(context.Background()); err != nil {
			t.Errorf("Acquire: %v", err)
			return
		}
		close(acquired)
	}()

	select {
	case <-acquired:
		t.Fatal("a queued task acquired a slot before one was released")
	case <-time.After(50 * time.Millisecond):
	}

	g.Release()
	select {
	case <-acquired:
	case <-time.After(time.Second):
		t.Fatal("a queued task did not acquire a slot after one was released")
	}
}

func TestGateAcquireHonorsCancellation(t *testing.T) {
	g := NewGate(1)
	if !g.TryAcquire() {
		t.Fatal("the single slot must be taken")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := g.Acquire(ctx); err != context.Canceled {
		t.Fatalf("Acquire with a canceled context = %v, want context.Canceled", err)
	}
}
