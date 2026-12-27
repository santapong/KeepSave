package service

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/authority"
	"github.com/santapong/KeepSave/backend/internal/jobs"
	"github.com/santapong/KeepSave/backend/internal/models"
	"github.com/santapong/KeepSave/backend/internal/policy"
	"github.com/santapong/KeepSave/backend/internal/repository"
)

var ErrInvalidApplication = errors.New("invalid application metadata")

type ApplicationService struct {
	appRepo   *repository.ApplicationRepository
	auditRepo *repository.AuditRepository
	ctx       context.Context
	caller    policy.Principal
}

func NewApplicationService(appRepo *repository.ApplicationRepository, auditRepo *repository.AuditRepository) *ApplicationService {
	return &ApplicationService{appRepo: appRepo, auditRepo: auditRepo, ctx: context.Background()}
}

// ForCaller returns a request-scoped copy. Never put caller identity on the shared service.
func (s ApplicationService) ForCaller(ctx context.Context, p policy.Principal) *ApplicationService {
	s.ctx, s.caller = ctx, p
	return &s
}

func directoryText(value string, limit int) bool {
	return utf8.ValidString(value) && utf8.RuneCountInString(value) <= limit && strings.IndexFunc(value, unicode.IsControl) < 0
}

// These are display links, never backend request targets. Disallow userinfo,
// query, fragment and backslash parsing differences between Go and browsers.
func directoryLink(raw string) bool {
	if !directoryText(raw, 2048) || strings.ContainsAny(raw, "?#\\") || strings.IndexFunc(raw, unicode.IsSpace) >= 0 {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || strings.HasSuffix(u.Host, ":") {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return false
		}
	}
	return true
}

func directoryIcon(icon string) bool {
	return directoryText(icon, 32) && !strings.ContainsAny(icon, ":/\\<>")
}

func applicationFields(name, link, description, icon, category string, owner uuid.UUID) (*models.Application, error) {
	name, link, category, icon = strings.TrimSpace(name), strings.TrimSpace(link), strings.TrimSpace(category), strings.TrimSpace(icon)
	if name == "" || !directoryText(name, 255) || !directoryLink(link) || !directoryIcon(icon) || !directoryText(category, 100) ||
		!utf8.ValidString(description) || utf8.RuneCountInString(description) > 4096 || strings.ContainsRune(description, 0) {
		return nil, ErrInvalidApplication
	}
	if icon == "" {
		icon = "🚀"
	}
	if category == "" {
		category = "General"
	}
	return &models.Application{Name: name, URL: link, Description: description, Icon: icon, Category: category, OwnerID: owner}, nil
}

// Never send unsafe legacy links or remote icons back to clients. The owner
// can edit the remaining metadata or delete the entry without a data rewrite.
func safeApplication(app *models.Application) {
	if !directoryLink(app.URL) {
		app.URL = ""
	}
	if !directoryIcon(app.Icon) {
		app.Icon = ""
	}
}

// Serialize directory writes behind account revocation. Restricted grants
// cannot be interpreted against a directory, which has no secret names.
func (s *ApplicationService) admit(tx *sql.Tx, owner uuid.UUID, action string) error {
	p := s.caller
	if owner == uuid.Nil || p.ActorID != owner {
		return authority.ErrDenied
	}
	guard := authority.Guard{Dialect: s.appRepo.Dialect()}
	if err := guard.LockSubjects(s.ctx, tx, []uuid.UUID{owner}, false); err != nil {
		return err
	}
	switch p.Kind {
	case policy.Human:
		if p.SubjectID != owner || p.SessionID == uuid.Nil {
			return authority.ErrDenied
		}
		if err := s.appRepo.RequireActiveSessionTx(s.ctx, tx, owner, p.SessionID); err != nil {
			return err
		}
		if !p.ExpiresAt.After(time.Now()) {
			return authority.ErrDenied
		}
		return nil
	case policy.APIKey:
		var scopes models.StringList
		var expiry sql.NullTime
		if err := tx.QueryRowContext(s.ctx, `SELECT scopes,expires_at FROM api_keys WHERE id=$1 AND user_id=$2 AND environment IS NULL FOR SHARE`, p.SubjectID, owner).Scan(&scopes, &expiry); err != nil || expiry.Valid && !expiry.Time.After(time.Now()) {
			return authority.ErrDenied
		}
		for _, scope := range scopes {
			if scope == "write" || (action == "application.deleted" && scope == "delete") {
				return nil
			}
		}
	}
	return authority.ErrDenied
}

