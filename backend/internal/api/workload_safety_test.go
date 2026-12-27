package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/auth"
	"github.com/santapong/KeepSave/backend/internal/policy"
	"github.com/santapong/KeepSave/backend/internal/repository"
	"github.com/santapong/KeepSave/backend/internal/service"
	"github.com/santapong/KeepSave/backend/internal/vault"
)

func TestWorkloadPreviewNamesOnly(t *testing.T) {
	f := newCoreFixture(t)
	base := "/api/v1/projects/" + f.project.String()
	for _, body := range []string{
		`{"environment":"alpha","key":"APP_TOKEN","value":"never-return-this"}`,
		`{"environment":"uat","key":"APP_TOKEN","value":"different"}`,
	} {
		if got := f.request("POST", base+"/secrets", body, f.owner, "").Code; got != 201 {
			t.Fatal(got)
		}
	}
	path := "/api/v1/api-keys/preview"
	prefix := fmt.Sprintf(`{"project_id":%q,`, f.project)
	scoped := prefix + `"environment":"alpha","scopes":["read:APP_*","read:APP_TOKEN"]}`
	w := f.request("POST", path, scoped, f.owner, "")
	p := coreDecode[service.KeyPreview](t, w, 200)
	if w.Header().Get("Cache-Control") != "no-store" || p.Truncated || len(p.Matches) != 1 || p.Matches[0].Key != "APP_TOKEN" || p.Matches[0].Environment != "alpha" {
		t.Fatal("preview did not match grant")
	}
	var shape map[string]json.RawMessage
	var fields []map[string]json.RawMessage
	if json.Unmarshal(w.Body.Bytes(), &shape) != nil || len(shape) != 2 || json.Unmarshal(shape["matches"], &fields) != nil || len(fields[0]) != 2 {
		t.Fatal("unexpected preview fields")
	}
	all := coreDecode[service.KeyPreview](t, f.request("POST", path, prefix+`"scopes":["read:APP_TOKEN"]}`, f.owner, ""), 200)
	if len(all.Matches) != 2 {
		t.Fatal("explicit cross-environment preview failed")
	}
	for _, body := range []string{`"environment":"","scopes":["read"]}`, `"scopes":["read:*"]}`, `"scopes":["read:X**"]}`, `"scopes":[]}`, `"scopes":["read"],"scopes":["read:X"]}`, `"scopes":["read"],"value":"redacted"}`} {
		if got := f.request("POST", path, prefix+body, f.owner, "").Code; got != 400 {
			t.Fatalf("invalid preview status %d", got)
		}
	}
	if got := f.request("POST", path, scoped, f.other, "").Code; got != 403 {
		t.Fatalf("foreign preview %d", got)
	}
	if got := f.request("POST", path, scoped, uuid.Nil, "").Code; got != 401 {
		t.Fatalf("anonymous preview %d", got)
	}
	var reads int
	if err := f.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE project_id=$1 AND action IN ('secret.read','apikey.created')`, f.project).Scan(&reads); err != nil || reads != 0 {
		t.Fatal("preview read values or created a key", err)
	}
}

func TestWorkloadHealthIsBoundedAuditedAndRevocable(t *testing.T) {
	f := newCoreFixture(t)
	path := "/api/v1/projects/" + f.project.String() + "/workload-health"
	safety := "/api/v1/projects/" + f.project.String() + "/key-safety"
	raw, id := f.key([]string{"read:APP_*"}, nil, nil)
	write, _ := f.key([]string{"write"}, nil, nil)
	past := time.Now().Add(-time.Hour)
	expired, _ := f.key([]string{"read"}, nil, &past)
	body := `{"status":"provider_rejected"}`
	for _, bad := range []string{`{}`, `{"status":"unknown"}`, `{"status":"success","url":"https://example.invalid"}`, `{"status":"success","status":"success"}`, `{"Status":"success"}`, body + body, body + strings.Repeat(" ", 150)} {
		if got := f.request("POST", path, bad, uuid.Nil, raw).Code; got != 400 {
			t.Fatalf("bad report %d", got)
		}
	}
	for _, test := range []struct {
		path, key string
		user      uuid.UUID
		want      int
	}{
		{path, "", uuid.Nil, 401}, {path, expired, uuid.Nil, 401}, {path, "", f.owner, 403}, {path, write, uuid.Nil, 403},
		{strings.Replace(path, f.project.String(), f.foreign.String(), 1), raw, uuid.Nil, 403},
		{path, raw, uuid.Nil, 204}, {path, raw, uuid.Nil, 429},
	} {
		if got := f.request("POST", test.path, body, test.user, test.key).Code; got != test.want {
			t.Fatalf("got %d want %d", got, test.want)
		}
	}
	if f.request("GET", safety, "", f.other, "").Code != 403 || f.request("GET", safety, "", uuid.Nil, raw).Code != 401 {
		t.Fatal("health visible outside owner session")
	}
	data := coreDecode[service.KeySafety](t, f.request("GET", safety, "", f.owner, ""), 200)
	if !data.ReportsSupported || len(data.Reports) != 1 || data.Reports[0].KeyID != id || data.Reports[0].Status != "provider_rejected" || data.Reports[0].ReportedAt.IsZero() {
		t.Fatal("wrong key report")
	}
	var receipts, jobs int
	if err := f.db.QueryRow(`SELECT (SELECT COUNT(*) FROM audit_log WHERE project_id=$1 AND action='workload.health_reported'
        AND details->>'key_id'=$2 AND details->>'status'='provider_rejected' AND details::text NOT LIKE '%' || $3 || '%'),
        (SELECT COUNT(*) FROM outbox_jobs WHERE payload->>'action'='workload.health_reported' AND payload->>'key_id'=$2)`, f.project, id.String(), raw).Scan(&receipts, &jobs); err != nil || receipts != 1 || jobs != 1 {
		t.Fatal("wrong audit or job count", err)
	}
	if _, err := f.db.Exec(`UPDATE api_key_health SET reported_at=NOW()-INTERVAL '1 minute'`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`ALTER TABLE audit_log ADD CONSTRAINT block_report CHECK(action<>'workload.health_reported') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	if got := f.request("POST", path, `{"status":"success"}`, uuid.Nil, raw).Code; got != 500 {
		t.Fatalf("audit failure returned %d", got)
	}
	data = coreDecode[service.KeySafety](t, f.request("GET", safety, "", f.owner, ""), 200)
	if len(data.Reports) != 1 || data.Reports[0].Status != "provider_rejected" {
		t.Fatal("health changed without audit")
	}
	if got := f.request("DELETE", "/api/v1/api-keys/"+id.String(), "", f.owner, "").Code; got != 204 {
		t.Fatal(got)
	}
	if got := f.request("POST", path, body, uuid.Nil, raw).Code; got != 401 {
		t.Fatal("revocation ignored")
	}
	data = coreDecode[service.KeySafety](t, f.request("GET", safety, "", f.owner, ""), 200)
	if len(data.Reports) != 0 {
		t.Fatal("deleted key retained a live report")
	}
}

