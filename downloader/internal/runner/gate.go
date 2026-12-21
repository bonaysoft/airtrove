package runner

import "context"

type Gate struct {
	slots chan struct{}
}

func NewGate(cap int) *Gate {
	if cap <= 0 {
		return nil
	}
	return &Gate{slots: make(chan struct{}, cap)}
}

func (g *Gate) TryAcquire() bool {
	select {
	case g.slots <- struct{}{}:
		return true
	default:
		return false
	}
}

func (g *Gate) Acquire(ctx context.Context) error {
	select {
	case g.slots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (g *Gate) Release() {
	<-g.slots
}

func (g *Gate) Cap() int {
	if g == nil {
		return 0
	}
	return cap(g.slots)
}
