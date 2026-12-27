package repository

import (
	"context"
	"database/sql"
	"time"

	"github.com/google/uuid"
)

// KeyReference deliberately has no value, nonce, ciphertext, ID or timestamps.
type KeyReference struct {
	Environment string `json:"environment"`
	Key         string `json:"key"`
}

// VisitNamesTx only visits the live mirror. The caller filters before returning
// any names. Stop as soon as the preview has enough matches.
func (r *APIKeyRepository) VisitNamesTx(ctx context.Context, tx *sql.Tx, project uuid.UUID, environment string, visit func(KeyReference) bool) error {
	query := `SELECT e.name, s.key FROM secrets s JOIN environments e
        ON e.id = s.environment_id AND e.project_id = s.project_id WHERE s.project_id=$1`
	args := []any{project}
	if environment != "" {
		query += " AND e.name=$2"
		args = append(args, environment)
	}
	rows, err := tx.QueryContext(ctx, Q(r.dialect, query+" ORDER BY e.name,s.key"), args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var ref KeyReference
		if err = rows.Scan(&ref.Environment, &ref.Key); err != nil {
			return err
		}
		if !visit(ref) {
			break
		}
	}
	return rows.Err()
}

type WorkloadReport struct {
	KeyID      uuid.UUID `json:"key_id"`
	Status     string    `json:"status"`
	ReportedAt time.Time `json:"reported_at"`
}

// RecordHealthTx coalesces frequent updates in the same atomic operation as
// saving the timestamp. The caller maps a rejected update to HTTP 429.
func (r *APIKeyRepository) RecordHealthTx(ctx context.Context, tx *sql.Tx, id uuid.UUID, status string) (bool, error) {
	result, err := tx.ExecContext(ctx, `INSERT INTO api_key_health(key_id,status) VALUES($1,$2)
        ON CONFLICT(key_id) DO UPDATE SET status=EXCLUDED.status,reported_at=EXCLUDED.reported_at
        WHERE api_key_health.reported_at <= EXCLUDED.reported_at - interval '30 seconds'`, id, status)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}

func (r *APIKeyRepository) HealthTx(ctx context.Context, tx *sql.Tx, project, owner uuid.UUID) ([]WorkloadReport, error) {
	rows, err := tx.QueryContext(ctx, `SELECT h.key_id,h.status,h.reported_at FROM api_key_health h
        JOIN api_keys k ON k.id=h.key_id WHERE k.project_id=$1 AND k.user_id=$2 ORDER BY h.key_id`, project, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	reports := []WorkloadReport{}
	for rows.Next() {
		var report WorkloadReport
		if err := rows.Scan(&report.KeyID, &report.Status, &report.ReportedAt); err != nil {
			return nil, err
		}
		reports = append(reports, report)
	}
	return reports, rows.Err()
}

// KeyUsageTx reads the active key's advisory counter. Archived data keys keep
// their own count and can never contribute to a new active key's total.
func (r *APIKeyRepository) KeyUsageTx(ctx context.Context, tx *sql.Tx, project uuid.UUID) (int64, error) {
	var count int64
	err := tx.QueryRowContext(ctx, `SELECT COALESCE(u.sealed_revisions,0)
        FROM vault_projects p LEFT JOIN vault_key_usage u ON u.key_id=p.current_key_id
        WHERE p.project_id=$1`, project).Scan(&count)
	return count, err
}
