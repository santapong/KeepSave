package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/santapong/KeepSave/backend/internal/config"
)

func TestNativeRedirectRequiresTrustedOrigin(t *testing.T) {
	for _, origin := range []string{
		"", "http://vault.example.invalid", "https://", "https://:443",
		"https://operator@vault.example.invalid", "https://vault.example.invalid/path",
		"https://vault.example.invalid?query", "https://vault.example.invalid#fragment",
		"https://vault.example.invalid:", "https://vault.example.invalid:0", "https://vault.example.invalid:65536",
	} {
		if handler, err := nativeRedirectHandler(origin); err == nil || handler != nil {
			t.Errorf("invalid origin created a redirect handler: %q", origin)
		}
	}
}

func TestNativeRedirectUsesOnlyConfiguredAuthority(t *testing.T) {
	for _, tc := range []struct{ origin, host, path, want string }{
		{"https://vault.example.invalid", "vault.example.invalid", "/", "https://vault.example.invalid/"},
		{"https://vault.example.invalid:8443", "Vault.Example.Invalid:80", "/reports/a%2Fb?day=1&value=%2B", "https://vault.example.invalid:8443/reports/a%2Fb?day=1&value=%2B"},
		{"https://[::1]:9443", "[::1]:80", "/login", "https://[::1]:9443/login"},
		{"https://vault.example.invalid", "", "/", ""},
		{"https://vault.example.invalid", "other.example.invalid", "/login", ""},
		{"https://vault.example.invalid", "vault.example.invalid:8000", "/login", ""},
		{"https://vault.example.invalid", "vault.example.invalid", "http://other.example.invalid/login", ""},
		{"https://vault.example.invalid", "vault.example.invalid", "//other.example.invalid/path", ""},
		{"https://vault.example.invalid", "vault.example.invalid", "/%2Fother.example.invalid", ""},
		{"https://vault.example.invalid", "vault.example.invalid", "/%5Cother.example.invalid", ""},
		{"https://vault.example.invalid", "vault.example.invalid", "/reports/a%5Cb", ""},
		{"https://vault.example.invalid", "vault.example.invalid", "/reports/%0D", ""},
		{"https://vault.example.invalid", "vault.example.invalid", "/help/first%20steps", "https://vault.example.invalid/help/first%20steps"},
	} {
		handler, err := nativeRedirectHandler(tc.origin)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		req.Host = tc.host
		req.Header.Set("X-Forwarded-Host", "other.example.invalid")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		status := http.StatusMovedPermanently
		if tc.want == "" {
			status = http.StatusBadRequest
		}
		if status == http.StatusMovedPermanently && w.Body.Len() != 0 {
			t.Error("unexpected redirect response body")
		}
		if w.Code != status || w.Header().Get("Location") != tc.want {
			t.Errorf("host=%q path=%q: got %d %q", tc.host, tc.path, w.Code, w.Header().Get("Location"))
		}
	}
}

func TestNativeTLSConfiguration(t *testing.T) {
	for _, tc := range []struct {
		cert, key, redirect, origin bool
		valid                       bool
	}{
		{false, false, false, false, true}, // TLS terminated at the edge
		{false, false, true, true, false},
		{true, false, false, true, false},
		{false, true, false, true, false},
		{true, true, false, false, true},
		{true, true, true, false, false},
		{true, true, true, true, true},
	} {
		cfg := &config.Config{TLSRedirect: tc.redirect}
		if tc.cert {
			cfg.TLSCertFile = "server.crt"
		}
		if tc.key {
			cfg.TLSKeyFile = "server.key"
		}
		if tc.origin {
			cfg.Platform.ApplicationOrigin = "https://vault.example.invalid"
		}
		enabled, handler, err := nativeTLS(cfg)
		if (err == nil) != tc.valid || enabled != (tc.valid && tc.cert) || (handler != nil) != (tc.valid && tc.redirect) {
			t.Errorf("TLS configuration %+v gave enabled=%t, redirect=%t, error=%v", tc, enabled, handler != nil, err)
		}
	}
}

func TestNativeRedirectFailsWhenPortIsBusy(t *testing.T) {
	inUse, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer inUse.Close()
	handler, err := nativeRedirectHandler("https://vault.example.invalid")
	if err != nil {
		t.Fatal(err)
	}
	failed := make(chan error, 1)
	server, err := startHTTPRedirect(inUse.Addr().String(), handler, failed)
	if err == nil || server != nil {
		if server != nil {
			_ = server.Close()
		}
		t.Fatal("unavailable redirect listener must prevent successful startup")
	}
}
