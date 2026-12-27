package main

import (
	"context"
	"crypto/tls"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/santapong/KeepSave/backend/internal/api"
	"github.com/santapong/KeepSave/backend/internal/auth"
	"github.com/santapong/KeepSave/backend/internal/config"
	"github.com/santapong/KeepSave/backend/internal/crypto"
	"github.com/santapong/KeepSave/backend/internal/crypto/keyprovider"
	"github.com/santapong/KeepSave/backend/internal/events"
	"github.com/santapong/KeepSave/backend/internal/logging"
	"github.com/santapong/KeepSave/backend/internal/metrics"
	"github.com/santapong/KeepSave/backend/internal/plugins"
	"github.com/santapong/KeepSave/backend/internal/policy"
	"github.com/santapong/KeepSave/backend/internal/repository"
	"github.com/santapong/KeepSave/backend/internal/service"
	"github.com/santapong/KeepSave/backend/internal/tracing"
	"github.com/santapong/KeepSave/backend/internal/vault"
	"github.com/santapong/KeepSave/backend/internal/version"
	"github.com/santapong/KeepSave/backend/migrations"
)

// shutdownGracePeriod bounds how long the server waits for in-flight
// requests to complete after receiving SIGTERM/SIGINT. Kubernetes default
// terminationGracePeriodSeconds is 30s; we match it.
const shutdownGracePeriod = 30 * time.Second

