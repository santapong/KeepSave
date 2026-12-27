package api

import (
	"database/sql"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/santapong/KeepSave/backend/internal/auth"
	"github.com/santapong/KeepSave/backend/internal/logging"
	"github.com/santapong/KeepSave/backend/internal/mcpauth"
	"github.com/santapong/KeepSave/backend/internal/metrics"
	"github.com/santapong/KeepSave/backend/internal/repository"
	"github.com/santapong/KeepSave/backend/internal/tracing"
)

// Dependencies makes composition explicit; legacy SetupRouter remains a compatibility adapter.
type Dependencies struct {
	ToolPlatformHandler     *ToolPlatformHandler
	TeamVaultHandler        *TeamVaultHandler
	IdentityPlatformHandler *IdentityPlatformHandler
	MCPPlatformHandler      *MCPPlatformHandler
	MCPTransport            http.Handler
	PlatformCapabilities    []string
	CoreRelease             bool
	OperatorAdminChecker    OperatorAdminChecker
	SessionHandler          *SessionHandler
	RecoveryHandler         *RecoveryHandler
	DisableLocalMCP         bool
	CORSOrigins             string
	PromotionsEnabled       bool
	PlatformAdminEmails     []string
	TrustedProxies          []string
	JWTService              *auth.JWTService
	APIKeyRepo              *repository.APIKeyRepository
	ProjectRepo             *repository.ProjectRepository
	AuthHandler             *AuthHandler
	ProjectHandler          *ProjectHandler
	SecretHandler           *SecretHandler
	APIKeyHandler           *APIKeyHandler
	PromotionHandler        *PromotionHandler
	KeyRotationHandler      *KeyRotationHandler
	WebhookHandler          *WebhookHandler
	VersionHandler          *VersionHandler
	HealthHandler           *HealthHandler
	OrgHandler              *OrganizationHandler
	TemplateHandler         *TemplateHandler
	EnvFileHandler          *EnvFileHandler
	DepHandler              *DependencyHandler
	MetricsHandler          *MetricsHandler
	EnterpriseHandler       *EnterpriseHandler
	AgentHandler            *AgentHandler
	PlatformHandler         *PlatformHandler
	OpenAPIHandler          *OpenAPIHandler
	OAuthHandler            *OAuthHandler
	MCPHubHandler           *MCPHubHandler
	MCPGatewayHandler       *MCPGatewayHandler
	ApplicationHandler      *ApplicationHandler
	IntelligenceHandler     *IntelligenceHandler
	EmbedHandler            *EmbedHandler
	FeedbackHandler         *FeedbackHandler
	AppMetrics              *metrics.AppMetrics
	Tracer                  *tracing.Tracer
	DB                      *sql.DB
	Logger                  *logging.Logger
}

