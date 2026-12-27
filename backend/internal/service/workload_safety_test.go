package service

import (
	"errors"
	"testing"

	"github.com/santapong/KeepSave/backend/internal/vault"
)

func TestPreviewPatternContract(t *testing.T) {
	for _, scope := range []string{"", "promote", "read:", "read:*", "read:**", "read:*ANY", "read:X*Y", "read:BAD KEY", "delete:X=", "admin", "Read:KEY"} {
		if _, err := previewPatterns([]string{scope}); !errors.Is(err, vault.ErrInvalid) {
			t.Errorf("unexpectedly accepted %q", scope)
		}
	}
	for _, scope := range []string{"read", "delete:X", "write:APP_*", "read:ONE:TWO"} {
		if _, err := previewPatterns([]string{scope}); err != nil {
			t.Errorf("rejected %q", scope)
		}
	}
}
