package auth

import (
	"sync"
	"time"
)

// limiter slows down guessing: each key may fail `burst` times in a row and
// earns one more attempt every `refill`. There is one bucket per client
// address and one shared by everybody, so that an attacker with many
// addresses is still bounded.
type limiter struct {
	mu      sync.Mutex
	buckets map[string]*bucket
}

type bucket struct {
	failures int
	last     time.Time
}

const (
	clientBurst  = 5
	clientRefill = 30 * time.Second
	globalBurst  = 30
	globalRefill = 10 * time.Second
	globalKey    = "\x00all"
	maxBuckets   = 10_000
)

func newLimiter() *limiter { return &limiter{buckets: map[string]*bucket{}} }

func (l *limiter) level(key string, refill time.Duration, now time.Time) *bucket {
	b := l.buckets[key]
	if b == nil {
		if len(l.buckets) >= maxBuckets {
			for k, old := range l.buckets {
				if k != globalKey && now.Sub(old.last) > time.Hour {
					delete(l.buckets, k)
				}
			}
		}
		b = &bucket{last: now}
		l.buckets[key] = b
	}
	if forgiven := int(now.Sub(b.last) / refill); forgiven > 0 && b.failures > 0 {
		b.failures = max(b.failures-forgiven, 0)
		b.last = now
	}
	return b
}

// blocked reports whether client must wait before another attempt.
func (l *limiter) blocked(client string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.level(client, clientRefill, now).failures >= clientBurst ||
		l.level(globalKey, globalRefill, now).failures >= globalBurst
}

// fail records a failed attempt.
func (l *limiter) fail(client string, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for key, refill := range map[string]time.Duration{client: clientRefill, globalKey: globalRefill} {
		b := l.level(key, refill, now)
		b.failures++
		b.last = now
	}
}
