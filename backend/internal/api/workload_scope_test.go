package api

import (
	"testing"

	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/repository"
	"github.com/santapong/KeepSave/backend/internal/service"
)

func TestWorkloadScopesDoNotGrantAccountActions(t *testing.T) {
	f := newPlatformFixture(t)
	ar := repository.NewAuditRepository(f.db, f.d)
	apps := service.NewApplicationService(repository.NewApplicationRepository(f.db, f.d), ar)
	f.r = NewRouter(Dependencies{CoreRelease: true, DisableLocalMCP: true, CORSOrigins: "http://localhost",
		JWTService: f.jwt, APIKeyRepo: f.keys, ProjectRepo: repository.NewProjectRepository(f.db, f.d),
		AuthHandler: &AuthHandler{}, AgentHandler: NewAgentHandler(nil, service.NewAgentAnalyticsService(f.db, f.d), nil), ApplicationHandler: NewApplicationHandler(apps), DB: f.db})
	alpha := "alpha"
	filtered, _ := f.key([]string{"read:IMPORT_*", "write:IMPORT_*"}, nil, nil)
	limited, _ := f.key([]string{"read", "write"}, &alpha, nil)
	read, _ := f.key([]string{"read"}, nil, nil)
	write, _ := f.key([]string{"write"}, nil, nil)
	path := "/api/v1/applications"
	for _, key := range []string{filtered, limited} {
		for _, tc := range []struct{ method, path string }{
			{"GET", path}, {"GET", "/api/v1/agent/activity"}, {"POST", path},
			{"DELETE", path + "/" + uuid.NewString()},
		} {
			if got := f.call(tc.method, tc.path, "{}", key, uuid.Nil).Code; got != 403 {
				t.Errorf("restricted %s %s returned %d", tc.method, tc.path, got)
			}
		}
	}
	if got := f.call("POST", path, "{}", read, uuid.Nil).Code; got != 403 {
		t.Errorf("read-only mutation returned %d", got)
	}
	if got := f.call("GET", path, "", write, uuid.Nil).Code; got != 403 {
		t.Errorf("write-only list returned %d", got)
	}
	for _, tc := range []struct {
		key  string
		user uuid.UUID
	}{{read, uuid.Nil}, {"", f.owner}} {
		if got := f.call("GET", "/api/v1/agent/activity", "", tc.key, tc.user).Code; got != 200 {
			t.Errorf("activity summary returned %d", got)
		}
		// Only the PostgreSQL fixture installs the application directory.
		if f.d.DBType() == repository.DBTypePostgres {
			if got := f.call("GET", path, "", tc.key, tc.user).Code; got != 200 {
				t.Errorf("directory returned %d", got)
			}
		}
		// Verify route admission independently of directory persistence.
		if got := f.call("GET", path+"/invalid-id", "", tc.key, tc.user).Code; got != 400 {
			t.Errorf("expected application ID validation, got %d", got)
		}
	}
}
