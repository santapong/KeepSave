package crypto

import (
	"bytes"
	"testing"
)

func TestEnvelopeRequiresAES256AtBothLayers(t *testing.T) {
	master := bytes.Repeat([]byte{1}, 32)
	s, err := NewService(master)
	if err != nil {
		t.Fatal(err)
	}
	for _, size := range []int{0, 16, 24, 31, 33} {
		k := make([]byte, size)
		if _, _, err := s.EncryptDEK(k); err == nil {
			t.Errorf("wrapped a %d-byte DEK", size)
		}
		if _, _, err := Encrypt(k, []byte("fixture")); err == nil {
			t.Errorf("used %d-byte key", size)
		}
		// An authenticated plaintext of the wrong size is still not a DEK.
		blob, n, err := encrypt(master, k)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := s.DecryptDEK(blob, n); err == nil || got != nil {
			t.Errorf("accepted %d-byte DEK", size)
		}
	}
}

func TestEnvelopeRejectsMalformedValues(t *testing.T) {
	k := bytes.Repeat([]byte{3}, 32)
	data, n, err := Encrypt(k, []byte("fixture"))
	if err != nil {
		t.Fatal(err)
	}
	for _, pair := range []struct{ data, nonce []byte }{
		{nil, n}, {data[:15], n}, {data, n[:11]}, {data, append(bytes.Clone(n), 0)}, {data[:len(data)-1], n},
	} {
		if got, err := Decrypt(k, pair.data, pair.nonce); err == nil || got != nil {
			t.Fatal("expected failure without plaintext")
		}
	}
}

func TestEnvelopeOwnsMasterMaterial(t *testing.T) {
	input := bytes.Repeat([]byte{7}, 32)
	other, err := NewService(bytes.Clone(input))
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewService(input)
	if err != nil {
		t.Fatal(err)
	}
	SecureZero(input)
	dek := bytes.Repeat([]byte{2}, 32)
	blob, n, err := s.EncryptDEK(dek)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := other.DecryptDEK(blob, n); err != nil || !bytes.Equal(dek, got) {
		t.Fatal("wrapped key depends on the caller buffer")
	}
}
