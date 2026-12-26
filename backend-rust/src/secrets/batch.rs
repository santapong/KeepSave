//! The batch POST is an audited read. Preserve input order for both
//! admitted entries and missing names, and validate before taking locks.
use super::{Individual, Secret, Target, admit, authority::Agents, item};
use crate::{
    AppState,
    project_access::{json_environment, query_value},
    session_auth::ApiError,
};
use axum::{
    Json,
    body::to_bytes,
    extract::{Path, Request, State},
    http::header,
};
use serde::{
    Deserialize, Serialize,
    de::{Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor},
};
use std::{collections::HashSet, fmt, time::Duration};

const MAX_KEYS: usize = 100;
const MAX_BODY: usize = 1 << 20;

struct Batch {
    environment: String,
    keys: Vec<String>,
}

pub(super) fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 255
        && !key.contains('=')
        && !key.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

// Limit the allocation even when a small body contains many empty strings.
// Retain one extra element so the final field can be rejected before dedup.
struct Names(Vec<Option<String>>);
impl<'de> Deserialize<'de> for Names {
    fn deserialize<D: Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        struct Keys;
        impl<'de> Visitor<'de> for Keys {
            type Value = Names;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an array of key names")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Names, A::Error> {
                let mut names = Vec::new();
                while let Some(key) = seq.next_element::<Option<String>>()? {
                    if names.len() <= MAX_KEYS {
                        names.push(key);
                    }
                }
                Ok(Names(names))
            }
        }
        decoder.deserialize_seq(Keys)
    }
}

// Go folds struct field names with unicode.SimpleFold. These are the two
// non-ASCII characters in the fold sets of the letters in "keys".
fn keys_field(field: &str) -> bool {
    field
        .chars()
        .map(|c| match c {
            'K' => 'k',
            'ſ' => 's',
            _ => c.to_ascii_lowercase(),
        })
        .eq("keys".chars())
}

// Gin decodes the first JSON value into a Go struct. Process matching field
// aliases in wire order, including duplicate fields. Ignore unknown fields.
struct RequestFields;
impl<'de> Visitor<'de> for RequestFields {
    type Value = Batch;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a batch object")
    }
    fn visit_map<M: MapAccess<'de>>(self, mut fields: M) -> Result<Batch, M::Error> {
        let mut environment = String::new();
        let mut keys = Vec::new();
        let mut count = 0;
        while let Some(field) = fields.next_key::<String>()? {
            if field.eq_ignore_ascii_case("environment") {
                if let Some(value) = fields.next_value::<Option<String>>()? {
                    environment = value;
                }
            } else if keys_field(&field) {
                // encoding/json reuses the slice when a field repeats.
                // null in a string slot preserves an earlier element.
                // A null or empty array resets the entire slice instead.
                let names = fields
                    .next_value::<Option<Names>>()?
                    .map(|v| v.0)
                    .unwrap_or_default();
                count = names.len();
                if count == 0 {
                    keys.clear();
                } else {
                    if keys.len() < count {
                        keys.resize_with(count, String::new);
                    }
                    for (slot, value) in keys.iter_mut().zip(names) {
                        if let Some(text) = value {
                            *slot = text;
                        }
                    }
                }
            } else {
                fields.next_value::<IgnoredAny>()?;
            }
        }
        keys.truncate(count);
        Ok(Batch { environment, keys })
    }
}

fn parse(body: &[u8]) -> Result<Batch, ApiError> {
    let mut batch = serde_json::Deserializer::from_slice(body)
        .deserialize_map(RequestFields)
        .map_err(|_| ApiError::InvalidInput)?;
    if !matches!(batch.environment.as_str(), "alpha" | "uat" | "prod")
        || !(1..=MAX_KEYS).contains(&batch.keys.len())
        || !batch.keys.iter().all(|key| valid_key(key))
    {
        return Err(ApiError::InvalidInput);
    }
    let mut seen = HashSet::with_capacity(batch.keys.len());
    batch.keys.retain(|key| seen.insert(key.clone()));
    Ok(batch)
}

#[derive(Serialize)]
pub(super) struct Response {
    secrets: Vec<Secret>,
    missing_keys: Vec<String>,
}

pub(super) async fn read(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Response>, ApiError> {
    let vault = state.vault.as_ref().ok_or(ApiError::Storage)?;
    let (caller, project) = admit(&state.pool, &id, req.headers(), Agents::Allowed).await?;
    let hint = query_value(req.uri().query(), "environment").filter(|v| !v.is_empty());
    if let Some(scope) = caller.scope() {
        if !scope.allows_read() {
            return Err(ApiError::Forbidden);
        }
        scope.check_hint(hint.as_deref())?;
    }
    let probe = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.contains("application/json"));
    let bytes = tokio::time::timeout(Duration::from_secs(5), to_bytes(req.into_body(), MAX_BODY))
        .await
        .map_err(|_| ApiError::InvalidInput)?
        .map_err(|_| ApiError::InvalidInput)?;
    if probe
        && hint.is_none()
        && let Some(scope) = caller.scope()
        && scope.environment.is_some()
    {
        scope.check_hint(json_environment(&bytes).as_deref())?;
    }
    let batch = parse(&bytes)?;
    let mut result = vault
        .read(
            &project,
            &caller,
            Target::Batch(batch.environment, batch.keys),
        )
        .await?;
    let missing_keys = std::mem::take(&mut result.missing_keys);
    Ok(Json(Response {
        secrets: result.into_secrets(),
        missing_keys,
    }))
}

pub(super) async fn get_as_id(
    state: State<AppState>,
    Path(project): Path<String>,
    req: Request,
) -> Result<Json<Individual>, ApiError> {
    item(state, Path((project, "batch".to_owned())), req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_count_before_first_occurrence_deduplication() {
        for count in [0, 1, 100, 101] {
            let data = serde_json::json!({"environment":"uat","keys":vec!["REPEATED";count]});
            let batch = parse(&serde_json::to_vec(&data).unwrap());
            if matches!(count, 1 | 100) {
                assert!(batch.is_ok_and(|b| b.keys == ["REPEATED"]));
            } else {
                assert!(matches!(batch, Err(ApiError::InvalidInput)));
            }
        }
    }

    #[test]
    fn go_field_order_and_key_grammar() {
        assert!(keys_field("KEYſ"));
        assert!(!keys_field("keyss"));
        let body =
            br#"{"ENVIRONMENT":"prod","Environment":null,"keys":["X"],"KEYS":["B","A","B"]}"#;
        assert!(parse(body).is_ok_and(|b| b.environment == "prod" && b.keys == ["B", "A"]));
        let repeated =
            br#"{"environment":"alpha","keys":["A","B"],"KEYS":["C"],"keys":[null,null]}"#;
        assert!(parse(repeated).is_ok_and(|b| b.keys == ["C", "B"]));
        let cleared = br#"{"environment":"alpha","keys":["A"],"KEYS":[],"keys":[null]}"#;
        assert!(matches!(parse(cleared), Err(ApiError::InvalidInput)));
        assert!(valid_key(&"ก".repeat(85)));
        assert!(!valid_key(&"ก".repeat(86)));
        for name in ["", "KEY=VALUE", "A B", "A\u{85}B", "\0", "a\u{2003}b"] {
            assert!(!valid_key(name));
        }
    }
}
