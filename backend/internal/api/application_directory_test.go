package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/auth"
	"github.com/santapong/KeepSave/backend/internal/models"
	"github.com/santapong/KeepSave/backend/internal/repository"
	"github.com/santapong/KeepSave/backend/internal/service"
)

const directoryPath = "/api/v1/applications"
const directoryEntry = `{"name":"Importer","url":"https://service.example.invalid/intake","description":"daily notices","icon":"📥","category":"Operations"}`

func directoryFixture(t *testing.T) *coreFixture {
	t.Helper()
	f := newCoreFixture(t)
	svc := service.NewApplicationService(repository.NewApplicationRepository(f.db, f.d), repository.NewAuditRepository(f.db, f.d))
	f.r = NewRouter(Dependencies{
		CoreRelease: true, DisableLocalMCP: true, CORSOrigins: "http://localhost", JWTService: f.jwt,
		APIKeyRepo: f.keys, ProjectRepo: repository.NewProjectRepository(f.db, f.d), AuthHandler: &AuthHandler{},
		ApplicationHandler: NewApplicationHandler(svc), DB: f.db,
	})
	return f
}

func directoryCall(t *testing.T, f *coreFixture, method, path, body string, user uuid.UUID, key string, want int) *httptest.ResponseRecorder {
	t.Helper()
	w := f.request(method, path, body, user, key)
	if w.Code != want {
		t.Fatalf("%s directory status %d, want %d", method, w.Code, want)
	}
	return w
}

func newDirectoryEntry(t *testing.T, f *coreFixture) string {
	t.Helper()
	w := directoryCall(t, f, "POST", directoryPath, directoryEntry, f.owner, "", 201)
	var res struct {
		Application models.Application `json:"application"`
	}
	if json.Unmarshal(w.Body.Bytes(), &res) != nil || res.Application.OwnerID != f.owner || res.Application.ID == uuid.Nil {
		t.Fatal("missing owned application")
	}
	return directoryPath + "/" + res.Application.ID.String()
}

