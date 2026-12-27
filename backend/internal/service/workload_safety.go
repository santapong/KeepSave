package service

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/authority"
	"github.com/santapong/KeepSave/backend/internal/jobs"
	"github.com/santapong/KeepSave/backend/internal/models"
	"github.com/santapong/KeepSave/backend/internal/policy"
	"github.com/santapong/KeepSave/backend/internal/repository"
	"github.com/santapong/KeepSave/backend/internal/vault"
)

const (
	previewLimit = 100
	// FOLLOWUPS 7. An early warning based on retained seals, not a count
	// of all encryption attempts or authorization to rotate automatically.
	rotationWarning int64 = 1 << 28
)

var ErrReportLimited = errors.New("workload report too frequent")
var ErrReportingUnavailable = errors.New("workload reports require PostgreSQL")

type KeyPreview struct {
	Matches   []repository.KeyReference `json:"matches"`
	Truncated bool                      `json:"truncated"`
}

type KeyUsage struct {
	SealedRevisions     int64 `json:"sealed_revisions"`
	WarningAt           int64 `json:"warning_at"`
	RotationRecommended bool  `json:"rotation_recommended"`
}

type KeySafety struct {
	ReportsSupported bool                        `json:"reports_supported"`
	Reports          []repository.WorkloadReport `json:"reports"`
	Encryption       *KeyUsage                   `json:"encryption,omitempty"`
}

// Scope previews and report inspection are private to the grant manager.
// Recheck the session and project after waiting for the authority locks.
func (s *APIKeyService) inspectKeys(ctx context.Context, p policy.Principal, project uuid.UUID, inspect func(*sql.Tx) error) error {
	if p.Kind != policy.Human || p.SubjectID == uuid.Nil || p.ActorID != p.SubjectID || p.SessionID == uuid.Nil {
		return vault.ErrDenied
	}
	return s.apikeyRepo.WithTx(func(tx *sql.Tx) error {
		guard := authority.Guard{Dialect: s.apikeyRepo.Dialect()}
		if err := guard.LockProject(ctx, tx, p, project, true); err != nil {
			return vault.ErrDenied
		}
		if err := s.projectRepo.RequireOwnedTx(ctx, tx, project, p.SubjectID); err != nil {
			return vault.ErrDenied
		}
		// PostgreSQL NOW() inside a transaction predates any lock wait.
		// Compare both the authenticated claim and the stored session to wall time.
		if s.sessions == nil || (!p.ExpiresAt.IsZero() && !p.ExpiresAt.After(time.Now())) {
			return vault.ErrDenied
		}
		if err := s.sessions.RequireActiveTx(ctx, tx, p.SubjectID, p.SessionID); err != nil {
			return err
		}
		return inspect(tx)
	})
}

// Only exact names, a single trailing wildcard and explicit all-key actions
// are offered by the guided form. The issuance API keeps its legacy grammar.
func previewPatterns(scopes []string) ([]string, error) {
	if len(scopes) == 0 || len(scopes) > 100 {
		return nil, vault.ErrInvalid
	}
	patterns := make([]string, 0, len(scopes))
	for _, scope := range scopes {
		action, pattern, qualified := strings.Cut(scope, ":")
		if !validAPIKeyScope(scope) || action == "promote" {
			return nil, vault.ErrInvalid
		}
		if qualified && (pattern == "*" || strings.ContainsAny(strings.TrimSuffix(pattern, "*"), "*=") ||
			strings.IndexFunc(pattern, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) >= 0) {
			return nil, vault.ErrInvalid
		}
		patterns = append(patterns, pattern)
	}
	return patterns, nil
}

