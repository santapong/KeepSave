package auth

import "testing"

func TestJWKSPublicExponentWireFormat(t *testing.T) {
	_, ks := newRS256Service(t)
	keys := ks.PublicKeySet()
	if len(keys) != 1 || keys[0].E != "AQAB" {
		t.Fatal("unexpected generated public exponent")
	}
	// Exercise serialization on a fresh in-memory fixture only. Never use the
	// altered public fields for signing or validation.
	for _, test := range []struct {
		exponent int
		wire     string
	}{
		{3, "Aw"}, {17, "EQ"}, {65537, "AQAB"}, {-1, ""}, {0, ""}, {1, ""}, {2, ""}, {4, ""},
	} {
		ks.signing.priv.PublicKey.E = test.exponent
		set := ks.PublicKeySet()
		if test.wire == "" {
			if len(set) != 0 {
				t.Errorf("published invalid exponent %d", test.exponent)
			}
		} else if len(set) != 1 || set[0].E != test.wire || set[0].N != keys[0].N || set[0].Kid != keys[0].Kid {
			t.Errorf("wire form changed for exponent %d", test.exponent)
		}
	}
}
