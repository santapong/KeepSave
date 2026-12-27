package repository

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/models"
)

type ApplicationRepository struct {
	db      *sql.DB
	q       dbtx
	dialect Dialect
}

func NewApplicationRepository(db *sql.DB, dialect Dialect) *ApplicationRepository {
	return &ApplicationRepository{db: db, q: db, dialect: dialect}
}

func (r *ApplicationRepository) Dialect() Dialect { return r.dialect }

// RequireActiveSessionTx rechecks stored expiry using wall time after waits.
func (r *ApplicationRepository) RequireActiveSessionTx(ctx context.Context, tx *sql.Tx, owner, sid uuid.UUID) error {
	return NewSessionRepository(r.db, r.dialect).LockActiveTx(ctx, tx, owner, sid, false)
}

// WithTx keeps the owner-scoped operation, readback and both receipts on the same connection.
func (r *ApplicationRepository) WithTx(fn func(*sql.Tx, *ApplicationRepository) error) error {
	return runInTx(r.db, func(tx *sql.Tx) error {
		return fn(tx, &ApplicationRepository{q: tx, dialect: r.dialect})
	})
}

func (r *ApplicationRepository) Create(app *models.Application) error {
	id := uuid.New()
	query := Q(r.dialect, `INSERT INTO applications (id, name, url, description, icon, category, owner_id)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`)
	_, err := r.q.Exec(query, id, app.Name, app.URL, app.Description, app.Icon, app.Category, app.OwnerID)
	if err != nil {
		return fmt.Errorf("creating application: %w", err)
	}
	app.ID = id
	app.CreatedAt = time.Now()
	app.UpdatedAt = time.Now()
	return nil
}

func (r *ApplicationRepository) GetByID(id uuid.UUID) (*models.Application, error) {
	app := &models.Application{}
	query := Q(r.dialect, `SELECT id, name, url, COALESCE(description,''), COALESCE(icon,''), COALESCE(category,''), owner_id, created_at, updated_at
		FROM applications WHERE id = $1`)
	err := r.q.QueryRow(query, id).Scan(
		&app.ID, &app.Name, &app.URL, &app.Description, &app.Icon, &app.Category, &app.OwnerID,
		dbTime(&app.CreatedAt), dbTime(&app.UpdatedAt),
	)
	if err != nil {
		return nil, fmt.Errorf("getting application: %w", err)
	}
	return app, nil
}

// GetByOwner is the access-checked read: it returns the application only when
// ownerID owns it (WHERE owner_id), so a caller cannot read another user's
// application by id. Bare GetByID is for trusted internal callers only.
func (r *ApplicationRepository) GetByOwner(id, ownerID uuid.UUID) (*models.Application, error) {
	app := &models.Application{}
	favorite := "FALSE"
	if r.dialect.DBType() == DBTypePostgres {
		favorite = `EXISTS (SELECT 1 FROM application_favorites f WHERE f.application_id=applications.id AND f.user_id=applications.owner_id)`
	}
	query := Q(r.dialect, `SELECT id, name, url, COALESCE(description,''), COALESCE(icon,''), COALESCE(category,''), owner_id, created_at, updated_at, `+favorite+`
		FROM applications WHERE id = $1 AND owner_id = $2`)
	err := r.q.QueryRow(query, id, ownerID).Scan(
		&app.ID, &app.Name, &app.URL, &app.Description, &app.Icon, &app.Category, &app.OwnerID,
		dbTime(&app.CreatedAt), dbTime(&app.UpdatedAt), &app.IsFavorite,
	)
	if err != nil {
		return nil, fmt.Errorf("getting application: %w", err)
	}
	return app, nil
}

func (r *ApplicationRepository) ListByOwner(ownerID uuid.UUID, search, category string, limit, offset int) ([]models.Application, int, error) {
	whereClause := ` WHERE owner_id = $1`
	args := []interface{}{ownerID}
	argIdx := 2

	if search != "" {
		whereClause += fmt.Sprintf(` AND (LOWER(name) LIKE LOWER($%d) OR LOWER(description) LIKE LOWER($%d))`, argIdx, argIdx)
		args = append(args, "%"+search+"%")
		argIdx++
	}
	if category != "" && category != "All" {
		whereClause += fmt.Sprintf(` AND category = $%d`, argIdx)
		args = append(args, category)
		argIdx++
	}

	// Count total
	countQuery := `SELECT COUNT(*) FROM applications` + whereClause
	var total int
	if err := QueryRowQ(r.q, r.dialect, countQuery, args...).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("counting applications: %w", err)
	}

	// Fetch page
	dataQuery := `SELECT id, name, url, COALESCE(description,''), COALESCE(icon,''), COALESCE(category,''), owner_id, created_at, updated_at
		FROM applications` + whereClause + ` ORDER BY created_at DESC,id`
	if limit > 0 {
		dataQuery += fmt.Sprintf(` LIMIT %d OFFSET %d`, limit, offset)
	}
	rows, err := QueryQ(r.q, r.dialect, dataQuery, args...)
	if err != nil {
		return nil, 0, fmt.Errorf("listing applications: %w", err)
	}
	defer rows.Close()

	var apps []models.Application
	for rows.Next() {
		var app models.Application
		if err := rows.Scan(&app.ID, &app.Name, &app.URL, &app.Description, &app.Icon, &app.Category,
			&app.OwnerID, dbTime(&app.CreatedAt), dbTime(&app.UpdatedAt)); err != nil {
			return nil, 0, fmt.Errorf("scanning application: %w", err)
		}
		apps = append(apps, app)
	}
	return apps, total, rows.Err()
}

