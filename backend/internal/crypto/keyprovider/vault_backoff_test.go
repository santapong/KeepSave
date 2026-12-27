package keyprovider

import (
	"context"
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

func TestVaultBackoffBounds(t *testing.T) {
	for _, tc := range []struct {
		name        string
		base, limit time.Duration
		attempt     int
		want        time.Duration
	}{
		{"initial", 200 * time.Millisecond, 5 * time.Second, 1, 200 * time.Millisecond},
		{"growth", 200 * time.Millisecond, 5 * time.Second, 3, 800 * time.Millisecond},
		{"capped", 200 * time.Millisecond, 5 * time.Second, 6, 5 * time.Second},
		{"large base", 10, 4, 1, 4},
		{"odd ceiling", 3, 5, 2, 5},
		{"before first attempt", 1, 10, 0, 0},
		{"invalid cap", 1, 0, 1, 0},
		{"invalid base", -1, 10, 1, 0},
		{"large attempt", 1, math.MaxInt64, math.MaxInt, math.MaxInt64},
		{"largest duration", math.MaxInt64, math.MaxInt64, 1, math.MaxInt64},
		{"overflow before doubling", math.MaxInt64/2 + 1, math.MaxInt64, 2, math.MaxInt64},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := VaultProvider{retry: vaultRetryConfig{baseDelay: tc.base, maxDelay: tc.limit}}
			if got := p.backoffLimit(tc.attempt); got != tc.want {
				t.Fatalf("limit=%v want %v", got, tc.want)
			}
			if got := p.backoff(tc.attempt); got < 0 || got > tc.want {
				t.Fatalf("delay=%v outside [0,%v]", got, tc.want)
			}
		})
	}
}

func TestVaultBackoffPreCanceled(t *testing.T) {
	client := &countingHTTP{inner: &fakeHTTP{status: 503}}
	p := &VaultProvider{http: client, addr: "https://vault.example.invalid", retry: vaultRetryConfig{maxAttempts: 4, budget: time.Second}}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := p.GetMasterKey(ctx)
	if !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "after 0 attempt(s)") || client.calls != 0 {
		t.Fatalf("expected cancellation before contact, calls=%d, error=%v", client.calls, err)
	}
}