func main() {
	logger := logging.NewLogger(os.Stdout, logging.LevelInfo)

	cfg, err := config.Load()
	if err != nil {
		logger.Error("failed to load config", map[string]interface{}{"error": err.Error()})
		os.Exit(1)
	}

	tlsEnabled, redirect, err := nativeTLS(cfg)
	if err != nil {
		logger.Error("invalid native TLS configuration", map[string]interface{}{"error": err.Error()})
		os.Exit(1)
	}

	db, dialect, err := repository.NewDBWithPool(cfg.DatabaseURL, repository.PoolOptions{
		MaxOpen: cfg.DBMaxOpenConns, MaxIdle: cfg.DBMaxIdleConns,
	})
	if err != nil {
		logger.Error("failed to connect to database", map[string]interface{}{"error": err.Error()})
		os.Exit(1)
	}
	defer db.Close()

	logger.Info("connected to database", map[string]interface{}{"type": string(dialect.DBType())})

	// Prefer on-disk migrations when the directory exists (local runs and the
	// Docker image copy them); fall back to the copy embedded in the binary
	// for hosts that deploy only the executable (e.g. Vercel's Go runtime).
	var migrationsSource fs.FS = migrations.FS
	if _, err := os.Stat("migrations"); err == nil {
		migrationsSource = os.DirFS("migrations")
	}
	if err := repository.RunMigrationsFS(db, dialect, migrationsSource); err != nil {
		logger.Error("failed to run migrations", map[string]interface{}{"error": err.Error()})
		os.Exit(1)
	}
	logger.Info("migrations completed successfully", nil)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	masterKey, err := resolveMasterKey(ctx, cfg)
	cancel()
	if err != nil {
		logger.Error("failed to resolve master key", map[string]interface{}{"provider": cfg.KeyProvider, "error": err.Error()})
		os.Exit(1)
	}
	cryptoSvc, err := crypto.NewService(masterKey)
	crypto.SecureZero(masterKey)
	if err != nil {
		logger.Error("failed to create crypto service", map[string]interface{}{"error": err.Error()})
		os.Exit(1)
	}
	logger.Info("master key resolved", map[string]interface{}{"provider": cfg.KeyProvider})

	jwtService := auth.NewJWTService(cfg.JWTSecret)
	// RS256/JWKS (ADR-0008): load or self-heal the signing key and switch token
	// signing to RS256. JWT_ALG_VERIFY controls accepted verification algs during
	// the HS256->RS256 cutover (default "RS256,HS256"; set "RS256" once HS256
	// tokens have aged out).
	jwtKeystore, err := auth.LoadOrInit(cryptoSvc, repository.NewJWTKeyRepository(db, dialect))
	if err != nil {
		logger.Error("failed to load JWT keystore", map[string]interface{}{"error": err.Error()})
		os.Exit(1)
	}
	jwtService.EnableRS256(jwtKeystore, parseAlgVerify(os.Getenv("JWT_ALG_VERIFY")))
	logger.Info("JWT signing initialized", map[string]interface{}{"alg": "RS256", "jwks": true})

	appMetrics := metrics.NewAppMetrics()
	// Surface audit-emission outcomes to metrics (A-06) without coupling the
	// service layer to the metrics package.
	service.SetAuditObserver(func(action string, ok bool) {
		appMetrics.AuditEventsTotal.Inc(action)
		if !ok {
			appMetrics.AuditEmitFailures.Inc(action)
		}
	})
	tracer := tracing.NewTracer("keepsave-api")

	eventBus := events.NewBus(db, dialect)
	pluginRegistry := plugins.NewRegistry(db, dialect)

	userRepo := repository.NewUserRepository(db, dialect)
	projectRepo := repository.NewProjectRepository(db, dialect)
	envRepo := repository.NewEnvironmentRepository(db, dialect)
	secretRepo := repository.NewSecretRepository(db, dialect)
	apikeyRepo := repository.NewAPIKeyRepository(db, dialect)
	auditRepo := repository.NewAuditRepository(db, dialect)
	// Enable the tamper-evident audit hash chain (ADR-0019). The key is derived
	// from the master key and never leaves internal/crypto.
	auditRepo.SetChainKey(cryptoSvc.DeriveAuditChainKey())
	if broken, err := auditRepo.VerifyChain(); err != nil || broken != nil {
		logger.Error("audit chain verification failed; refusing startup", nil)
		os.Exit(1)
	}
	promotionRepo := repository.NewPromotionRepository(db, dialect)
	_ = repository.NewSecretVersionRepository(db, dialect)
	orgRepo := repository.NewOrganizationRepository(db, dialect)
	templateRepo := repository.NewTemplateRepository(db, dialect)
	depRepo := repository.NewDependencyRepository(db, dialect)

	ssoRepo := repository.NewSSORepository(db, dialect)
	complianceRepo := repository.NewComplianceRepository(db, dialect)
	backupRepo := repository.NewBackupRepository(db, dialect)
	accessPolicyRepo := repository.NewAccessPolicyRepository(db, dialect)
	oauthRepo := repository.NewOAuthRepository(db, dialect)
	appRepo := repository.NewApplicationRepository(db, dialect)

	attemptsRepo := repository.NewAuthAttemptsRepository(db, dialect)
	authService := service.NewAuthService(userRepo, attemptsRepo, auditRepo, jwtService)
	sessions := service.NewSessionService(db, dialect, jwtService, auditRepo)
	jwtService.EnableHumanSessions(sessions)
	authService.EnableSessions(sessions)
	operatorAdmins := repository.NewPlatformAdminRepository(db, dialect, auditRepo)
	var versionedVault *vault.Service
	if dialect.DBType() == repository.DBTypePostgres {
		var unenrolled int
		if err = db.QueryRow(`SELECT COUNT(*) FROM projects WHERE deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM vault_projects WHERE project_id=projects.id)`).Scan(&unenrolled); err != nil || unenrolled > 0 {
			logger.Error("versioned vault enrollment required before traffic; drain old binaries and run keepsave-vault -action baseline", map[string]interface{}{"unenrolled_projects": unenrolled})
			os.Exit(1)
		}
		versionedVault = vault.New(db, cryptoSvc, func(ctx context.Context, tx *sql.Tx, p policy.Principal, action policy.Action, r policy.Resource) (policy.Decision, error) {
			return (policy.Evaluator{Store: repository.AuthorityStore{DB: tx, Dialect: dialect, RequireHumanSession: true}}).Authorize(ctx, p, action, r)
		}, auditRepo)
	}
	projectService := service.NewProjectService(projectRepo, envRepo, auditRepo, cryptoSvc)
	projectService.EnableSessions(sessions)
	secretService := service.NewSecretService(secretRepo, projectRepo, envRepo, auditRepo, cryptoSvc)
	apikeyService := service.NewAPIKeyService(apikeyRepo, projectRepo, auditRepo)
	apikeyService.EnableSessions(sessions)
	promotionService := service.NewPromotionService(promotionRepo, secretRepo, projectRepo, envRepo, auditRepo, cryptoSvc)
	keyRotationService := service.NewKeyRotationService(projectRepo, secretRepo, envRepo, auditRepo, cryptoSvc)
	webhookService := service.NewWebhookService(auditRepo)
	orgService := service.NewOrganizationService(orgRepo, auditRepo)
	orgService.EnableSessions(sessions)
	templateService := service.NewTemplateService(templateRepo, secretRepo, projectRepo, envRepo, auditRepo, cryptoSvc)
	templateService.EnableSessions(sessions)
	envFileService := service.NewEnvFileService(secretRepo, projectRepo, envRepo, auditRepo, cryptoSvc)
	if versionedVault != nil {
		projectService.EnableVault(versionedVault)
		promotionService.EnableVault(versionedVault)
		secretService.EnableVault(versionedVault)
		keyRotationService.EnableVault(versionedVault)
		templateService.EnableVault(versionedVault)
		envFileService.EnableVault(versionedVault)
	}
	depService := service.NewDependencyService(depRepo, secretRepo, projectRepo, envRepo, cryptoSvc)

	ssoService := service.NewSSOService(ssoRepo, orgRepo, auditRepo, cryptoSvc)
	complianceService := service.NewComplianceService(complianceRepo, auditRepo, orgRepo)
	backupService := service.NewBackupService(backupRepo, secretRepo, auditRepo, cryptoSvc)
	policyService := service.NewSecretPolicyService(db, dialect, auditRepo)

	leaseService := service.NewLeaseService(db, dialect, auditRepo)
	leaseService.EnableSessions(sessions)
	agentAnalyticsSvc := service.NewAgentAnalyticsService(db, dialect)

	// Short-lived agent tokens + JWT denylist (ADR-0021). Seed the revocation
	// cache from the table at boot, then attach it to the JWT verifier.
	// Agent tokens consult current issuance/parent/lease authority; human
	// tokens use the separate database-backed session verifier.
	tokenDenylist := repository.NewTokenDenylistRepository(db, dialect)
	if err := tokenDenylist.RefreshCache(); err != nil {
		logger.Error("failed to seed token denylist cache", map[string]interface{}{"error": err.Error()})
		os.Exit(1)
	}
	jwtService.EnableDenylist(tokenDenylist)
	agentTokenService := service.NewAgentTokenService(jwtService, leaseService, tokenDenylist, auditRepo)

	oauthService := service.NewOAuthService(oauthRepo, userRepo, orgRepo, auditRepo)

	appService := service.NewApplicationService(appRepo, auditRepo)
	feedbackService := service.NewFeedbackService(cfg.FeedbackGitHubToken, cfg.FeedbackGitHubRepo, auditRepo)

	authHandler := api.NewAuthHandler(authService)
	socialService := service.NewSocialAuthService(cfg.SocialAuth, repository.NewSocialAuthRepository(db, dialect), auditRepo, jwtService)
	socialService.EnableSessions(sessions)
	authHandler.SetSocial(api.NewSocialAuthHandler(socialService))
	projectHandler := api.NewProjectHandler(projectService)
	secretHandler := api.NewSecretHandler(secretService)
	apikeyHandler := api.NewAPIKeyHandler(apikeyService)
	promotionHandler := api.NewPromotionHandler(promotionService)
	keyRotationHandler := api.NewKeyRotationHandler(keyRotationService)
	webhookHandler := api.NewWebhookHandler(webhookService, projectRepo)
	versionHandler := api.NewVersionHandler(repository.NewSecretVersionRepository(db, dialect), secretRepo, projectRepo, cryptoSvc)
	versionHandler.EnableVault(versionedVault)
	healthHandler := api.NewHealthHandler(db)
	orgHandler := api.NewOrganizationHandler(orgService)
	templateHandler := api.NewTemplateHandler(templateService)
	envFileHandler := api.NewEnvFileHandler(envFileService)
	depHandler := api.NewDependencyHandler(depService)

	metricsHandler := api.NewMetricsHandler(appMetrics, tracer)
	openAPIHandler := api.NewOpenAPIHandler()
	enterpriseHandler := api.NewEnterpriseHandler(ssoService, complianceService, backupService, policyService)
	agentHandler := api.NewAgentHandler(leaseService, agentAnalyticsSvc, agentTokenService)
	platformHandler := api.NewPlatformHandler(eventBus, pluginRegistry, accessPolicyRepo)
	oauthHandler := api.NewOAuthHandler(oauthService, jwtKeystore)
	applicationHandler := api.NewApplicationHandler(appService)

	// ADR-0006: embed widget origin allow-list.
	embedHandler := api.NewEmbedHandler(projectService)
	feedbackHandler := api.NewFeedbackHandler(feedbackService)

	if !cfg.PromotionsEnabled {
		logger.Info("promotions disabled by kill switch (KEEPSAVE_PROMOTIONS_ENABLED=false); /promote and /approve will return 503", nil)
	}
	if !feedbackService.Enabled() {
		logger.Info("feedback disabled (FEEDBACK_GITHUB_TOKEN empty); POST /feedback will return 503", nil)
	}
	logger.Info("platform roles use operator-issued database grants", nil)

	dependencies := api.Dependencies{
		CoreRelease:          true,
		OperatorAdminChecker: operatorAdmins,
		SessionHandler:       api.NewSessionHandler(sessions),
		RecoveryHandler:      api.NewRecoveryHandler(versionedVault),
		CORSOrigins:          cfg.CORSOrigins,
		PromotionsEnabled:    cfg.PromotionsEnabled,
		PlatformAdminEmails:  cfg.PlatformAdminEmails,
		TrustedProxies:       cfg.TrustedProxies,
		JWTService:           jwtService,
		APIKeyRepo:           apikeyRepo,
		ProjectRepo:          projectRepo,
		AuthHandler:          authHandler,
		ProjectHandler:       projectHandler,
		SecretHandler:        secretHandler,
		APIKeyHandler:        apikeyHandler,
		PromotionHandler:     promotionHandler,
		KeyRotationHandler:   keyRotationHandler,
		WebhookHandler:       webhookHandler,
		VersionHandler:       versionHandler,
		HealthHandler:        healthHandler,
		OrgHandler:           orgHandler,
		TemplateHandler:      templateHandler,
		EnvFileHandler:       envFileHandler,
		DepHandler:           depHandler,
		MetricsHandler:       metricsHandler,
		EnterpriseHandler:    enterpriseHandler,
		AgentHandler:         agentHandler,
		PlatformHandler:      platformHandler,
		OpenAPIHandler:       openAPIHandler,
		OAuthHandler:         oauthHandler,
		ApplicationHandler:   applicationHandler,
		EmbedHandler:         embedHandler,
		FeedbackHandler:      feedbackHandler,
		AppMetrics:           appMetrics,
		Tracer:               tracer,
		DB:                   db,
		Logger:               logger,
		DisableLocalMCP:      true,
	}
	if err := configurePlatform(&dependencies, cfg, db, dialect, cryptoSvc, auditRepo, versionedVault, sessions); err != nil {
		logger.Error("platform configuration is invalid; refusing startup", nil)
		os.Exit(1)
	}
	router := api.NewRouter(dependencies)

	// Background workers (pruner, etc.) share a context that the signal
	// handler cancels at shutdown so they exit cleanly with the HTTP server.
	bgCtx, cancelBackground := context.WithCancel(context.Background())
	defer cancelBackground()

	// Audit-log retention: delete rows older than AUDIT_LOG_RETENTION_DAYS
	// once on startup and every 24h thereafter. The goroutine exits when
	// the context is cancelled or when retention is disabled (days <= 0).
	go startAuditLogPruner(bgCtx, logger, auditRepo, cfg.AuditLogRetentionDays)

	// DB pool gauges (audit B-L1). Polled every 15s; exits on shutdown.
	go metrics.StartDBPoolUpdater(bgCtx, db, appMetrics)

	// Token-denylist maintenance (ADR-0021): refresh the in-process revocation
	// cache so explicit jti revokes from other instances propagate, and prune
	// rows whose tokens have expired. Exits on shutdown.
	go startTokenDenylistMaintainer(bgCtx, logger, tokenDenylist)

	logger.Info("starting server", map[string]interface{}{
		"version":  version.Version,
		"port":     cfg.Port,
		"env":      cfg.Env,
		"tls":      tlsEnabled,
		"provider": cfg.KeyProvider,
	})

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
		// Slowloris / slow-client protection (INF-3). The API has no streaming
		// (SSE) endpoints, so a bounded WriteTimeout is safe.
		ReadTimeout:  15 * time.Second,
		WriteTimeout: 30 * time.Second,
		IdleTimeout:  120 * time.Second,
	}
	if tlsEnabled {
		srv.TLSConfig = buildTLSConfig(cfg.TLSCipherSuites)
	}

	// Run the listener in a goroutine so the main goroutine can wait on a
	// shutdown signal. http.ErrServerClosed is the expected return after
	// srv.Shutdown; anything else is a startup failure.
	serverErr := make(chan error, 3)
	var redirectServer *http.Server
	if redirect != nil {
		redirectServer, err = startHTTPRedirect(":80", redirect, serverErr)
		if err != nil {
			logger.Error("cannot start the configured HTTP redirect listener", nil)
			os.Exit(1)
		}
	}
	runnerServer, e := runnerListener(cfg.Platform, dependencies.ToolPlatformHandler)
	if e != nil {
		logger.Error("runner listener configuration invalid", nil)
		os.Exit(1)
	}
	if runnerServer != nil {
		go func() {
			err := runnerServer.ListenAndServeTLS("", "")
			if err != nil && !errors.Is(err, http.ErrServerClosed) {
				serverErr <- err
			}
		}()
	}
	go func() {
		var err error
		if tlsEnabled {
			err = srv.ListenAndServeTLS(cfg.TLSCertFile, cfg.TLSKeyFile)
		} else {
			err = srv.ListenAndServe()
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			serverErr <- err
			return
		}
		serverErr <- nil
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-serverErr:
		if err != nil {
			logger.Error("server exited with error", map[string]interface{}{"error": err.Error()})
			os.Exit(1)
		}
	case sig := <-quit:
		logger.Info("shutdown signal received", map[string]interface{}{"signal": sig.String()})
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), shutdownGracePeriod)
		defer shutdownCancel()
		closeRunner(shutdownCtx, runnerServer)
		if redirectServer != nil {
			if err := redirectServer.Shutdown(shutdownCtx); err != nil {
				logger.Error("redirect shutdown failed", nil)
			}
		}
		if err := srv.Shutdown(shutdownCtx); err != nil {
			logger.Error("graceful shutdown failed", map[string]interface{}{"error": err.Error()})
			os.Exit(1)
		}
		cancelBackground()
		logger.Info("shutdown complete", nil)
	}
}