func (s *APIKeyService) Preview(ctx context.Context, p policy.Principal, project uuid.UUID, scopes []string, env string) (*KeyPreview, error) {
	patterns, err := previewPatterns(scopes)
	if err != nil {
		return nil, err
	}
	if env != "" && env != "alpha" && env != "uat" && env != "prod" {
		return nil, vault.ErrInvalid
	}
	result := &KeyPreview{Matches: []repository.KeyReference{}}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	err = s.inspectKeys(ctx, p, project, func(tx *sql.Tx) error {
		return s.apikeyRepo.VisitNamesTx(ctx, tx, project, env, func(ref repository.KeyReference) bool {
			for _, pattern := range patterns {
				if !policy.MatchKey(pattern, ref.Key) {
					continue
				}
				if len(result.Matches) == previewLimit {
					result.Truncated = true
					return false
				}
				result.Matches = append(result.Matches, ref)
				break
			}
			return true
		})
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *APIKeyService) Safety(ctx context.Context, p policy.Principal, project uuid.UUID) (*KeySafety, error) {
	result := &KeySafety{Reports: []repository.WorkloadReport{}}
	err := s.inspectKeys(ctx, p, project, func(tx *sql.Tx) error {
		if s.apikeyRepo.Dialect().DBType() != repository.DBTypePostgres {
			return nil
		}
		result.ReportsSupported = true
		var err error
		result.Reports, err = s.apikeyRepo.HealthTx(ctx, tx, project, p.SubjectID)
		if err != nil {
			return err
		}
		count, err := s.apikeyRepo.KeyUsageTx(ctx, tx, project)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		} // legacy, not yet enrolled
		if err != nil {
			return err
		}
		result.Encryption = &KeyUsage{SealedRevisions: count, WarningAt: rotationWarning, RotationRecommended: count >= rotationWarning}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *APIKeyService) ReportHealth(ctx context.Context, p policy.Principal, project uuid.UUID, status string) error {
	if p.Kind != policy.APIKey || p.SubjectID == uuid.Nil || p.ActorID == uuid.Nil {
		return vault.ErrDenied
	}
	switch status {
	case "success", "vault_denied", "provider_rejected", "provider_unavailable":
	default:
		return vault.ErrInvalid
	}
	if s.apikeyRepo.Dialect().DBType() != repository.DBTypePostgres {
		return ErrReportingUnavailable
	}
	return s.apikeyRepo.WithTx(func(tx *sql.Tx) error {
		guard := authority.Guard{Dialect: s.apikeyRepo.Dialect()}
		if err := guard.LockProject(ctx, tx, p, project, true); err != nil {
			return vault.ErrDenied
		}
		if err := s.projectRepo.RequireOwnedTx(ctx, tx, project, p.ActorID); err != nil {
			return vault.ErrDenied
		}
		// Do not rely on the API key snapshot that the HTTP middleware saw.
		k, err := s.apikeyRepo.GetByIDTx(ctx, tx, p.SubjectID)
		if err != nil || k.ProjectID != project || k.UserID != p.ActorID || (k.ExpiresAt != nil && !k.ExpiresAt.After(time.Now())) {
			return vault.ErrDenied
		}
		canRead := false
		for _, scope := range k.Scopes {
			action, _, _ := strings.Cut(scope, ":")
			if action == "read" && validAPIKeyScope(scope) {
				canRead = true
				break
			}
		}
		if !canRead {
			return vault.ErrDenied
		}
		saved, err := s.apikeyRepo.RecordHealthTx(ctx, tx, k.ID, status)
		if err != nil {
			return err
		}
		if !saved {
			return ErrReportLimited
		}
		env := ""
		if k.Environment != nil {
			env = *k.Environment
		}
		const action = "workload.health_reported"
		details := models.JSONMap{"key_id": k.ID.String(), "status": status}
		if err := s.auditRepo.CreateTx(tx, &p.ActorID, &project, action, env, details, ""); err != nil {
			return err
		}
		payload, err := json.Marshal(map[string]string{"project_id": project.String(), "key_id": k.ID.String(), "action": action})
		if err != nil {
			return err
		}
		return jobs.EnqueueTx(ctx, tx, uuid.New(), "identity.event", payload, "local", 5)
	})
}
