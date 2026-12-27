//! Distinguishes a revoked agent credential (401) from a valid agent calling
//! a human-only route (403). Neither result grants access to account data.

use sqlx::{Postgres, Transaction};
use uuid::Uuid;

pub(crate) async fn active(
    tx: &mut Transaction<'_, Postgres>,
    jti: &str,
    lease_id: Option<Uuid>,
) -> Result<bool, sqlx::Error> {
    let denied = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM public.token_denylist
         WHERE jti = $1 AND expires_at > CURRENT_TIMESTAMP)",
    )
    .bind(jti)
    .fetch_one(&mut **tx)
    .await?;
    if denied {
        return Ok(false);
    }
    let Some(lease_id) = lease_id else {
        return Ok(true);
    };

    // Check the current parent, including narrowing of its scope or expiry
    // since minting. Only fetch the names needed for Go's lease scope grammar.
    let grants = sqlx::query_as::<_, (Vec<String>, Vec<String>)>(
        "SELECT p.scopes, COALESCE(l.secret_keys, '{}'::text[])
         FROM public.secret_leases l JOIN public.api_keys p ON p.id = l.api_key_id
         WHERE l.id = $1 AND NOT l.revoked AND l.expires_at > clock_timestamp()
           AND p.project_id = l.project_id
           AND (p.environment IS NULL OR p.environment = l.environment)
           AND (p.expires_at IS NULL OR l.expires_at <= p.expires_at)",
    )
    .bind(lease_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(grants.is_some_and(|(scopes, keys)| lease_keys_allowed(&scopes, &keys)))
}

pub(crate) fn lease_keys_allowed(scopes: &[String], keys: &[String]) -> bool {
    let unrestricted = scopes
        .iter()
        .any(|scope| scope == "read" || scope == "read:*");
    if keys.is_empty() {
        return unrestricted;
    }
    keys.iter().all(|key| {
        if key.is_empty() || key.len() > 255 {
            return false;
        }
        if key.contains('*') {
            return key == "*" && unrestricted;
        }
        read_allowed(scopes, key)
    })
}

pub(crate) fn read_allowed(scopes: &[String], key: &str) -> bool {
    allows(scopes, "read", key)
}

pub(crate) fn write_allowed(scopes: &[String], key: &str) -> bool {
    allows(scopes, "write", key)
}

fn allows(scopes: &[String], required: &str, key: &str) -> bool {
    scopes.iter().any(|scope| {
        let (action, pattern) = scope.split_once(':').unwrap_or((scope, ""));
        action == required && matches_key(pattern, key)
    })
}

// MatchKey in the Go policy treats only '*' as special. Prefix and suffix
// consume disjoint portions of the key, with any middle segments in order.
fn matches_key(pattern: &str, key: &str) -> bool {
    if pattern.is_empty() {
        return true;
    }
    let mut parts = pattern.split('*');
    let prefix = parts.next().unwrap_or_default();
    let Some(suffix) = parts.next_back() else {
        return pattern == key;
    };
    let Some(mut middle) = key
        .strip_prefix(prefix)
        .and_then(|s| s.strip_suffix(suffix))
    else {
        return false;
    };
    for segment in parts {
        let Some((_, remaining)) = middle.split_once(segment) else {
            return false;
        };
        middle = remaining;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leases_fit_only_current_read_authority() {
        let cases: &[(&[&str], &[&str], bool)] = &[
            (&["read:DB_*"], &["DB_URL", "DB_USER"], true),
            (&["read:DB_*"], &["DB_URL", "AWS_KEY"], false),
            (&["read:DB_*"], &["DB_*"], false),
            (&["read:*"], &["*"], true),
            (&["read"], &["DB_*"], false),
            (&["read"], &[], true),
            (&["read:"], &[], false),
            (&["read:"], &["LITERAL"], true),
            (&["write:*"], &["X"], false),
            (&["read:abc*abc"], &["abc"], false),
            (&["read:A*B*C*D"], &["ACBD"], false),
            (&["read:A*B*C*D"], &["AxxBCxxD"], true),
            (&["read:A**D"], &["AD"], true),
            (&["read:DB_?"], &["DB_X"], false),
        ];
        for &(scopes, keys, expected) in cases {
            let scopes = scopes.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            let keys = keys.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            assert_eq!(lease_keys_allowed(&scopes, &keys), expected);
        }
        assert!(!lease_keys_allowed(
            &["read".to_owned()],
            &["é".repeat(128)]
        ));
    }
}