// parseAlgVerify parses the JWT_ALG_VERIFY allowlist (comma-separated). Empty
// defaults to the HS256->RS256 cutover set {RS256,HS256} (ADR-0008).
func parseAlgVerify(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil // EnableRS256 defaults to {"RS256","HS256"}
	}
	var algs []string
	for _, a := range strings.Split(raw, ",") {
		if a = strings.TrimSpace(a); a != "" {
			algs = append(algs, a)
		}
	}
	return algs
}

// resolveMasterKey sources the 32-byte master key from the configured
// provider. Env and Vault are wired inline because they require no extra
// Go-module dependencies; AWS/GCP KMS return a clear error until a
// follow-up commit wires the SDK adapters.
func resolveMasterKey(ctx context.Context, cfg *config.Config) ([]byte, error) {
	switch cfg.KeyProvider {
	case "env", "":
		if len(cfg.MasterKey) != 32 {
			return nil, fmt.Errorf("env provider selected but MasterKey is empty (check MASTER_KEY)")
		}
		return cfg.MasterKey, nil
	case "vault":
		p, err := keyprovider.NewVaultProvider(cfg.VaultHTTPClient(), cfg.VaultAddr, cfg.VaultToken, cfg.VaultKeyName, cfg.VaultCiphertext)
		if err != nil {
			return nil, err
		}
		return p.GetMasterKey(ctx)
	case "awskms", "gcpkms":
		// Deferred per ADR-0016 / DEPLOYMENT_PLAN.md: this round wires
		// Vault only. AWS/GCP adapters require pulling in their SDKs and
		// are tracked as FOLLOWUPS #1. Use KEEPSAVE_KEY_PROVIDER=vault for
		// UAT and early PROD; revisit when the production cloud is fixed.
		return nil, fmt.Errorf("KEEPSAVE_KEY_PROVIDER=%s is not wired in this build (deferred per ADR-0016, tracked as FOLLOWUPS #1); use KEEPSAVE_KEY_PROVIDER=vault or env", cfg.KeyProvider)
	default:
		return nil, fmt.Errorf("unknown KEEPSAVE_KEY_PROVIDER=%q", cfg.KeyProvider)
	}
}

