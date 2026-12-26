//! Cross-language contract against the unmodified Go implementation.
#[path = "../src/vault_crypto.rs"]
mod vault_crypto;

use ring::{
    aead::{self, Aad, LessSafeKey, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
use std::{
    env,
    io::Write,
    process::{Command, Stdio},
};
use zeroize::Zeroizing;

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    SystemRandom::new().fill(&mut bytes).unwrap();
    bytes
}

// Only the test peer wraps synthetic data keys. Use the production sealing
// path for the submitted value, then have KeepSave's Go package open it.
fn seal(key: &[u8; 32], data: &[u8]) -> ([u8; 12], Vec<u8>) {
    let nonce = random();
    let key = LessSafeKey::new(UnboundKey::new(&aead::AES_256_GCM, key).unwrap());
    let mut bytes = data.to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::empty(),
        &mut bytes,
    )
    .unwrap();
    (nonce, bytes)
}

fn request(master: &[u8; 32], value: &[u8]) -> Zeroizing<Vec<u8>> {
    let key = Zeroizing::new(random::<32>());
    let (wn, wrapped) = seal(master, key.as_slice());
    let sealed = vault_crypto::seal_value(master, &wn, wrapped.clone(), value)
        .expect("Rust could not seal the synthetic value");
    let audit = vault_crypto::audit_key(master);
    let mut frame = Zeroizing::new(Vec::with_capacity(152 + value.len()));
    for part in [
        master.as_slice(),
        audit.as_slice(),
        &wn,
        &wrapped,
        &sealed.nonce,
        sealed.ciphertext.as_slice(),
    ] {
        frame.extend_from_slice(part);
    }
    frame
}

fn go(frame: &[u8]) -> Option<Vec<u8>> {
    let reference =
        env::var_os("KEEPSAVE_GO_CRYPTO_REFERENCE").expect("build tests/go-interop first");
    let mut child = Command::new(reference)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(frame).unwrap();
    let output = child.wait_with_output().unwrap();
    match output.status.code() {
        Some(0) => Some(output.stdout),
        Some(1) if output.stdout.is_empty() => None,
        _ => panic!("unexpected interop process result"),
    }
}

fn decode(master: &[u8; 32], reply: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    if reply.len() < 72 {
        return None;
    }
    vault_crypto::open_value(
        master,
        &reply[..12],
        reply[12..60].to_vec(),
        &reply[60..72],
        reply[72..].to_vec(),
    )
}

#[test]
fn rust_to_go_then_go_to_rust_with_new_data_keys() {
    let master = Zeroizing::new(random());
    let large = vec![b'x'; 1024 * 1024];
    let mut retained = Vec::new();
    for value in [
        b"".as_slice(),
        b"a",
        "ไทย🌏\n\u{0000}value".as_bytes(),
        &[255, 0, 1, 128],
        &large,
    ] {
        let frame = request(&master, value);
        let reply = go(&frame).expect("Go could not read Rust envelope or verify audit derivation");
        assert!(reply.len() == 88 + value.len());
        assert!(decode(&master, &reply).is_some_and(|v| v.as_slice() == value));
        retained.push((reply, value));
    }
    for (reply, value) in retained {
        assert!(decode(&master, &reply).is_some_and(|v| v.as_slice() == value));
    }
}

#[test]
fn both_peers_reject_damaged_envelopes_and_wrong_keys() {
    let master = Zeroizing::new(random());
    let frame = request(&master, b"synthetic");
    let reply = go(&frame).expect("valid reference round trip");
    let other = Zeroizing::new(random());
    assert!(decode(&other, &reply).is_none());
    let mut wrong_master = frame.clone();
    wrong_master[..32].copy_from_slice(other.as_slice());
    wrong_master[32..64].copy_from_slice(vault_crypto::audit_key(&other).as_slice());
    assert!(go(&wrong_master).is_none());
    for i in [0, 12, 59, 60, 72, reply.len() - 1] {
        let mut bad = reply.clone();
        bad[i] ^= 1;
        assert!(decode(&master, &bad).is_none());
        let mut bad = frame.clone();
        bad[64 + i] ^= 1;
        assert!(go(&bad).is_none());
    }
    assert!(decode(&master, &reply[..80]).is_none());
    assert!(go(&frame[..140]).is_none());
    for n in [0, 11, 13] {
        let bad = vec![0; n];
        assert!(
            vault_crypto::open_value(
                &master,
                &bad,
                reply[12..60].to_vec(),
                &reply[60..72],
                reply[72..].to_vec()
            )
            .is_none()
        );
        assert!(
            vault_crypto::open_value(
                &master,
                &reply[..12],
                reply[12..60].to_vec(),
                &bad,
                reply[72..].to_vec()
            )
            .is_none()
        );
    }
}