func TestWorkloadKeyUsageAndNonceUniqueness(t *testing.T) {
	f := newCoreFixture(t)
	base := "/api/v1/projects/" + f.project.String()
	check := func(count int64, warn bool) {
		t.Helper()
		data := coreDecode[service.KeySafety](t, f.request("GET", base+"/key-safety", "", f.owner, ""), 200)
		if data.Encryption == nil || data.Encryption.SealedRevisions != count || data.Encryption.RotationRecommended != warn || data.Encryption.WarningAt != 1<<28 {
			t.Fatal("key usage mismatch")
		}
	}
	check(1, false)
	// The same data key cannot commit the same nonce on another revision.
	_, err := f.db.Exec(`INSERT INTO vault_revisions(secret_id,project_id,revision,key_id,encrypted_value,nonce,operation)
      SELECT secret_id,project_id,revision+1,key_id,encrypted_value,nonce,'update' FROM vault_revisions WHERE project_id=$1`, f.project)
	if err == nil || !strings.Contains(err.Error(), "vault_revision_key_nonce") {
		t.Fatal("duplicate not rejected by nonce guard", err)
	}
	check(1, false)
	if _, err = f.db.Exec(`UPDATE vault_key_usage SET sealed_revisions=$1 WHERE key_id=(SELECT current_key_id FROM vault_projects WHERE project_id=$2)`, 1<<28, f.project); err != nil {
		t.Fatal(err)
	}
	check(1<<28, true)
	if got := f.request("POST", base+"/rotate-keys", "", f.owner, "").Code; got != 200 {
		t.Fatalf("rotate returned %d", got)
	}
	check(1, false)
	var id uuid.UUID
	if err = f.db.QueryRow(`SELECT secret_id FROM vault_entries WHERE project_id=$1`, f.project).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if got := f.request("DELETE", base+"/secrets/"+id.String()+"?expected_revision=2", "", f.owner, "").Code; got != 204 {
		t.Fatal(got)
	}
	check(1, false)
}

func TestWorkloadReportRechecksKeyAfterProjectLock(t *testing.T) {
	f := newCoreFixture(t)
	_, id := f.key([]string{"read"}, nil, nil)
	tx, err := f.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`SELECT id FROM projects WHERE id=$1 FOR UPDATE`, f.project); err != nil {
		t.Fatal(err)
	}
	svc := service.NewAPIKeyService(f.keys, repository.NewProjectRepository(f.db, f.d), repository.NewAuditRepository(f.db, f.d))
	p := policy.Principal{Kind: policy.APIKey, SubjectID: id, ActorID: f.owner}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- svc.ReportHealth(ctx, p, f.project, "success") }()
	waitForProjectLock(t, ctx, tx)
	if _, err = tx.Exec(`DELETE FROM api_keys WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err = <-done; !errors.Is(err, vault.ErrDenied) || ctx.Err() != nil {
		t.Fatal("expected live authorization denial after waiting", err)
	}
	var n int
	if err = f.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action='workload.health_reported'`).Scan(&n); err != nil || n != 0 {
		t.Fatal("denied report left audit entries", err)
	}
}

func waitForProjectLock(t *testing.T, ctx context.Context, tx *sql.Tx) {
	t.Helper()
	for {
		var blocked bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))`).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestWorkloadPreviewRechecksExpiredSessionAfterWait(t *testing.T) {
	f := newCoreFixture(t)
	p := teamPrincipal(t, f, f.owner)
	ar := repository.NewAuditRepository(f.db, f.d)
	svc := service.NewAPIKeyService(f.keys, repository.NewProjectRepository(f.db, f.d), ar)
	svc.EnableSessions(service.NewSessionService(f.db, f.d, f.jwt, ar))
	tx, err := f.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`SELECT id FROM projects WHERE id=$1 FOR UPDATE`, f.project); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, e := svc.Preview(ctx, p, f.project, []string{"read"}, "alpha")
		done <- e
	}()
	waitForProjectLock(t, ctx, tx)
	// Move only the fixture's stored expiry between the waiter's transaction
	// start and its lock acquisition. The signed claim itself is still live.
	if _, err = tx.Exec(`UPDATE session_tokens SET expires_at=clock_timestamp() WHERE id=$1`, p.SessionID); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err = <-done; !errors.Is(err, auth.ErrSessionInvalid) || ctx.Err() != nil {
		t.Fatal("expired session was not refused by the wall-clock check", err)
	}
}
