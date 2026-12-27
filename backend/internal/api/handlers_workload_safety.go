package api

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/policy"
	"github.com/santapong/KeepSave/backend/internal/service"
)

func (h *APIKeyHandler) Preview(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	var req struct {
		ProjectID   string   `json:"project_id"`
		Environment *string  `json:"environment"`
		Scopes      []string `json:"scopes"`
	}
	if !bindLimitedJSON(c, &req, 32<<10) {
		return
	}
	project, err := uuid.Parse(req.ProjectID)
	if err != nil || project == uuid.Nil {
		WrapError(c, ErrInvalidInput)
		return
	}
	environment := ""
	if req.Environment != nil {
		environment = *req.Environment
		if environment == "" {
			WrapError(c, ErrInvalidInput)
			return
		}
	}
	result, err := h.apikeyService.Preview(c.Request.Context(), PrincipalFromContext(c), project, req.Scopes, environment)
	if err != nil {
		WrapError(c, err)
		return
	}
	c.JSON(http.StatusOK, result)
}

func (h *APIKeyHandler) Safety(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	project, err := uuid.Parse(c.Param("id"))
	if err != nil {
		WrapError(c, ErrInvalidInput)
		return
	}
	result, err := h.apikeyService.Safety(c.Request.Context(), PrincipalFromContext(c), project)
	if err != nil {
		WrapError(c, err)
		return
	}
	c.JSON(http.StatusOK, result)
}

func (h *APIKeyHandler) ReportHealth(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	principal := PrincipalFromContext(c)
	if principal.Kind != policy.APIKey {
		WrapError(c, ErrForbidden)
		return
	}
	project, err := uuid.Parse(c.Param("id"))
	if err != nil || c.Request.URL.RawQuery != "" {
		WrapError(c, ErrInvalidInput)
		return
	}
	var req struct {
		Status string `json:"status"`
	}
	if !bindLimitedJSON(c, &req, 128) {
		return
	}
	err = h.apikeyService.ReportHealth(c.Request.Context(), principal, project, req.Status)
	switch {
	case errors.Is(err, service.ErrReportLimited):
		c.Header("Retry-After", "30")
		WrapError(c, ErrRateLimited)
	case errors.Is(err, service.ErrReportingUnavailable):
		WrapError(c, ErrServiceUnavailable)
	case err != nil:
		WrapError(c, err)
	default:
		c.Status(http.StatusNoContent)
	}
}
