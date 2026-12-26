// Test-only peer for vault_interop.rs. Synthetic bytes travel over anonymous
// pipes. The reference is KeepSave's actual Go code, not a second test cipher.
package main

import (
	"bytes"
	"io"
	"os"

	"github.com/santapong/KeepSave/backend/internal/crypto"
)

func main() {
	if !exchange(os.Stdin, os.Stdout) {
		os.Exit(1)
	}
}

// Request: test master, derived audit key, wrapping nonce, wrapped DEK,
// value nonce and authenticated ciphertext. The reply uses a fresh Go DEK.
func exchange(input io.Reader, output io.Writer) bool {
	frame, err := io.ReadAll(io.LimitReader(input, 2<<20))
	defer crypto.SecureZero(frame)
	if err != nil || len(frame) < 136+16 {
		return false
	}
	service, err := crypto.NewService(frame[:32])
	if err != nil {
		return false
	}
	audit := service.DeriveAuditChainKey()
	defer crypto.SecureZero(audit)
	if !bytes.Equal(audit, frame[32:64]) {
		return false
	}
	dek, err := service.DecryptDEK(frame[76:124], frame[64:76])
	if err != nil || len(dek) != 32 {
		return false
	}
	defer crypto.SecureZero(dek)
	value, err := crypto.Decrypt(dek, frame[136:], frame[124:136])
	if err != nil {
		return false
	}
	defer crypto.SecureZero(value)
	next, err := service.GenerateDEK()
	if err != nil {
		return false
	}
	defer crypto.SecureZero(next)
	wrapped, wn, err := service.EncryptDEK(next)
	if err != nil {
		return false
	}
	sealed, vn, err := crypto.Encrypt(next, value)
	if err != nil {
		return false
	}
	for _, part := range [][]byte{wn, wrapped, vn, sealed} {
		if _, err := output.Write(part); err != nil {
			return false
		}
	}
	return true
}
