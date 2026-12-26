package config

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func setenv(t *testing.T, kv map[string]string) {
	t.Helper()
	for k, v := range kv {
		t.Setenv(k, v)
	}
}

func goodKey() string {
	k := make([]byte, 32)
	for i := range k {
		k[i] = byte(i)
	}
	return base64.StdEncoding.EncodeToString(k)
}

func TestLoad_Defaults(t *testing.T) {
	setenv(t, map[string]string{
		"DATABASE_URL": "postgres://u:p@db/k?sslmode=require",
		"MASTER_KEY":   goodKey(),
		"JWT_SECRET":   "secret",
	})
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.KeyProvider != "env" {
		t.Errorf("KeyProvider = %q, want env", cfg.KeyProvider)
	}
	if cfg.Env != "development" {
		t.Errorf("Env = %q, want development", cfg.Env)
	}
	if cfg.Port != "8080" {
		t.Errorf("Port = %q, want 8080", cfg.Port)
	}
	if cfg.AuditLogRetentionDays != 365 {
		t.Errorf("retention = %d, want 365", cfg.AuditLogRetentionDays)
	}
	if len(cfg.MasterKey) != 32 {
		t.Errorf("MasterKey len = %d, want 32", len(cfg.MasterKey))
	}
	if !cfg.PromotionsEnabled {
		t.Error("PromotionsEnabled = false, want true by default")
	}
}

func TestLoad_PromotionsEnabledFlag(t *testing.T) {
	base := map[string]string{
		"DATABASE_URL": "postgres://u:p@db/k?sslmode=require",
		"MASTER_KEY":   goodKey(),
		"JWT_SECRET":   "secret",
	}
	cases := []struct {
		name    string
		value   string
		want    bool
		wantErr bool
	}{
		{"explicit false", "false", false, false},
		{"zero", "0", false, false},
		{"explicit true", "true", true, false},
		{"one", "1", true, false},
		{"unset defaults to enabled", "", true, false},
		{"malformed value fails boot", "banana", false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			setenv(t, base)
			if tc.value != "" {
				t.Setenv("KEEPSAVE_PROMOTIONS_ENABLED", tc.value)
			}
			cfg, err := Load()
			if tc.wantErr {
				if err == nil || !strings.Contains(err.Error(), "KEEPSAVE_PROMOTIONS_ENABLED") {
					t.Fatalf("err = %v, want error naming KEEPSAVE_PROMOTIONS_ENABLED", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if cfg.PromotionsEnabled != tc.want {
				t.Errorf("PromotionsEnabled = %v, want %v", cfg.PromotionsEnabled, tc.want)
			}
		})
	}
}

func TestLoad_ProdLockdown(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
		want string
	}{
		{
			name: "cors wildcard rejected",
			env: map[string]string{
				"DATABASE_URL": "postgres://u:p@db/k?sslmode=require",
				"MASTER_KEY":   goodKey(),
				"JWT_SECRET":   strings.Repeat("x", 32),
				"KEEPSAVE_ENV": "production",
				"CORS_ORIGINS": "*",
			},
			want: "CORS_ORIGINS=*",
		},
		{
			name: "sslmode disable rejected",
			env: map[string]string{
				"DATABASE_URL": "postgres://u:p@db/k?sslmode=disable",
				"MASTER_KEY":   goodKey(),
				"JWT_SECRET":   strings.Repeat("x", 32),
				"KEEPSAVE_ENV": "production",
				"CORS_ORIGINS": "https://app.example.com",
			},
			want: "sslmode=disable",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			setenv(t, tc.env)
			_, err := Load()
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want contains %q", err, tc.want)
			}
		})
	}
}

func TestLoad_ProdRejectsLeakedDevMasterKey(t *testing.T) {
	setenv(t, map[string]string{
		"DATABASE_URL": "postgres://u:p@db/k?sslmode=require",
		"MASTER_KEY":   "43uH/WMSJGjGgaJseq39Mt0h5eAoGgElK3k53ddRZMM=",
		"JWT_SECRET":   strings.Repeat("x", 32),
		"KEEPSAVE_ENV": "production",
		"CORS_ORIGINS": "https://app.example.com",
	})
	_, err := Load()
	if err == nil || !strings.Contains(err.Error(), "development key") {
		t.Fatalf("err = %v, want contains \"development key\"", err)
	}
}

