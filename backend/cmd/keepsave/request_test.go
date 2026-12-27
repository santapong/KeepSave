package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

// Exercise only this test's loopback endpoint with synthetic data.
func TestCLIRequestsStopAtTheConfiguredEndpoint(t *testing.T) {
	for _, status := range []int{301, 302, 303, 307, 308, 403, 500} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var requests atomic.Int32
			const marker = "synthetic-response-text"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				if r.URL.Path == "/other" {
					w.WriteHeader(http.StatusNoContent)
					return
				}
				if status < 400 {
					w.Header().Set("Location", "/other")
				}
				w.WriteHeader(status)
				fmt.Fprint(w, marker)
			}))
			defer server.Close()

			c := &CLI{apiURL: server.URL, client: server.Client(), apiKey: "fixture", token: "fixture"}
			_, err := c.doRequest(http.MethodPost, "/import", map[string]string{"key": "sample"})
			if err == nil || !strings.Contains(err.Error(), fmt.Sprint(status)) || strings.Contains(err.Error(), marker) {
				t.Fatal("expected a status-only error")
			}
			if err := c.cmdDoctor(nil); err == nil || !strings.Contains(err.Error(), fmt.Sprint(status)) || strings.Contains(err.Error(), marker) {
				t.Fatal("expected a status-only readiness error")
			}
			if requests.Load() != 2 {
				t.Fatalf("expected two direct requests, got %d", requests.Load())
			}
			if c.client.CheckRedirect != nil {
				t.Fatal("changed a caller-owned HTTP client")
			}
		})
	}
}

type syntheticTransport func(*http.Request) (*http.Response, error)

func (f syntheticTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestClientRequiresDirectTLSOrLoopback(t *testing.T) {
	for _, tc := range []struct {
		base  string
		valid bool
	}{
		{"https://vault.example.invalid", true}, {"http://127.0.0.1:8080", true},
		{"http://[::1]:8080", true}, {"http://localhost:8080", true},
		{"http://vault.example.invalid", false}, {"http://localhost.example.invalid", false},
		{"https://operator@vault.example.invalid", false}, {"https://", false}, {"file:///tmp", false},
	} {
		calls := 0
		client := &http.Client{Transport: syntheticTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			if r.Header.Get("Authorization") != "" || r.Header.Get("X-API-Key") != "" {
				t.Fatal("unexpected inherited credential on password login")
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
		})}
		c := &CLI{apiURL: tc.base, client: client, apiKey: "fixture", token: "fixture"}
		_, err := c.doRequest(http.MethodPost, "/api/v1/auth/login", nil)
		if (err == nil) != tc.valid || (calls == 1) != tc.valid {
			t.Errorf("unexpected transport decision for %s", tc.base)
		}
	}
}

func TestWorkloadEnvironmentExcludesInheritedAuthority(t *testing.T) {
	base := []string{"PATH=/usr/bin", envToken + "=fixture", envAPIKey + "=fixture", "keepsave_token=fixture", "OTHER=value"}
	safe := secretsToEnv(base, nil)
	if len(safe) != 2 || safe[0] != "PATH=/usr/bin" || safe[1] != "OTHER=value" || len(base) != 5 {
		t.Fatal("workload received parent authority or lost unrelated environment variables")
	}
	own := secretsToEnv(base, []interface{}{map[string]interface{}{"key": envAPIKey, "value": "workload-fixture"}})
	if len(own) != 3 || own[2] != envAPIKey+"=workload-fixture" {
		t.Fatal("explicitly scoped project entry missing")
	}
}

func TestLoginOutputRequiresExplicitCapture(t *testing.T) {
	c := &CLI{}
	if err := c.cmdLogin(nil); err == nil || !strings.Contains(err.Error(), "--print-token") {
		t.Fatal("login must explain private capture before prompting")
	}
}

func TestRunNeverInheritsCLICredentials(t *testing.T) {
	t.Setenv(envToken, "fixture")
	t.Setenv(envAPIKey, "fixture")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") == "" {
			t.Error("scoped key missing on the control request")
		}
		fmt.Fprint(w, `{"secrets":[{"key":"WORKLOAD_EXAMPLE","value":"selected"}]}`)
	}))
	defer srv.Close()
	c := &CLI{apiURL: srv.URL, client: srv.Client(), apiKey: os.Getenv(envAPIKey)}
	err := c.cmdRun([]string{"--project", "sample", "--", "sh", "-c", `test -z "${KEEPSAVE_TOKEN+x}" && test -z "${KEEPSAVE_API_KEY+x}" && test "$WORKLOAD_EXAMPLE" = selected`})
	if err != nil {
		t.Fatal("unexpected child environment")
	}
}
