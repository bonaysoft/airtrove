package updater

import "time"

func WaitIdle(busy func() bool, cap, interval time.Duration) bool {
	deadline := time.Now().Add(cap)
	for !busy() {
		return true
	}
	for time.Now().Before(deadline) {
		time.Sleep(interval)
		if !busy() {
			return true
		}
	}
	return !busy()
}
