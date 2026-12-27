package api

import (
	"database/sql"
	"errors"
	"github.com/santapong/KeepSave/backend/internal/auth"
	"github.com/santapong/KeepSave/backend/internal/authority"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/models"
	"github.com/santapong/KeepSave/backend/internal/service"
)

type ApplicationHandler struct {
	appService *service.ApplicationService
}

func NewApplicationHandler(appService *service.ApplicationService) *ApplicationHandler {
	return &ApplicationHandler{appService: appService}
}

type CreateApplicationRequest struct {
	Name        string `json:"name" binding:"required,min=1,max=255"`
	URL         string `json:"url" binding:"required"`
	Description string `json:"description"`
	Icon        string `json:"icon"`
	Category    string `json:"category"`
}

type UpdateApplicationRequest = CreateApplicationRequest

func applicationError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, service.ErrInvalidApplication):
		WrapError(c, ErrInvalidInput)
	case errors.Is(err, sql.ErrNoRows):
		WrapError(c, ErrNotFound)
	case errors.Is(err, auth.ErrSessionInvalid):
		WrapError(c, ErrUnauthorized)
	case errors.Is(err, authority.ErrDenied):
		WrapError(c, ErrForbidden)
	default:
		// Directory input can include private URLs. Never echo a driver
		// diagnostic in a response or log, even for an audit failure.
		WrapError(c, ErrServiceUnavailable)
	}
}

func (h *ApplicationHandler) Create(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	var req CreateApplicationRequest
	if !bindLimitedJSON(c, &req, 48<<10) {
		return
	}

	userID, authedOK := getUserID(c)
	if !authedOK {
		return
	}

	app, err := h.appService.ForCaller(c.Request.Context(), PrincipalFromContext(c)).Create(req.Name, req.URL, req.Description, req.Icon, req.Category, userID, c.ClientIP())
	if err != nil {
		applicationError(c, err)
		return
	}

	c.JSON(http.StatusCreated, gin.H{"application": app})
}

func (h *ApplicationHandler) List(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	userID, authedOK := getUserID(c)
	if !authedOK {
		return
	}
	search := c.Query("search")
	category := c.Query("category")

	// Pagination
	limit := 50
	offset := 0
	if l := c.Query("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 {
			if v > 100 {
				v = 100
			}
			limit = v
		}
	}
	if o := c.Query("offset"); o != "" {
		if v, err := strconv.Atoi(o); err == nil && v >= 0 {
			offset = v
		}
	}

	apps, total, err := h.appService.List(userID, search, category, limit, offset)
	if err != nil {
		applicationError(c, err)
		return
	}

	if apps == nil {
		apps = make([]models.Application, 0)
	}

	categories, err := h.appService.GetCategories(userID)
	if err != nil {
		applicationError(c, err)
		return
	}
	if categories == nil {
		categories = []string{}
	}

	c.JSON(http.StatusOK, gin.H{
		"applications": apps,
		"categories":   categories,
		"total":        total,
		"limit":        limit,
		"offset":       offset,
	})
}

func (h *ApplicationHandler) Get(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	appID, err := uuid.Parse(c.Param("appId"))
	if err != nil {
		RespondError(c, http.StatusBadRequest, "invalid application id")
		return
	}

	userID, authedOK := getUserID(c)
	if !authedOK {
		return
	}
	app, err := h.appService.Get(appID, userID)
	if err != nil {
		applicationError(c, err)
		return
	}

	c.JSON(http.StatusOK, gin.H{"application": app})
}

func (h *ApplicationHandler) Update(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	appID, err := uuid.Parse(c.Param("appId"))
	if err != nil {
		RespondError(c, http.StatusBadRequest, "invalid application id")
		return
	}

	var req UpdateApplicationRequest
	if !bindLimitedJSON(c, &req, 48<<10) {
		return
	}

	userID, authedOK := getUserID(c)
	if !authedOK {
		return
	}

	app, err := h.appService.ForCaller(c.Request.Context(), PrincipalFromContext(c)).Update(appID, req.Name, req.URL, req.Description, req.Icon, req.Category, userID, c.ClientIP())
	if err != nil {
		applicationError(c, err)
		return
	}

	c.JSON(http.StatusOK, gin.H{"application": app})
}

func (h *ApplicationHandler) Delete(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	appID, err := uuid.Parse(c.Param("appId"))
	if err != nil {
		RespondError(c, http.StatusBadRequest, "invalid application id")
		return
	}

	userID, authedOK := getUserID(c)
	if !authedOK {
		return
	}

	if err := h.appService.ForCaller(c.Request.Context(), PrincipalFromContext(c)).Delete(appID, userID, c.ClientIP()); err != nil {
		applicationError(c, err)
		return
	}

	c.Status(http.StatusNoContent)
}

func (h *ApplicationHandler) ToggleFavorite(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	appID, err := uuid.Parse(c.Param("appId"))
	if err != nil {
		RespondError(c, http.StatusBadRequest, "invalid application id")
		return
	}

	userID, authedOK := getUserID(c)
	if !authedOK {
		return
	}

	isFavorite, err := h.appService.ForCaller(c.Request.Context(), PrincipalFromContext(c)).ToggleFavorite(userID, appID)
	if err != nil {
		applicationError(c, err)
		return
	}

	c.JSON(http.StatusOK, gin.H{"is_favorite": isFavorite})
}