func TestPlatformApplicationDirectoryOwnershipAndReceipts(t *testing.T) {
	f := directoryFixture(t)
	path := newDirectoryEntry(t, f)
	id := strings.TrimPrefix(path, directoryPath+"/")
	read, _ := f.key([]string{"read"}, nil, nil)
	write, _ := f.key([]string{"write"}, nil, nil)
	scoped, _ := f.key([]string{"write:APP_*", "read:APP_*"}, nil, nil)
	directoryCall(t, f, "GET", path, "", uuid.Nil, read, 200)
	directoryCall(t, f, "POST", path+"/favorite", "", uuid.Nil, read, 403)
	directoryCall(t, f, "GET", path, "", uuid.Nil, scoped, 403)
	directoryCall(t, f, "GET", path, "", uuid.Nil, "", 401)
	for _, tc := range []struct{ method, suffix, body string }{
		{"GET", "", ""}, {"PUT", "", directoryEntry}, {"DELETE", "", ""}, {"POST", "/favorite", ""},
	} {
		directoryCall(t, f, tc.method, path+tc.suffix, tc.body, f.other, "", 404)
		directoryCall(t, f, tc.method, path+tc.suffix, tc.body, uuid.Nil, scoped, 403)
	}
	list := func(user uuid.UUID, count int, favorite bool) {
		t.Helper()
		w := directoryCall(t, f, "GET", directoryPath+"?search=notices&category=Operations", "", user, "", 200)
		var result struct {
			Applications []models.Application `json:"applications"`
			Total        int                  `json:"total"`
		}
		if json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Total != count || len(result.Applications) != count {
			t.Fatal("wrong owner or filter result")
		}
		if count > 0 && result.Applications[0].IsFavorite != favorite {
			t.Fatal("favorite not persisted")
		}
	}
	list(f.other, 0, false)
	list(f.owner, 1, false)
	if _, err := f.db.Exec(`INSERT INTO application_favorites(user_id,application_id) VALUES($1,$2)`, f.other, id); err == nil {
		t.Fatal("cross-owner favorite persisted")
	}
	directoryCall(t, f, "POST", path+"/favorite", "", f.owner, "", 200)
	list(f.owner, 1, true)
	next := strings.Replace(directoryEntry, "Importer", "Updated", 1)
	updated := directoryCall(t, f, "PUT", path, next, uuid.Nil, write, 200)
	w := directoryCall(t, f, "GET", path, "", f.owner, "", 200)
	for _, response := range []*httptest.ResponseRecorder{updated, w} {
		var value struct {
			Application models.Application `json:"application"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &value); err != nil || !value.Application.IsFavorite {
			t.Fatal("detail or update lost the stored favorite flag", err)
		}
	}
	if !strings.Contains(w.Body.String(), "Updated") {
		t.Fatal("new name missing")
	}
	directoryCall(t, f, "DELETE", path, "", f.owner, "", 204)
	directoryCall(t, f, "GET", path, "", f.owner, "", 404)
	list(f.owner, 0, false)
	var left int
	if err := f.db.QueryRow(`SELECT count(*) FROM application_favorites`).Scan(&left); err != nil || left != 0 {
		t.Fatal("orphaned favorite", err)
	}
	for _, action := range []string{"application.created", "application.updated", "application.favorite_toggled", "application.deleted"} {
		var events, jobs int
		err := f.db.QueryRow(`SELECT
            (SELECT count(*) FROM audit_log WHERE user_id=$1 AND action=$2 AND project_id IS NULL
                AND details=jsonb_build_object('application_id',$3::text)),
            (SELECT count(*) FROM outbox_jobs WHERE kind='audit.event' AND effect='local'
                AND payload=jsonb_build_object('action',$2::text,'application_id',$3::text))`, f.owner, action, id).Scan(&events, &jobs)
		if err != nil || events != 1 || jobs != 1 {
			t.Fatalf("wrong %s receipts, audit=%d jobs=%d err=%v", action, events, jobs, err)
		}
	}
}

func TestPlatformApplicationDirectoryAtomicFailures(t *testing.T) {
	f := directoryFixture(t)
	path := newDirectoryEntry(t, f)
	if _, err := f.db.Exec(`ALTER TABLE audit_log ADD CONSTRAINT refuse_directory CHECK(action NOT LIKE 'application.%') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	rollback := func() {
		t.Helper()
		directoryCall(t, f, "POST", directoryPath, directoryEntry, f.owner, "", 503)
		directoryCall(t, f, "PUT", path, strings.Replace(directoryEntry, "Importer", "Changed", 1), f.owner, "", 503)
		directoryCall(t, f, "POST", path+"/favorite", "", f.owner, "", 503)
		directoryCall(t, f, "DELETE", path, "", f.owner, "", 503)
		var unchanged bool
		err := f.db.QueryRow(`SELECT
            (SELECT count(*)=1 AND bool_and(name='Importer') FROM applications)
            AND NOT EXISTS(SELECT 1 FROM application_favorites)
            AND (SELECT count(*)=1 FROM audit_log WHERE action LIKE 'application.%')
            AND (SELECT count(*)=1 FROM outbox_jobs WHERE payload->>'action' LIKE 'application.%')`).Scan(&unchanged)
		if err != nil || !unchanged {
			t.Fatal("partial directory change", err)
		}
	}
	rollback()
	if _, err := f.db.Exec(`ALTER TABLE audit_log DROP CONSTRAINT refuse_directory;
        ALTER TABLE outbox_jobs ADD CONSTRAINT refuse_directory_job CHECK(kind <> 'audit.event') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	rollback()
	if _, err := f.db.Exec(`ALTER TABLE outbox_jobs DROP CONSTRAINT refuse_directory_job`); err != nil {
		t.Fatal(err)
	}
	directoryCall(t, f, "POST", path+"/favorite", "", f.owner, "", 200)
	w := directoryCall(t, f, "POST", path+"/favorite", "", f.owner, "", 200)
	if !strings.Contains(w.Body.String(), `"is_favorite":false`) {
		t.Fatal("favorite did not toggle off after recovery")
	}
}

func TestPlatformApplicationDirectoryInputAndLegacySafety(t *testing.T) {
	f := directoryFixture(t)
	path := newDirectoryEntry(t, f)
	for _, bad := range []string{
		`{"name":"bad","url":"javascript:void(0)"}`, `{"name":"bad","url":"https://user:pass@example.invalid"}`,
		`{"name":"bad","url":"https://example.invalid/?token=private-fixture"}`,
		`{"name":"bad","url":"https://example.invalid/#private-fixture"}`,
		`{"name":"bad","url":"https://example.invalid","icon":"https://example.invalid/image"}`,
		`{"name":"bad","url":"https://example.invalid","icon":"data:image/test"}`,
		`{"name":"bad","url":"https://example.invalid","owner_id":"untrusted"}`,
		`{"name":"bad","url":"https://example.invalid","url":"https://example.invalid"}`,
	} {
		directoryCall(t, f, "POST", directoryPath, bad, f.owner, "", 400)
		directoryCall(t, f, "PUT", path, bad, f.owner, "", 400)
	}
	if _, err := f.db.Exec(`UPDATE applications SET url='https://user:private-fixture@example.invalid',icon='https://private-fixture.invalid'`); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{path, directoryPath} {
		w := directoryCall(t, f, "GET", target, "", f.owner, "", 200)
		if strings.Contains(w.Body.String(), "private-fixture") || !strings.Contains(w.Body.String(), "Importer") {
			t.Fatal("legacy link not withheld")
		}
	}
	directoryCall(t, f, "PUT", path, directoryEntry, f.owner, "", 200)
	if _, err := f.db.Exec(`ALTER TABLE applications RENAME TO unavailable_directory`); err != nil {
		t.Fatal(err)
	}
	directoryCall(t, f, "GET", directoryPath, "", f.owner, "", 503)
}

func TestPlatformApplicationDirectoryRechecksExpiry(t *testing.T) {
	f := newCoreFixture(t)
	p := teamPrincipal(t, f, f.owner)
	tx, err := f.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.Exec("SELECT id FROM users WHERE id=$1 FOR UPDATE", f.owner); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	svc := service.NewApplicationService(repository.NewApplicationRepository(f.db, f.d), repository.NewAuditRepository(f.db, f.d)).ForCaller(ctx, p)
	done := make(chan error, 1)
	go func() { _, e := svc.Create("Importer", "https://example.invalid", "", "", "", f.owner, ""); done <- e }()
	waitForProjectLock(t, ctx, tx)
	if _, err = tx.Exec("UPDATE session_tokens SET expires_at=clock_timestamp() WHERE id=$1", p.SessionID); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err = <-done; !errors.Is(err, auth.ErrSessionInvalid) || ctx.Err() != nil {
		t.Fatal("expired owner admitted or unexpected refusal", err)
	}
	var n int
	if err = f.db.QueryRow("SELECT COUNT(*) FROM applications").Scan(&n); err != nil || n != 0 {
		t.Fatal("directory mutation persisted", err)
	}
}

func TestPlatformEnvExportNeverCached(t *testing.T) {
	f := newCoreFixture(t)
	for _, suffix := range []string{"", "&format=file"} {
		w := f.request("GET", "/api/v1/projects/"+f.project.String()+"/env-export?environment=alpha"+suffix, "", f.owner, "")
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("export returned %d without the required cache policy", w.Code)
		}
	}
}
