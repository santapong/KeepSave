package vault

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/santapong/KeepSave/backend/internal/crypto"
)

func TestBackupChecksRevisionNonceUniquenessBeforeRecovery(t *testing.T) {
	keys, err := crypto.NewService(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	dek, err := keys.GenerateDEK()
	if err != nil {
		t.Fatal(err)
	}
	defer crypto.SecureZero(dek)
	wrapped, n, err := keys.EncryptDEK(dek)
	if err != nil {
		t.Fatal(err)
	}
	cipher, nonce, err := crypto.Encrypt(dek, []byte("fixture"))
	if err != nil {
		t.Fatal(err)
	}
	key, project, id := uuid.New(), uuid.New(), uuid.New()
	m := manifest{Format: BackupFormat, ProjectID: project, CurrentKeyID: key,
		Keys:      []backupKey{{ID: key, Ciphertext: wrapped, Nonce: n}},
		Entries:   []backupEntry{{KeyID: key, Record: Record{ProjectID: project, ID: id, Revision: 1}}},
		Revisions: []backupRevision{{SecretID: id, KeyID: key, Revision: 1, Operation: "create", Ciphertext: cipher, Nonce: nonce}},
		Snapshots: []backupSnapshot{{KeyID: key, Ciphertext: cipher, Nonce: nonce}},
	}
	seal := func() Bundle {
		data, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		encrypted, iv, err := keys.EncryptServiceSecret(data)
		if err != nil {
			t.Fatal(err)
		}
		hash := sha256.Sum256(encrypted)
		return Bundle{Format: BackupFormat, Ciphertext: encrypted, Nonce: iv, SHA256: hex.EncodeToString(hash[:])}
	}
	if _, err := VerifyBackup(seal(), keys); err != nil {
		t.Fatal("a snapshot may reference a seal", err)
	}
	m.Entries[0].Record.Revision = 2
	duplicate := m.Revisions[0]
	duplicate.Revision = 2
	duplicate.Operation = "update"
	m.Revisions = append(m.Revisions, duplicate)
	b := seal()
	if _, err = VerifyBackup(b, keys); err == nil {
		t.Fatal("accepted a duplicate revision seal")
	}
	if _, err = verifiedManifest(b, keys); err == nil {
		t.Fatal("preview accepted a duplicate revision seal")
	}
}