func (r *ApplicationRepository) Update(app *models.Application) error {
	query := Q(r.dialect, `UPDATE applications SET name = $1, url = $2, description = $3, icon = $4, category = $5, updated_at = NOW()
		WHERE id = $6 AND owner_id = $7`)
	result, err := r.q.Exec(query, app.Name, app.URL, app.Description, app.Icon, app.Category, app.ID, app.OwnerID)
	if err != nil {
		return fmt.Errorf("updating application: %w", err)
	}
	rows, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if rows == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (r *ApplicationRepository) Delete(id, ownerID uuid.UUID) error {
	query := Q(r.dialect, `DELETE FROM applications WHERE id = $1 AND owner_id = $2`)
	result, err := r.q.Exec(query, id, ownerID)
	if err != nil {
		return fmt.Errorf("deleting application: %w", err)
	}
	rows, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if rows == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// Favorites

func (r *ApplicationRepository) ToggleFavorite(userID, appID uuid.UUID) (bool, error) {
	if r.db != nil {
		var saved bool
		err := r.WithTx(func(_ *sql.Tx, scoped *ApplicationRepository) error {
			var err error
			saved, err = scoped.ToggleFavorite(userID, appID)
			return err
		})
		return saved, err
	}
	// Serialize concurrent toggles against the owned application, even when
	// the favorite does not exist yet. Foreign and absent IDs are identical.
	selectOwned := `SELECT id FROM applications WHERE id=$1 AND owner_id=$2`
	if r.dialect.DBType() != DBTypeSQLite {
		selectOwned += " FOR UPDATE"
	}
	var id uuid.UUID
	if err := r.q.QueryRow(Q(r.dialect, selectOwned), appID, userID).Scan(&id); err != nil {
		return false, err
	}
	res, err := r.q.Exec(Q(r.dialect, `DELETE FROM application_favorites WHERE user_id=$1 AND application_id=$2`), userID, appID)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil || n > 0 {
		return false, err
	}
	_, err = r.q.Exec(Q(r.dialect, `INSERT INTO application_favorites(id,user_id,application_id) VALUES($1,$2,$3)`), uuid.New(), userID, appID)
	return err == nil, err
}

func (r *ApplicationRepository) GetFavoriteAppIDs(userID uuid.UUID) (map[uuid.UUID]bool, error) {
	query := Q(r.dialect, `SELECT f.application_id FROM application_favorites f
        JOIN applications a ON a.id=f.application_id AND a.owner_id=f.user_id WHERE f.user_id=$1`)
	rows, err := r.q.Query(query, userID)
	if err != nil {
		return nil, fmt.Errorf("listing favorites: %w", err)
	}
	defer rows.Close()

	favs := make(map[uuid.UUID]bool)
	for rows.Next() {
		var appID uuid.UUID
		if err := rows.Scan(&appID); err != nil {
			return nil, fmt.Errorf("scanning favorite: %w", err)
		}
		favs[appID] = true
	}
	return favs, rows.Err()
}

func (r *ApplicationRepository) GetCategories(ownerID uuid.UUID) ([]string, error) {
	query := Q(r.dialect, `SELECT DISTINCT category FROM applications WHERE owner_id = $1 AND category != '' ORDER BY category`)
	rows, err := r.q.Query(query, ownerID)
	if err != nil {
		return nil, fmt.Errorf("listing categories: %w", err)
	}
	defer rows.Close()

	var categories []string
	for rows.Next() {
		var cat string
		if err := rows.Scan(&cat); err != nil {
			return nil, fmt.Errorf("scanning category: %w", err)
		}
		categories = append(categories, cat)
	}
	return categories, rows.Err()
}
