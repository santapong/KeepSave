//! Read the existing Go AES-256-GCM envelope. Both layers use a separate
//! 12-byte nonce, ciphertext with its suffix tag, and empty associated data.
use hmac::{Hmac, Mac};
use ring::aead::{self, Aad, LessSafeKey, Nonce, UnboundKey};
use sha2::Sha256;
use zeroize::Zeroizing;

pub(crate) fn audit_key(master: &[u8; 32]) -> Zeroizing<[u8; 32]> {
    let mut mac = Hmac::<Sha256>::new_from_slice(master).expect("fixed HMAC key length");
    mac.update(b"keepsave/audit-chain/v1");
    Zeroizing::new(mac.finalize().into_bytes().into())
}

fn open(key: &[u8], nonce: &[u8], ciphertext: Vec<u8>) -> Option<Zeroizing<Vec<u8>>> {
    let mut buffer = Zeroizing::new(ciphertext);
    let nonce = Nonce::try_assume_unique_for_key(nonce).ok()?;
    let key = LessSafeKey::new(UnboundKey::new(&aead::AES_256_GCM, key).ok()?);
    let len = key
        .open_in_place(nonce, Aad::empty(), &mut buffer)
        .ok()?
        .len();
    buffer.truncate(len);
    Some(buffer)
}

pub(crate) fn open_value(
    master: &[u8; 32],
    key_nonce: &[u8],
    wrapped_key: Vec<u8>,
    value_nonce: &[u8],
    ciphertext: Vec<u8>,
) -> Option<Zeroizing<Vec<u8>>> {
    if wrapped_key.len() != 32 + aead::AES_256_GCM.tag_len() {
        return None;
    }
    let dek = open(master, key_nonce, wrapped_key)?;
    open(&dek, value_nonce, ciphertext)
}