// buildTLSConfig returns a TLS 1.2+ config. cipherList is a comma-separated
// list of IANA cipher names; when empty the Go default is used.
func buildTLSConfig(cipherList string) *tls.Config {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if cipherList == "" {
		return cfg
	}
	names := map[string]uint16{}
	for _, s := range tls.CipherSuites() {
		names[s.Name] = s.ID
	}
	var ids []uint16
	for _, name := range strings.Split(cipherList, ",") {
		if id, ok := names[strings.TrimSpace(name)]; ok {
			ids = append(ids, id)
		}
	}
	if len(ids) > 0 {
		cfg.CipherSuites = ids
	}
	return cfg
}

// Validate before opening the database. With an external TLS terminator
// both files are absent and the native redirect stays disabled.
func nativeTLS(cfg *config.Config) (bool, http.Handler, error) {
	cert, key := cfg.TLSCertFile != "", cfg.TLSKeyFile != ""
	if cert != key || (cfg.TLSRedirect && !cert) {
		return false, nil, errors.New("native TLS requires both TLS_CERT_FILE and TLS_KEY_FILE")
	}
	if !cfg.TLSRedirect {
		return cert, nil, nil
	}
	handler, err := nativeRedirectHandler(cfg.Platform.ApplicationOrigin)
	if err != nil {
		return false, nil, errors.New("TLS_REDIRECT requires a canonical HTTPS KEEPSAVE_APPLICATION_ORIGIN")
	}
	return true, handler, nil
}

