//! Wire-compatible with backend/internal/repository/audit_repo.go. These
//! functions accept only the installation's 32-byte derived audit key.
use futures_util::TryStreamExt;
use hmac::{Hmac, Mac};
use serde::Serialize;
use serde_json::{Serializer, Value, ser::Formatter};
use sha2::Sha256;
use sqlx::PgPool;
use std::{
    collections::HashMap,
    io::{self, Write},
};
use uuid::Uuid;

const INVALID: &str = "audit chain verification failed";
const UNAVAILABLE: &str = "audit chain verification unavailable";

// The Go verifier unmarshals JSONB as interface{} (every number is float64)
// and re-marshals it with encoding/json's default HTML escaping.
pub(crate) struct GoJson;

impl Formatter for GoJson {
    fn write_string_fragment<W: ?Sized + Write>(
        &mut self,
        out: &mut W,
        text: &str,
    ) -> io::Result<()> {
        let mut start = 0;
        for (index, ch) in text.char_indices() {
            if matches!(ch, '<' | '>' | '&' | '\u{2028}' | '\u{2029}') {
                out.write_all(&text.as_bytes()[start..index])?;
                write!(out, "\\u{:04x}", ch as u32)?;
                start = index + ch.len_utf8();
            }
        }
        out.write_all(&text.as_bytes()[start..])
    }

    fn write_i64<W: ?Sized + Write>(&mut self, out: &mut W, value: i64) -> io::Result<()> {
        self.write_f64(out, value as f64)
    }

    fn write_u64<W: ?Sized + Write>(&mut self, out: &mut W, value: u64) -> io::Result<()> {
        self.write_f64(out, value as f64)
    }

    fn write_f64<W: ?Sized + Write>(&mut self, out: &mut W, value: f64) -> io::Result<()> {
        let mut buffer = ryu::Buffer::new();
        let rendered = buffer.format_finite(value);
        let Some((mantissa, exponent)) = rendered.split_once('e') else {
            return out.write_all(rendered.strip_suffix(".0").unwrap_or(rendered).as_bytes());
        };
        let exponent: i32 = exponent.parse().map_err(|_| io::ErrorKind::InvalidData)?;
        // Both encoders choose the shortest round-tripping digits. Go keeps
        // decimal notation for exponents -6 through 20 and signs positive exponents.
        if !(-6..=20).contains(&exponent) {
            return write!(out, "{mantissa}e{exponent:+}");
        }
        if value.is_sign_negative() {
            out.write_all(b"-")?;
        }
        let digits = mantissa.trim_start_matches('-').replace('.', "");
        if exponent < 0 {
            return write!(out, "0.{}{digits}", "0".repeat((-exponent - 1) as usize));
        }
        let split = exponent as usize + 1;
        if split >= digits.len() {
            write!(out, "{digits}{}", "0".repeat(split - digits.len()))
        } else {
            write!(out, "{}.{}", &digits[..split], &digits[split..])
        }
    }
}

fn canonical_details(raw: &str) -> Result<Vec<u8>, &'static str> {
    let mut value: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    value.sort_all_objects();
    let mut json = Serializer::with_formatter(Vec::new(), GoJson);
    value.serialize(&mut json).map_err(|_| INVALID)?;
    Ok(json.into_inner())
}

fn entry_mac(key: &[u8; 32], fields: [&[u8]; 7]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts 32-byte keys");
    for bytes in fields {
        mac.update(&(bytes.len() as u64).to_be_bytes());
        mac.update(bytes);
    }
    mac
}

pub(crate) fn revocation_hash(
    key: &[u8; 32],
    previous: &str,
    actor: Uuid,
    target: Uuid,
    ip: &str,
) -> String {
    let details = format!(r#"{{"session_id":"{target}"}}"#);
    let mac = entry_mac(
        key,
        [
            previous.as_bytes(),
            actor.to_string().as_bytes(),
            b"",
            b"auth.session_revoked",
            b"",
            details.as_bytes(),
            ip.as_bytes(),
        ],
    );
    hex::encode(mac.finalize().into_bytes())
}

pub(crate) fn vault_hash(
    key: &[u8; 32],
    previous: &str,
    actor: Uuid,
    project: Uuid,
    action: &str,
    environment: &str,
    details: &str,
) -> Result<String, &'static str> {
    let details = canonical_details(details)?;
    let mac = entry_mac(
        key,
        [
            previous.as_bytes(),
            actor.to_string().as_bytes(),
            project.to_string().as_bytes(),
            action.as_bytes(),
            environment.as_bytes(),
            &details,
            b"",
        ],
    );
    Ok(hex::encode(mac.finalize().into_bytes()))
}

type Digest = [u8; 32];
type Links = HashMap<Option<Digest>, Digest>;

