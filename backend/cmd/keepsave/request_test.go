package main

import (
	"context"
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
			_, err := c.doRequest(endpoint{op: opImport, project: "sample"}, map[string]string{"key": "sample"})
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
		_, err := c.doRequest(endpoint{op: opLogin}, nil)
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

func TestOnlyApprovedEndpointsUseTheConfiguredAPI(t *testing.T) {
	for _, tc := range []struct {
		target         endpoint
		method, suffix string
	}{
		{endpoint{op: opLogin}, "POST", "/auth/login"},
		{endpoint{op: opDoctor}, "GET", "/operator/readiness"},
		{endpoint{op: opProjects}, "GET", "/projects"},
		{endpoint{op: opRead, project: "p-1", environment: "alpha"}, "GET", "/projects/p-1/secrets?environment=alpha"},
		{endpoint{op: opRead, project: "p-1", environment: "uat"}, "GET", "/projects/p-1/secrets?environment=uat"},
		{endpoint{op: opImport, project: "p-1"}, "POST", "/projects/p-1/env-import"},
		{endpoint{op: opExport, project: "p-1", environment: "prod"}, "GET", "/projects/p-1/env-export?environment=prod"},
		{endpoint{op: opPromote, project: "p-1"}, "POST", "/projects/p-1/promote"},
	} {
		method, target, err := tc.target.resolve("https://vault.example.invalid:8443/proxy/")
		if err != nil || method != tc.method || target != "https://vault.example.invalid:8443/proxy/api/v1"+tc.suffix {
			t.Fatalf("incorrect route for operation %d", tc.target.op)
		}
	}
}

func TestInvalidEndpointsFailBeforeTransport(t *testing.T) {
	client := &http.Client{Transport: syntheticTransport(func(*http.Request) (*http.Response, error) {
		t.Fatal("unexpected outbound request")
		return nil, nil
	})}
	// Provide both credential types. A missing human session must not make a
	// broken endpoint check look like a correctly rejected request.
	c := &CLI{apiURL: "https://vault.example.invalid", client: client, apiKey: "fixture", token: "fixture"}
	for _, ep := range []endpoint{
		{}, {op: opRead, project: "", environment: "alpha"}, {op: opRead, project: "p/2", environment: "alpha"},
		{op: opImport, project: "."}, {op: opPromote, project: ".."}, {op: opRead, project: "p%2f2", environment: "prod"},
		{op: opExport, project: "p", environment: "alpha&extra=1"}, {op: opRead, project: "p", environment: "unknown"},
	} {
		if _, _, err := ep.resolve(c.apiURL); err == nil {
			t.Fatal("invalid route resolved")
		}
		if _, err := c.doRequest(ep, nil); err == nil {
			t.Fatal("invalid route accepted")
		}
	}
	for _, base := range []string{"https://host.invalid:0", "https://host.invalid:65536", "https://host.invalid:",
		"https://host.invalid?query", "https://host.invalid#fragment", "https://host.invalid/../base", "https://host.invalid//other",
		"https://host.invalid/%2fbase", "http://untrusted.invalid"} {
		c.apiURL = base
		if _, err := directBase(base); err == nil {
			t.Fatal("invalid base resolved")
		}
		if _, err := c.doRequest(endpoint{op: opProjects}, nil); err == nil {
			t.Fatal("invalid base accepted")
		}
	}
}

func TestEndpointSelectsOnlyAcceptedCredentials(t *testing.T) {
	for _, tc := range []struct {
		route            endpoint
		hasKey, hasToken bool
		auth             string
	}{
		{endpoint{op: opLogin}, true, true, "anonymous"},
		{endpoint{op: opProjects}, true, true, "session"},
		{endpoint{op: opImport, project: "p"}, true, true, "session"},
		{endpoint{op: opExport, project: "p", environment: "alpha"}, true, true, "session"},
		{endpoint{op: opPromote, project: "p"}, true, true, "session"},
		{endpoint{op: opDoctor}, true, true, "session"},
		{endpoint{op: opRead, project: "p", environment: "alpha"}, true, true, "key"},
		{endpoint{op: opRead, project: "p", environment: "uat"}, false, true, "session"},
		{endpoint{op: opRead, project: "p", environment: "prod"}, true, false, "key"},
		{endpoint{op: opRead, project: "p", environment: "prod"}, false, false, "reject"},
		{endpoint{op: opProjects}, true, false, "reject"},
		{endpoint{op: opDoctor}, true, false, "reject"},
		{endpoint{op: opExport, project: "p", environment: "alpha"}, true, false, "reject"},
		{endpoint{op: opPromote, project: "p"}, true, false, "reject"},
		{endpoint{op: opImport, project: "p"}, true, false, "reject"},
	} {
		calls := 0
		c := &CLI{apiURL: "https://vault.example.invalid"}
		if tc.hasKey {
			c.apiKey = "fixture-key"
		}
		if tc.hasToken {
			c.token = "fixture-session"
		}
		c.client = &http.Client{Transport: syntheticTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			key := r.Header.Get("X-API-Key") != ""
			bearer := r.Header.Get("Authorization") != ""
			if tc.auth == "reject" || key != (tc.auth == "key") || bearer != (tc.auth == "session") {
				t.Errorf("mistaken credential type for operation %d", tc.route.op)
			}
			return &http.Response{StatusCode: 403, Body: http.NoBody}, nil
		})}
		res, err := c.sendDirect(context.Background(), tc.route, nil)
		if res != nil {
			res.Body.Close()
		}
		if tc.auth == "reject" {
			if calls != 0 || err == nil {
				t.Errorf("operation %d should have stopped locally", tc.route.op)
			}
		} else if calls != 1 || err != nil {
			t.Errorf("expected exactly one request on operation %d", tc.route.op)
		}
	}
}