// Only the configured HTTPS origin selects the destination. The plaintext
// listener serves port 80 and accepts origin-form requests for that host.
func nativeRedirectHandler(origin string) (http.Handler, error) {
	base, err := url.Parse(origin)
	if err != nil || base.Scheme != "https" || base.Hostname() == "" || base.User != nil ||
		base.Path != "" || base.Opaque != "" || strings.ContainsAny(origin, "?#\\") || strings.HasSuffix(base.Host, ":") {
		return nil, errors.New("invalid HTTPS application origin")
	}
	host := base.Host
	if port := base.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return nil, errors.New("invalid HTTPS application port")
		}
		host = strings.TrimSuffix(host, ":"+port)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Check the decoded path. Reject ambiguous separators even when
		// encoded, while preserving normal escapes in the resulting URL.
		rest, rooted := strings.CutPrefix(r.URL.Path, "/")
		if (!strings.EqualFold(r.Host, host) && !strings.EqualFold(r.Host, host+":80")) ||
			r.URL.IsAbs() || r.URL.Host != "" || !rooted || strings.HasPrefix(rest, "/") ||
			strings.Contains(rest, "\\") || strings.IndexFunc(rest, unicode.IsControl) >= 0 {
			http.Error(w, "invalid redirect request", http.StatusBadRequest)
			return
		}
		target := *base
		target.Path, target.RawPath = r.URL.Path, r.URL.RawPath
		target.RawQuery, target.ForceQuery = r.URL.RawQuery, r.URL.ForceQuery
		// Return only the redirect status and location, with no URL in the body.
		w.Header().Set("Location", target.String())
		w.WriteHeader(http.StatusMovedPermanently)
	}), nil
}