func (s *ApplicationService) mutate(owner uuid.UUID, action, ip string, change func(*repository.ApplicationRepository) (uuid.UUID, error)) error {
	if s.auditRepo == nil {
		return errors.New("application audit unavailable")
	}
	return s.appRepo.WithTx(func(tx *sql.Tx, r *repository.ApplicationRepository) error {
		pg := r.Dialect().DBType() == repository.DBTypePostgres
		if pg {
			if err := s.admit(tx, owner, action); err != nil {
				return err
			}
		}
		id, err := change(r)
		if err != nil {
			return err
		}
		details := models.JSONMap{"application_id": id.String()}
		if err = s.auditRepo.CreateTx(tx, &owner, nil, action, "", details, ip); err != nil {
			return err
		}
		if !pg {
			return nil
		}
		payload, err := json.Marshal(map[string]string{"application_id": id.String(), "action": action})
		if err != nil {
			return err
		}
		return jobs.EnqueueTx(s.ctx, tx, uuid.New(), "audit.event", payload, "local", 5)
	})
}

func (s *ApplicationService) Create(name, link, description, icon, category string, ownerID uuid.UUID, ipAddr string) (*models.Application, error) {
	app, err := applicationFields(name, link, description, icon, category, ownerID)
	if err != nil {
		return nil, err
	}
	err = s.mutate(ownerID, "application.created", ipAddr, func(r *repository.ApplicationRepository) (uuid.UUID, error) {
		if err := r.Create(app); err != nil {
			return uuid.Nil, err
		}
		return app.ID, nil
	})
	if err != nil {
		return nil, err
	}
	return app, nil
}

func (s *ApplicationService) Get(id, ownerID uuid.UUID) (*models.Application, error) {
	app, err := s.appRepo.GetByOwner(id, ownerID)
	if err != nil {
		return nil, err
	}
	safeApplication(app)
	return app, nil
}

func (s *ApplicationService) List(ownerID uuid.UUID, search, category string, limit, offset int) ([]models.Application, int, error) {
	if !directoryText(search, 255) || !directoryText(category, 100) {
		return nil, 0, ErrInvalidApplication
	}
	apps, total, err := s.appRepo.ListByOwner(ownerID, search, category, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	favs, err := s.appRepo.GetFavoriteAppIDs(ownerID)
	if err != nil {
		return nil, 0, err
	}
	for i := range apps {
		safeApplication(&apps[i])
		apps[i].IsFavorite = favs[apps[i].ID]
	}
	return apps, total, nil
}

func (s *ApplicationService) Update(id uuid.UUID, name, link, description, icon, category string, ownerID uuid.UUID, ipAddr string) (*models.Application, error) {
	app, err := applicationFields(name, link, description, icon, category, ownerID)
	if err != nil {
		return nil, err
	}
	app.ID = id
	err = s.mutate(ownerID, "application.updated", ipAddr, func(r *repository.ApplicationRepository) (uuid.UUID, error) {
		if err := r.Update(app); err != nil {
			return uuid.Nil, err
		}
		var err error
		app, err = r.GetByOwner(id, ownerID)
		return id, err
	})
	if err != nil {
		return nil, err
	}
	return app, nil
}

func (s *ApplicationService) Delete(id, ownerID uuid.UUID, ipAddr string) error {
	return s.mutate(ownerID, "application.deleted", ipAddr, func(r *repository.ApplicationRepository) (uuid.UUID, error) { return id, r.Delete(id, ownerID) })
}

func (s *ApplicationService) ToggleFavorite(userID, appID uuid.UUID) (bool, error) {
	var favorite bool
	err := s.mutate(userID, "application.favorite_toggled", "", func(r *repository.ApplicationRepository) (uuid.UUID, error) {
		var err error
		favorite, err = r.ToggleFavorite(userID, appID)
		return appID, err
	})
	if err != nil {
		return false, err
	}
	return favorite, nil
}

func (s *ApplicationService) GetCategories(ownerID uuid.UUID) ([]string, error) {
	return s.appRepo.GetCategories(ownerID)
}