func SetupRouter(
	corsOrigins string, promotionsEnabled bool, platformAdminEmails []string, trustedProxies []string, jwtService *auth.JWTService, apikeyRepo *repository.APIKeyRepository,
	projectRepo *repository.ProjectRepository,
	authHandler *AuthHandler, projectHandler *ProjectHandler, secretHandler *SecretHandler,
	apikeyHandler *APIKeyHandler, promotionHandler *PromotionHandler, keyRotationHandler *KeyRotationHandler,
	webhookHandler *WebhookHandler, versionHandler *VersionHandler, healthHandler *HealthHandler,
	orgHandler *OrganizationHandler, templateHandler *TemplateHandler, envFileHandler *EnvFileHandler,
	depHandler *DependencyHandler, metricsHandler *MetricsHandler, enterpriseHandler *EnterpriseHandler,
	agentHandler *AgentHandler, platformHandler *PlatformHandler, openAPIHandler *OpenAPIHandler,
	oauthHandler *OAuthHandler, mcpHubHandler *MCPHubHandler, mcpGatewayHandler *MCPGatewayHandler,
	applicationHandler *ApplicationHandler, intelligenceHandler *IntelligenceHandler,
	embedHandler *EmbedHandler, feedbackHandler *FeedbackHandler,
	appMetrics *metrics.AppMetrics, tracer *tracing.Tracer, db *sql.DB, logger *logging.Logger,
) *gin.Engine {
	return NewRouter(Dependencies{
		CORSOrigins:         corsOrigins,
		PromotionsEnabled:   promotionsEnabled,
		PlatformAdminEmails: platformAdminEmails,
		TrustedProxies:      trustedProxies,
		JWTService:          jwtService,
		APIKeyRepo:          apikeyRepo,
		ProjectRepo:         projectRepo,
		AuthHandler:         authHandler,
		ProjectHandler:      projectHandler,
		SecretHandler:       secretHandler,
		APIKeyHandler:       apikeyHandler,
		PromotionHandler:    promotionHandler,
		KeyRotationHandler:  keyRotationHandler,
		WebhookHandler:      webhookHandler,
		VersionHandler:      versionHandler,
		HealthHandler:       healthHandler,
		OrgHandler:          orgHandler,
		TemplateHandler:     templateHandler,
		EnvFileHandler:      envFileHandler,
		DepHandler:          depHandler,
		MetricsHandler:      metricsHandler,
		EnterpriseHandler:   enterpriseHandler,
		AgentHandler:        agentHandler,
		PlatformHandler:     platformHandler,
		OpenAPIHandler:      openAPIHandler,
		OAuthHandler:        oauthHandler,
		MCPHubHandler:       mcpHubHandler,
		MCPGatewayHandler:   mcpGatewayHandler,
		ApplicationHandler:  applicationHandler,
		IntelligenceHandler: intelligenceHandler,
		EmbedHandler:        embedHandler,
		FeedbackHandler:     feedbackHandler,
		AppMetrics:          appMetrics,
		Tracer:              tracer,
		DB:                  db,
		Logger:              logger,
	})
}

