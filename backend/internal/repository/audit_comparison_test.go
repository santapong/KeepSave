package repository

import (
	"encoding/hex"
	"strings"
	"testing"
)

func TestAuditVerificationPreservesStoredHexAndRejectsMalformedRows(t *testing.T) {
	repo, db := newChainAuditRepo(t)
	auditRow(t, repo, "secret.created", 1)
	readHash := func() string {
		t.Helper()
		var hash string
		if err := db.QueryRow("SELECT entry_hash FROM audit_log").Scan(&hash); err != nil {
			t.Fatal(err)
		}
		return hash
	}
	stored := readHash()
	decoded, err := hex.DecodeString(stored)
	if err != nil || len(decoded) != 32 || stored != strings.ToLower(stored) {
		t.Fatal("unexpected audit representation")
	}
	if broken, err := repo.VerifyChain(); err != nil || broken != nil {
		t.Fatal("retained chain refused", err)
	}
	if readHash() != stored {
		t.Fatal("verification rewrote history")
	}

	for _, invalid := range []string{stored[:63], "z" + stored[1:]} {
		if _, err := db.Exec("UPDATE audit_log SET entry_hash=?", invalid); err != nil {
			t.Fatal(err)
		}
		if broken, err := repo.VerifyChain(); err != nil || broken == nil {
			t.Fatal("bad row not identified", err)
		}
		if deleted, err := repo.DeleteOlderThan(30); err == nil || deleted != 0 {
			t.Fatal("prune accepted a malformed row")
		}
		if readHash() != invalid {
			t.Fatal("failed prune changed history")
		}
	}
	if _, err := db.Exec("UPDATE audit_log SET entry_hash=?", stored); err != nil {
		t.Fatal(err)
	}
	if broken, err := repo.VerifyChain(); err != nil || broken != nil {
		t.Fatal("original chain refused", err)
	}
	if _, err := db.Exec("UPDATE audit_chain_head SET entry_hash=? WHERE id=1", stored[:63]); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.VerifyChain(); err == nil {
		t.Fatal("malformed stored head accepted")
	}
	for _, age := range []string{"-100 days", "-1 day"} {
		if _, err := db.Exec("UPDATE audit_log SET created_at=datetime('now', ?)", age); err != nil {
			t.Fatal(err)
		}
		if deleted, err := repo.DeleteOlderThan(30); err == nil || deleted != 0 {
			t.Fatal("pruning accepted an inconsistent audit head")
		}
		var head string
		if err := db.QueryRow("SELECT entry_hash FROM audit_chain_head WHERE id=1").Scan(&head); err != nil {
			t.Fatal(err)
		}
		if head != stored[:63] || readHash() != stored {
			t.Fatal("failed prune changed the durable head or the retained history")
		}
	}
}