// Bind synchronously so a configured redirect cannot silently disappear
// while the main application advertises readiness.
func startHTTPRedirect(address string, redirect http.Handler, serverErr chan<- error) (*http.Server, error) {
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	srv := &http.Server{
		Addr:              address,
		Handler:           redirect,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       30 * time.Second,
	}
	go func() {
		if err := srv.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serverErr <- err
		}
	}()
	return srv, nil
}

// startAuditLogPruner deletes audit_log rows older than retentionDays on
// startup and once every 24 hours thereafter. It exits when ctx is cancelled
// (SIGTERM/SIGINT shutdown) or when retention is disabled (days <= 0).
func startAuditLogPruner(ctx context.Context, logger *logging.Logger, repo *repository.AuditRepository, retentionDays int) {
	if retentionDays <= 0 {
		logger.Info("audit-log pruner disabled", map[string]interface{}{"retention_days": retentionDays})
		return
	}
	logger.Info("audit-log pruner started", map[string]interface{}{
		"retention_days": retentionDays,
		"interval":       "24h",
	})

	prune := func() {
		deleted, err := repo.DeleteOlderThan(retentionDays)
		if err != nil {
			logger.Error("audit-log prune failed", map[string]interface{}{"error": err.Error()})
			return
		}
		if deleted > 0 {
			logger.Info("audit-log pruner deleted rows", map[string]interface{}{
				"deleted":        deleted,
				"retention_days": retentionDays,
			})
		}
	}

	// Run once immediately so a freshly-started server applies retention
	// without waiting 24 hours for the first tick.
	prune()

	ticker := time.NewTicker(24 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			logger.Info("audit-log pruner stopping", nil)
			return
		case <-ticker.C:
			prune()
		}
	}
}

// startTokenDenylistMaintainer refreshes the revocation cache and prunes expired
// rows on a short interval (ADR-0021). The refresh interval bounds how long an
// explicit jti revoke on one instance takes to propagate to others; lease-cascade
// revocation is read live and is never stale.
func startTokenDenylistMaintainer(ctx context.Context, logger *logging.Logger, repo *repository.TokenDenylistRepository) {
	const interval = 30 * time.Second
	logger.Info("token-denylist maintainer started", map[string]interface{}{"interval": interval.String()})
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			logger.Info("token-denylist maintainer stopping", nil)
			return
		case <-ticker.C:
			if err := repo.RefreshCache(); err != nil {
				logger.Error("token-denylist refresh failed", map[string]interface{}{"error": err.Error()})
			}
			if _, err := repo.DeleteExpired(); err != nil {
				logger.Error("token-denylist prune failed", map[string]interface{}{"error": err.Error()})
			}
		}
	}
}
