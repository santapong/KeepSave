package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

func TestLocalMCPExecutionGate(t *testing.T) {
	r := gin.New()
	r.Use(localMCPExecutionGate(true))
	for _, route := range []string{"/api/v1/mcp/servers", "/api/v1/mcp/servers/:id/rebuild", "/api/v1/mcp/gateway"} {
		r.POST(route, func(c *gin.Context) { t.Error("disabled route dispatched"); c.Status(200) })
	}
	r.GET("/api/v1/mcp/servers", func(c *gin.Context) { c.Status(200) })
	for _, path := range []string{"/api/v1/mcp/servers", "/api/v1/mcp/servers/test/rebuild", "/api/v1/mcp/gateway"} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, nil))
		if w.Code != 503 {
			t.Fatalf("%s %d", path, w.Code)
		}
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/mcp/servers", nil))
	if w.Code != 200 {
		t.Fatal("catalog unavailable")
	}
}

func TestCoreReleaseDisablesLegacyMCPHub(t *testing.T) {
	f := newPlatformFixture(t)
	f.r = NewRouter(Dependencies{CoreRelease: true, DisableLocalMCP: true, AuthHandler: &AuthHandler{}, JWTService: f.jwt, DB: f.db})
	hubRoutes := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/servers/public"},
		{http.MethodGet, "/servers"},
		{http.MethodGet, "/servers/fixture"},
		{http.MethodPut, "/servers/fixture"},
		{http.MethodDelete, "/servers/fixture"},
		{http.MethodGet, "/installations"},
		{http.MethodDelete, "/installations/fixture"},
		{http.MethodGet, "/gateway/stats"},
	}
	for _, route := range hubRoutes {
		t.Run(route.method+route.path, func(t *testing.T) {
			user := f.owner
			if route.path == "/servers/public" {
				user = uuid.Nil
			}
			res := f.call(route.method, "/api/v1/mcp"+route.path, "", "", user)
			var payload struct {
				Capability string `json:"capability"`
				Error      struct {
					Code string `json:"error_code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(res.Body.Bytes(), &payload); err != nil || res.Code != http.StatusServiceUnavailable || payload.Capability != "mcp_execution" || payload.Error.Code != "CAPABILITY_UNAVAILABLE" {
				t.Fatalf("legacy hub routes should return capability unavailable, got %d: %s", res.Code, res.Body.String())
			}
		})
	}
	res := f.call(http.MethodGet, "/api/v1/ai/providers", "", "", f.owner)
	if res.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected the core profile to refuse the unwired AI provider route, got %d", res.Code)
	}
}