func NewRouter(d Dependencies) *gin.Engine {
	corsOrigins := d.CORSOrigins
	promotionsEnabled := d.PromotionsEnabled
	trustedProxies := d.TrustedProxies
	jwtService := d.JWTService
	apikeyRepo := d.APIKeyRepo
	projectRepo := d.ProjectRepo
	authHandler := d.AuthHandler
	projectHandler := d.ProjectHandler
	secretHandler := d.SecretHandler
	apikeyHandler := d.APIKeyHandler
	promotionHandler := d.PromotionHandler
	keyRotationHandler := d.KeyRotationHandler
	webhookHandler := d.WebhookHandler
	versionHandler := d.VersionHandler
	healthHandler := d.HealthHandler
	orgHandler := d.OrgHandler
	templateHandler := d.TemplateHandler
	envFileHandler := d.EnvFileHandler
	depHandler := d.DepHandler
	metricsHandler := d.MetricsHandler
	enterpriseHandler := d.EnterpriseHandler
	agentHandler := d.AgentHandler
	platformHandler := d.PlatformHandler
	openAPIHandler := d.OpenAPIHandler
	oauthHandler := d.OAuthHandler
	mcpHubHandler := d.MCPHubHandler
	mcpGatewayHandler := d.MCPGatewayHandler
	applicationHandler := d.ApplicationHandler
	intelligenceHandler := d.IntelligenceHandler
	embedHandler := d.EmbedHandler
	feedbackHandler := d.FeedbackHandler
	appMetrics := d.AppMetrics
	tracer := d.Tracer
	logger := d.Logger

	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	// CWE-348: constrain which upstream proxies may set X-Forwarded-For/X-Real-IP.
	// gin trusts ALL proxies by default, so without this an attacker could spoof
	// c.ClientIP() (and thus the rate-limit key and audit IP) with a forged XFF
	// header. When TRUSTED_PROXIES is unset, trustedProxies is nil ⇒ trust none,
	// so ClientIP() returns the direct peer. An invalid CIDR fails closed (nil).
	if err := r.SetTrustedProxies(trustedProxies); err != nil {
		if logger != nil {
			logger.Error("invalid TRUSTED_PROXIES; trusting no proxy", map[string]interface{}{"error": err.Error()})
		}
		_ = r.SetTrustedProxies(nil)
	}
	// Custom recovery replaces gin.Recovery() so a panic produces the
	// same {"error":{...}} shape as a returned error - per audit B-M1.
	r.Use(PanicRecoveryMiddleware())
	r.Use(TrustedProxyMiddleware())
	r.Use(SecurityHeadersMiddleware())
	r.Use(RequestSizeLimitMiddleware(1 << 20))
	if logger != nil {
		r.Use(logging.GinMiddleware(logger))
	}
	// Origin validation precedes CORS, including OPTIONS. Native authenticated
	// clients may omit Origin; a present origin must match the canonical app.
	if d.MCPPlatformHandler != nil && d.MCPPlatformHandler.service != nil {
		r.Use(func(c *gin.Context) {
			path := c.Request.URL.Path
			if path == "/mcp" || strings.HasPrefix(path, "/oauth/mcp/") || path == "/api/v1/mcp/consent" || strings.HasPrefix(path, "/api/v1/account/delegations") || strings.HasPrefix(path, "/.well-known/oauth-") {
				if !mcpauth.OriginAllowed(d.MCPPlatformHandler.service.Config(), c.Request) {
					c.AbortWithStatus(http.StatusForbidden)
					return
				}
			}
			c.Next()
		})
	}
	r.Use(CORSMiddleware(corsOrigins))
	r.Use(RateLimitMiddleware(NewRateLimiter(100, time.Second, 200)))
	if appMetrics != nil {
		r.Use(metrics.GinMiddleware(appMetrics))
	}
	if tracer != nil {
		r.Use(tracing.GinMiddleware(tracer))
	}

	r.GET("/healthz", healthHandler.Liveness)
	r.GET("/readyz", healthHandler.Readiness)
	r.GET("/metrics", metricsHandler.Metrics)
	r.GET("/api/docs", openAPIHandler.Spec)
	r.GET("/.well-known/openid-configuration", coreRoute(d.CoreRelease, "legacy_oauth", oauthHandler.OpenIDConfiguration))
	if d.MCPTransport != nil {
		r.Any("/mcp", gin.WrapH(d.MCPTransport))
	} else {
		r.Any("/mcp", func(c *gin.Context) { WrapError(c, ErrServiceUnavailable) })
	}
	if h := d.MCPPlatformHandler; h != nil {
		r.GET("/.well-known/oauth-protected-resource/mcp", h.ProtectedMetadata)
		r.GET("/.well-known/oauth-authorization-server", h.AuthorizationMetadata)
		r.GET("/oauth/mcp/authorize", h.Authorize)
		r.POST("/oauth/mcp/token", RateLimitMiddleware(NewRateLimiter(20, time.Minute, 20)), h.Token)
		r.POST("/oauth/mcp/revoke", h.Revoke)
	}

	v1 := r.Group("/api/v1")
	{
		// ADR-0006: unauthenticated embed-config endpoint. The widget calls
		// this BEFORE it has any credentials, so the route is mounted outside
		// any auth middleware. Abuse is mitigated by a dedicated per-IP
		// rate-limit (10 req/min, burst 10) — see ADR-0006 §Implementation.
		//
		// 10/min is the proposed default per ADR-0006 Open-Q (rate-limit
		// threshold). Real-world widget bootstraps are 1 call per page-load;
		// 10/min/IP is generous for legitimate use and tight enough to make
		// enumeration of UUID project IDs computationally pointless.
		embedLimiter := NewRateLimiter(10, time.Minute, 10)
		v1.GET("/embed-config/:project_id",
			RateLimitMiddleware(embedLimiter),
			embedHandler.GetEmbedConfig,
		)

		auth := v1.Group("/auth")
		{
			auth.POST("/register", authHandler.Register)
			auth.POST("/login", authHandler.Login)
		}

		if d.SessionHandler != nil {
			auth.POST("/logout", JWTAuthMiddleware(jwtService), d.SessionHandler.Logout)
			sessions := v1.Group("/account/sessions", JWTAuthMiddleware(jwtService))
			sessions.GET("", d.SessionHandler.List)
			sessions.DELETE("/:sessionId", d.SessionHandler.Revoke)
		}
		v1.GET("/capabilities", coreCapabilities(d.CoreRelease, d.RecoveryHandler != nil && d.RecoveryHandler.vault != nil, d.PlatformCapabilities...))
		if h := d.IdentityPlatformHandler; h != nil {
			h.RegisterRoutes(v1.Group("", RateLimitMiddleware(NewRateLimiter(10, time.Minute, 10))), v1.Group("", JWTAuthMiddleware(jwtService)))
		}
		if h := d.MCPPlatformHandler; h != nil {
			consent := v1.Group("/mcp/consent", JWTAuthMiddleware(jwtService))
			consent.GET("", h.ConsentPreview)
			consent.POST("", h.Decide)
			v1.GET("/account/delegations", JWTAuthMiddleware(jwtService), h.Delegations)
			v1.DELETE("/account/delegations/:familyId", JWTAuthMiddleware(jwtService), h.RevokeDelegation)
		}
		if h := d.ToolPlatformHandler; h != nil {
			h.RegisterRoutes(v1.Group("", JWTAuthMiddleware(jwtService)))
		}
		if h := d.TeamVaultHandler; h != nil {
			v1.GET("/operator/readiness", JWTAuthMiddleware(jwtService), RequireOperatorAdmin(d.OperatorAdminChecker), h.Doctor)
			v1.GET("/account/notifications", JWTAuthMiddleware(jwtService), h.Notifications)
			team := v1.Group("/projects/:id", JWTAuthMiddleware(jwtService), RequireProjectAccess(projectRepo))
			team.GET("/secret-lifecycle", h.LifecycleList)
			team.GET("/secrets/:secretId/lifecycle", h.Lifecycle)
			team.PUT("/secrets/:secretId/lifecycle", h.UpdateLifecycle)
			team.GET("/audit", h.AuditSearch)
			team.POST("/audit/exports", h.AuditExport)
			team.GET("/audit/exports/:exportId", h.AuditDownload)
			team.GET("/audit/exports/:exportId/status", h.AuditExportStatus)
		}
		users := v1.Group("/users")
		if authHandler.social != nil {
			social := authHandler.social
			limiter := RateLimitMiddleware(NewRateLimiter(10, time.Minute, 10))
			auth.GET("/providers", social.Providers)
			auth.POST("/social/:provider/start", limiter, social.Start(false))
			auth.POST("/social/:provider/complete", limiter, social.Complete(false))
			connections := v1.Group("/account/connections", JWTAuthMiddleware(jwtService))
			connections.GET("", social.Connections)
			connections.POST("/:provider/start", limiter, social.Start(true))
			connections.POST("/:provider/complete", limiter, social.Complete(true))
		}
		users.Use(JWTAuthMiddleware(jwtService))
		{
			users.GET("/lookup", authHandler.LookupUser)
		}

		// Project create + list are not :id-scoped. Per-project routes below
		// (Get/Update/Delete/embed-config) gain RequireProjectAccess so any
		// caller without project access gets 403/404 before the handler runs.
		proj := v1.Group("/projects")
		proj.Use(JWTAuthMiddleware(jwtService))
		{
			proj.POST("", projectHandler.Create)
			proj.GET("", projectHandler.List)
		}
		projID := v1.Group("/projects/:id")
		projID.Use(JWTAuthMiddleware(jwtService), RequireProjectAccess(projectRepo))
		{
			projID.GET("", projectHandler.Get)
			projID.GET("/key-safety", apikeyHandler.Safety)
			projID.PUT("", projectHandler.Update)
			projID.DELETE("", projectHandler.Delete)
			// ADR-0006: authenticated mutation of a project's embed allow-list.
			// Returns 422 when caller attempts to register "*" as an origin.
			projID.PUT("/embed-config", embedHandler.UpdateEmbedConfig)
		}

		sec := v1.Group("/projects/:id/secrets")
		sec.Use(APIKeyAuthMiddleware(jwtService, apikeyRepo), RequireProjectAccess(projectRepo), EnforceAPIKeyScope(), RequireSecretScope(projectRepo))
		{
			sec.POST("", secretHandler.Create)
			sec.POST("/batch", secretHandler.BatchRead)
			sec.GET("", secretHandler.List)
			sec.GET("/:secretId", secretHandler.Get)
			sec.PUT("/:secretId", secretHandler.Update)
			sec.DELETE("/:secretId", secretHandler.Delete)
			vaultUnavailable := d.CoreRelease && (d.RecoveryHandler == nil || d.RecoveryHandler.vault == nil)
			sec.GET("/:secretId/versions", coreRoute(vaultUnavailable, "versioned_vault", versionHandler.ListVersions))
			sec.GET("/:secretId/versions/:version", coreRoute(vaultUnavailable, "versioned_vault", versionHandler.GetVersion))
			sec.POST("/:secretId/versions/:version/restore", coreRoute(vaultUnavailable, "versioned_vault", versionHandler.RestoreVersion))
		}

		pm := v1.Group("/projects/:id")
		pm.Use(JWTAuthMiddleware(jwtService), RequireProjectAccess(projectRepo))
		{
			// FOLLOWUPS #0e: kill switch gates promote + approve only.
			// Reject/rollback/reads stay live — see PromotionGateMiddleware.
			// Group middleware (JWT + project access) runs first, so the
			// switch never changes 401/403 behavior or leaks pre-auth.
			promotionGate := PromotionGateMiddleware(promotionsEnabled)
			pm.POST("/promote", promotionGate, promotionHandler.Promote)
			pm.POST("/promote/diff", promotionHandler.Diff)
			pm.GET("/promotions", promotionHandler.ListPromotions)
			pm.GET("/promotions/:promotionId", promotionHandler.GetPromotion)
			pm.POST("/promotions/:promotionId/approve", promotionGate, promotionHandler.ApprovePromotion)
			pm.POST("/promotions/:promotionId/reject", promotionHandler.RejectPromotion)
			pm.POST("/promotions/:promotionId/rollback", promotionHandler.Rollback)
			pm.GET("/audit-log", promotionHandler.AuditLog)
			pm.POST("/rotate-keys", keyRotationHandler.RotateProjectKey)
			pm.GET("/verify-encryption", keyRotationHandler.VerifyEncryption)
			pm.POST("/webhooks", coreRoute(d.CoreRelease, "webhook_automation", webhookHandler.Register))
			pm.GET("/webhooks", coreRoute(d.CoreRelease, "webhook_automation", webhookHandler.List))
			pm.DELETE("/webhooks", coreRoute(d.CoreRelease, "webhook_automation", webhookHandler.Remove))
			pm.GET("/env-export", envFileHandler.Export)
			pm.POST("/env-import", envFileHandler.Import)
			pm.POST("/dependencies/analyze", coreRoute(d.CoreRelease, "dependency_analysis", depHandler.Analyze))
			pm.GET("/dependencies/graph", coreRoute(d.CoreRelease, "dependency_analysis", depHandler.Graph))
			if d.RecoveryHandler != nil {
				pm.POST("/backups", d.RecoveryHandler.Backup)
				pm.GET("/backups", d.RecoveryHandler.List)
				pm.POST("/backups/verify", d.RecoveryHandler.Verify)
				pm.POST("/backups/preview", d.RecoveryHandler.Preview)
				pm.POST("/backups/restore", d.RecoveryHandler.RestoreSelected)
			} else {
				pm.POST("/backups", coreRoute(d.CoreRelease, "legacy_backup", enterpriseHandler.CreateBackup))
				pm.GET("/backups", coreRoute(d.CoreRelease, "legacy_backup", enterpriseHandler.ListBackups))
			}
			pm.GET("/policy", coreRoute(d.CoreRelease, "policy_metadata", enterpriseHandler.GetSecretPolicy))
			pm.PUT("/policy", coreRoute(d.CoreRelease, "policy_metadata", enterpriseHandler.SetSecretPolicy))
			pm.GET("/agent-activity", agentHandler.GetRecentActivity)
			pm.GET("/agent-heatmap", agentHandler.GetAccessHeatmap)
			pm.GET("/access-policies", coreRoute(d.CoreRelease, "policy_metadata", platformHandler.ListAccessPolicies))
			pm.POST("/access-policies", coreRoute(d.CoreRelease, "policy_metadata", platformHandler.CreateAccessPolicy))
			pm.DELETE("/access-policies/:policyId", coreRoute(d.CoreRelease, "policy_metadata", platformHandler.DeleteAccessPolicy))

			// Phase 15: AI Intelligence - per-project
			pm.POST("/drift", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.DetectDrift))
			pm.GET("/drift", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.ListDriftChecks))
			pm.POST("/drift/schedules", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.CreateDriftSchedule))
			pm.GET("/drift/schedules", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.ListDriftSchedules))
			pm.PUT("/drift/schedules/:scheduleId", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.UpdateDriftSchedule))
			pm.DELETE("/drift/schedules/:scheduleId", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.DeleteDriftSchedule))
			pm.POST("/anomalies/scan", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.RunAnomalyDetection))
			pm.GET("/analytics/trends", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.GetUsageTrends))
			pm.GET("/analytics/forecast", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.GetUsageForecast))
			pm.GET("/analytics/export", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.ExportAnalyticsCSV))
			pm.POST("/recommendations/generate", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.GenerateRecommendations))
			pm.GET("/recommendations", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.ListRecommendations))
			pm.DELETE("/recommendations/:recId", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.DismissRecommendation))
		}

		ls := v1.Group("/projects/:id/leases")
		ls.Use(APIKeyAuthMiddleware(jwtService, apikeyRepo), RequireProjectAccess(projectRepo), EnforceAPIKeyScope())
		{
			ls.POST("", agentHandler.CreateLease)
			ls.GET("", agentHandler.ListLeases)
			ls.DELETE("/:leaseId", agentHandler.RevokeLease)
		}

		// Short-lived agent tokens minted from a lease (ADR-0021).
		at := v1.Group("/projects/:id/agent-token")
		at.Use(APIKeyAuthMiddleware(jwtService, apikeyRepo), RequireProjectAccess(projectRepo), EnforceAPIKeyScope())
		{
			at.POST("", agentHandler.MintAgentToken)
			at.POST("/revoke", agentHandler.RevokeAgentToken)
		}

		rk := v1.Group("/rotate-keys")
		rk.Use(JWTAuthMiddleware(jwtService))
		{
			rk.POST("", keyRotationHandler.RotateAllKeys)
		}

		v1.POST("/projects/:id/workload-health", APIKeyAuthMiddleware(jwtService, apikeyRepo), RequireProjectAccess(projectRepo), apikeyHandler.ReportHealth)

		ak := v1.Group("/api-keys")
		ak.Use(JWTAuthMiddleware(jwtService))
		{
			ak.POST("", apikeyHandler.Create)
			ak.POST("/preview", apikeyHandler.Preview)
			ak.GET("", apikeyHandler.List)
			ak.DELETE("/:id", apikeyHandler.Delete)
		}

		wh := v1.Group("/webhook-deliveries")
		wh.Use(JWTAuthMiddleware(jwtService))
		{
			wh.GET("", coreRoute(d.CoreRelease, "webhook_automation", webhookHandler.Deliveries))
		}

		og := v1.Group("/organizations")
		og.Use(JWTAuthMiddleware(jwtService))
		{
			og.POST("", orgHandler.Create)
			og.GET("", orgHandler.List)
			og.GET("/:orgId", orgHandler.Get)
			og.PUT("/:orgId", orgHandler.Update)
			og.DELETE("/:orgId", orgHandler.Delete)
			og.POST("/:orgId/members", orgHandler.AddMember)
			og.GET("/:orgId/members", orgHandler.ListMembers)
			og.PUT("/:orgId/members/:userId", orgHandler.UpdateMemberRole)
			og.DELETE("/:orgId/members/:userId", orgHandler.RemoveMember)
			og.POST("/:orgId/projects", orgHandler.AssignProject)
			og.GET("/:orgId/projects", orgHandler.ListProjects)
			og.POST("/:orgId/sso", coreRoute(d.CoreRelease, "enterprise_sso", enterpriseHandler.ConfigureSSO))
			og.GET("/:orgId/sso", coreRoute(d.CoreRelease, "enterprise_sso", enterpriseHandler.ListSSOConfigs))
			og.DELETE("/:orgId/sso/:provider", coreRoute(d.CoreRelease, "enterprise_sso", enterpriseHandler.DeleteSSOConfig))
			og.POST("/:orgId/compliance", coreRoute(d.CoreRelease, "compliance_assessment", enterpriseHandler.GenerateComplianceReport))
			og.GET("/:orgId/compliance", coreRoute(d.CoreRelease, "compliance_assessment", enterpriseHandler.ListComplianceReports))
			// Phase 15: Quota management per org
			og.GET("/:orgId/quota", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.GetQuota))
			og.PUT("/:orgId/quota", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.SetQuota))
		}

		tpl := v1.Group("/templates")
		tpl.Use(JWTAuthMiddleware(jwtService))
		{
			tpl.POST("", templateHandler.Create)
			tpl.GET("", templateHandler.List)
			tpl.GET("/builtin", templateHandler.ListBuiltin)
			tpl.GET("/:templateId", templateHandler.Get)
			tpl.PUT("/:templateId", templateHandler.Update)
			tpl.DELETE("/:templateId", templateHandler.Delete)
			tpl.POST("/:templateId/apply", templateHandler.Apply)
		}

		// /admin exposes cross-tenant operational data (security events,
		// traces), so it is gated by a platform-admin allowlist on top of JWT.
		adm := v1.Group("/admin")
		adm.Use(JWTAuthMiddleware(jwtService), RequireOperatorAdmin(d.OperatorAdminChecker))
		{
			adm.GET("/dashboard", metricsHandler.AdminDashboard)
			adm.GET("/traces", metricsHandler.Traces)
		}

		ag := v1.Group("/agent")
		ag.Use(APIKeyAuthMiddleware(jwtService, apikeyRepo), requireAccountAction())
		{
			ag.GET("/activity", agentHandler.GetActivitySummary)
		}

		// /platform is a cross-tenant control plane (global event log + the
		// plugin registry that gates secret-value validators). It is gated by the
		// platform-admin allowlist on top of JWT, like /admin — any authenticated
		// user could otherwise register/overwrite or disable a global plugin
		// (e.g. a security validator) or read the global event log. Fail-closed:
		// an empty allowlist denies everyone.
		pl := v1.Group("/platform")
		pl.Use(JWTAuthMiddleware(jwtService), RequireOperatorAdmin(d.OperatorAdminChecker))
		{
			pl.GET("/events", platformHandler.ListEvents)
			pl.POST("/events/replay", coreRoute(d.CoreRelease, "event_replay", platformHandler.ReplayEvents))
			pl.GET("/plugins", platformHandler.ListPlugins)
			pl.POST("/plugins", coreRoute(d.CoreRelease, "plugin_execution", platformHandler.RegisterPlugin))
			pl.PUT("/plugins/:pluginId", coreRoute(d.CoreRelease, "plugin_execution", platformHandler.TogglePlugin))
		}

		// Phase 15: AI Intelligence - global
		ai := v1.Group("/ai")
		ai.Use(JWTAuthMiddleware(jwtService))
		{
			ai.GET("/providers", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.ListProviders))
			ai.POST("/query", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.NLPQuery))
			ai.POST("/converse", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.NLPConverse))
			ai.GET("/anomalies", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.ListAnomalies))
			ai.PUT("/anomalies/:anomalyId/acknowledge", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.AcknowledgeAnomaly))
			ai.PUT("/anomalies/:anomalyId/resolve", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.ResolveAnomaly))
			ai.POST("/rules", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.CreateAlertRule))
			ai.GET("/rules", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.ListAlertRules))
			ai.PUT("/rules/:ruleId", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.UpdateAlertRule))
			ai.DELETE("/rules/:ruleId", coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.DeleteAlertRule))
			ai.POST("/drift/run-scheduled", RequireOperatorAdmin(d.OperatorAdminChecker), coreRoute(d.CoreRelease, "experimental_intelligence", intelligenceHandler.RunScheduledDriftChecks))
		}

		oauthPub := v1.Group("/oauth")
		{
			oauthPub.POST("/token", coreRoute(d.CoreRelease, "legacy_oauth", oauthHandler.Token))
			oauthPub.GET("/userinfo", coreRoute(d.CoreRelease, "legacy_oauth", oauthHandler.UserInfo))
			oauthPub.POST("/revoke", coreRoute(d.CoreRelease, "legacy_oauth", oauthHandler.Revoke))
			oauthPub.GET("/.well-known/jwks.json", oauthHandler.JWKS)
		}

		oauthAuth := v1.Group("/oauth")
		oauthAuth.Use(JWTAuthMiddleware(jwtService))
		{
			oauthAuth.GET("/authorize", coreRoute(d.CoreRelease, "legacy_oauth", oauthHandler.Authorize))
			oauthAuth.POST("/clients", coreRoute(d.CoreRelease, "legacy_oauth", oauthHandler.RegisterClient))
			oauthAuth.GET("/clients", coreRoute(d.CoreRelease, "legacy_oauth", oauthHandler.ListClients))
			oauthAuth.DELETE("/clients/:clientId", coreRoute(d.CoreRelease, "legacy_oauth", oauthHandler.DeleteClient))
		}

		mcpPub := v1.Group("/mcp")
		{
			mcpPub.GET("/servers/public", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.ListPublicServers))
		}

		mcp := v1.Group("/mcp")
		mcp.Use(JWTAuthMiddleware(jwtService), localMCPExecutionGate(d.DisableLocalMCP))
		{
			mcp.POST("/servers", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.RegisterServer))
			mcp.GET("/servers", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.ListMyServers))
			mcp.GET("/servers/:serverId", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.GetServer))
			mcp.PUT("/servers/:serverId", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.UpdateServer))
			mcp.DELETE("/servers/:serverId", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.DeleteServer))
			mcp.POST("/servers/:serverId/rebuild", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.RebuildServer))
			mcp.POST("/installations", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.InstallServer))
			mcp.GET("/installations", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.ListInstallations))
			mcp.PUT("/installations/:installId", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.UpdateInstallation))
			mcp.DELETE("/installations/:installId", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.UninstallServer))
			mcp.POST("/gateway", coreRoute(d.CoreRelease, "mcp_execution", mcpGatewayHandler.HandleToolCall))
			mcp.GET("/gateway/tools", coreRoute(d.CoreRelease, "mcp_execution", mcpGatewayHandler.ListTools))
			mcp.GET("/gateway/stats", coreRoute(d.CoreRelease, "mcp_execution", mcpHubHandler.GetGatewayStats))
			mcp.GET("/config", coreRoute(d.CoreRelease, "mcp_execution", mcpGatewayHandler.MCPConfig))
		}

		// In-app feedback (feature-flagged by FEEDBACK_GITHUB_TOKEN; 503 when
		// off). Dedicated tight per-IP limiter — every accepted request files
		// a GitHub issue, so the budget is deliberately small (5/min, burst 5),
		// mirroring the embed-limiter precedent above.
		fb := v1.Group("/feedback")
		fb.Use(JWTAuthMiddleware(jwtService))
		{
			fb.POST("", RateLimitMiddleware(NewRateLimiter(5, time.Minute, 5)), feedbackHandler.Submit)
		}

		app := v1.Group("/applications")
		app.Use(APIKeyAuthMiddleware(jwtService, apikeyRepo), requireAccountAction())
		{
			app.POST("", applicationHandler.Create)
			app.GET("", applicationHandler.List)
			app.GET("/:appId", applicationHandler.Get)
			app.PUT("/:appId", applicationHandler.Update)
			app.DELETE("/:appId", applicationHandler.Delete)
			app.POST("/:appId/favorite", applicationHandler.ToggleFavorite)
		}
	}

	return r
}