func TestLoad_ProdRejectsShortJWTSecret(t *testing.T) {
	setenv(t, map[string]string{
		"DATABASE_URL": "postgres://u:p@db/k?sslmode=require",
		"MASTER_KEY":   goodKey(),
		"JWT_SECRET":   "too-short",
		"KEEPSAVE_ENV": "production",
		"CORS_ORIGINS": "https://app.example.com",
	})
	_, err := Load()
	if err == nil || !strings.Contains(err.Error(), "JWT_SECRET must be at least") {
		t.Fatalf("err = %v, want JWT_SECRET length error", err)
	}
}

func TestLoad_DevAllowsShortJWTAndDevMasterKey(t *testing.T) {
	setenv(t, map[string]string{
		"DATABASE_URL": "postgres://u:p@db/k?sslmode=disable",
		"MASTER_KEY":   "43uH/WMSJGjGgaJseq39Mt0h5eAoGgElK3k53ddRZMM=",
		"JWT_SECRET":   "dev-jwt-secret-change-me",
	})
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load (dev): %v", err)
	}
	if cfg.Env != "development" {
		t.Errorf("Env = %q, want development", cfg.Env)
	}
}

func TestLoad_KMSProviderSkipsEnvKey(t *testing.T) {
	setenv(t, map[string]string{
		"DATABASE_URL":            "postgres://u:p@db/k?sslmode=require",
		"JWT_SECRET":              "s",
		"KEEPSAVE_KEY_PROVIDER":   "awskms",
		"KEEPSAVE_KMS_KEY_ID":     "alias/keepsave",
		"KEEPSAVE_KMS_CIPHERTEXT": "AAA",
	})
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.KeyProvider != "awskms" {
		t.Errorf("KeyProvider = %q", cfg.KeyProvider)
	}
	if cfg.MasterKey != nil {
		t.Errorf("MasterKey should be nil for KMS provider, got %d bytes", len(cfg.MasterKey))
	}
}

func TestLoadVaultOrigin(t *testing.T) {
	for _, tc := range []struct {
		name, env, address string
		wantError          bool
	}{
		{"production HTTPS", "production", "https://vault.example.invalid:8200/", false},
		{"production plaintext", "production", "http://vault.example.invalid:8200", true},
		{"production missing host", "production", "https://", true},
		{"production URL credentials", "production", "https://fixture@vault.example.invalid", true},
		{"production path", "production", "https://vault.example.invalid/path", true},
		{"production query", "production", "https://vault.example.invalid?fixture=1", true},
		{"production fragment", "production", "https://vault.example.invalid#fixture", true},
		{"development local client", "development", "http://127.0.0.1:8200", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setenv(t, map[string]string{
				"DATABASE_URL": "postgres://u:p@db/k?sslmode=verify-full",
				"JWT_SECRET":   strings.Repeat("x", 32), "CORS_ORIGINS": "https://app.example.invalid",
				"KEEPSAVE_ENV": tc.env, "KEEPSAVE_KEY_PROVIDER": "vault", "VAULT_ADDR": tc.address,
			})
			cfg, err := Load()
			if tc.wantError {
				if err == nil || !strings.Contains(err.Error(), "VAULT_ADDR") {
					t.Fatalf("expected VAULT_ADDR error, got %v", err)
				}
				return
			}
			if err != nil || cfg.VaultAddr != tc.address {
				t.Fatalf("valid origin was rejected or modified: %v", err)
			}
		})
	}
}

func TestProductionVaultClientVerifiesTLSAndRefusesRedirect(t *testing.T) {
	var destinationCalls atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		destinationCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer destination.Close()
	vault := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer vault.Close()

	client := (&Config{Env: "production"}).VaultHTTPClient()
	if res, err := client.Get(vault.URL); err == nil {
		res.Body.Close()
		t.Fatal("production client accepted untrusted TLS certificate")
	}
	client.Transport = vault.Client().Transport // Trust only the fixture CA for the redirect check.
	res, err := client.Get(vault.URL)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusTemporaryRedirect || destinationCalls.Load() != 0 {
		t.Fatal("production client followed the Vault redirect")
	}
	if (&Config{Env: "development"}).VaultHTTPClient().CheckRedirect != nil {
		t.Fatal("development client must retain the default redirect behavior")
	}
}