fn digest(text: &str) -> Result<Digest, &'static str> {
    let mut bytes = [0; 32];
    if text.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(INVALID);
    }
    hex::decode_to_slice(text, &mut bytes).map_err(|_| INVALID)?;
    Ok(bytes)
}

fn check_links(mut remaining: Links, head: Digest) -> Result<(), &'static str> {
    let mut tip = None;
    while let Some(next) = remaining.remove(&tip) {
        tip = Some(next);
    }
    if !remaining.is_empty() || tip != Some(head) {
        return Err(INVALID);
    }
    Ok(())
}

/// Verify every chained row before enabling writes. The same durable head lock
/// as Go fences append and prune. An empty chain cannot authenticate the key.
/// The writer needs SELECT on the eight audit_log columns below and SELECT
/// plus the row-lock privilege on audit_chain_head.
pub(crate) async fn verify(pool: &PgPool, key: &[u8; 32]) -> Result<(), &'static str> {
    let mut tx = pool.begin().await.map_err(|_| UNAVAILABLE)?;
    let head = sqlx::query_scalar::<_, String>(
        "SELECT entry_hash FROM public.audit_chain_head WHERE id=1 FOR UPDATE",
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| UNAVAILABLE)?;
    let head = digest(&head)?;
    let mut links = Links::new();
    // Pre-chain rows have both hashes NULL. A half-populated link fails closed.
    let mut rows = sqlx::query_as::<
        _,
        (
            String,
            String,
            String,
            String,
            String,
            String,
            String,
            String,
        ),
    >(
        "SELECT prev_hash, COALESCE(user_id::text,''), COALESCE(project_id::text,''),
                action, COALESCE(environment,''), COALESCE(details::text,'null'),
                ip_address, entry_hash
         FROM public.audit_log WHERE entry_hash IS NOT NULL OR prev_hash IS NOT NULL",
    )
    .fetch(&mut *tx);
    while let Some((prev, actor, project, action, env, details, ip, entry)) =
        rows.try_next().await.map_err(|_| UNAVAILABLE)?
    {
        let prior = if prev.is_empty() {
            None
        } else {
            Some(digest(&prev)?)
        };
        let hash = digest(&entry)?;
        let canonical = canonical_details(&details)?;
        let mac = entry_mac(
            key,
            [
                prev.as_bytes(),
                actor.as_bytes(),
                project.as_bytes(),
                action.as_bytes(),
                env.as_bytes(),
                &canonical,
                ip.as_bytes(),
            ],
        );
        mac.verify_slice(&hash).map_err(|_| INVALID)?;
        if links.insert(prior, hash).is_some() {
            return Err(INVALID);
        }
    }
    drop(rows);
    check_links(links, head)?;
    tx.commit().await.map_err(|_| UNAVAILABLE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn go_details_sort_nested_objects_and_escape_html_in_names_and_values() {
        let input = r#"{"z":true, "<a>":[{"z":null,"&":"雪\n\u2028\u2029<&>"}]}"#;
        let expected = r#"{"\u003ca\u003e":[{"\u0026":"雪\n\u2028\u2029\u003c\u0026\u003e","z":null}],"z":true}"#;
        assert_eq!(canonical_details(input).unwrap(), expected.as_bytes());
    }

    #[test]
    fn go_details_use_float64_and_go_exponents() {
        let input = "[1.0,-0.0,1e-7,1.23e-6,-1.2345e16,1e20,1e21,9007199254740993]";
        let expected = b"[1,-0,1e-7,0.00000123,-12345000000000000,100000000000000000000,1e+21,9007199254740992]";
        assert_eq!(canonical_details(input).unwrap(), expected);
        assert!(canonical_details("1e9999").is_err());
    }

    #[test]
    fn fixed_revocation_vector_includes_empty_project_and_environment_frames() {
        let key = std::array::from_fn(|index| index as u8);
        let actor = Uuid::parse_str("ffeeddcc-bbaa-4988-8766-554433221100").unwrap();
        let target = Uuid::parse_str("aabbccdd-0011-4233-8455-66778899aabb").unwrap();
        assert_eq!(
            revocation_hash(&key, &"ab".repeat(32), actor, target, "2001:db8::42"),
            "2e8627c4e4fd660707242e3f718c6de4e3be6a750fb299fc8cd59891b45ddd4e",
        );
    }

    #[test]
    fn all_rows_must_be_reachable_from_genesis_with_the_expected_tip() {
        let (a, b, c) = ([1; 32], [2; 32], [3; 32]);
        let links = Links::from([(Some(a), b), (None, a)]);
        assert!(check_links(links.clone(), b).is_ok());
        assert!(check_links(links.clone(), a).is_err());
        let mut disconnected = links;
        disconnected.insert(Some(c), c);
        assert!(check_links(disconnected, b).is_err());
        assert!(check_links(Links::new(), b).is_err());
    }
}
