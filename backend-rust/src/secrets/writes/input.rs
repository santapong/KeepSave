//! Decode the two Go request structs without reflecting user material in errors.
use crate::{
    project_access::{ReadScope, json_environment, query_value},
    session_auth::ApiError,
};
use axum::{body::to_bytes, extract::Request, http::header};
use serde::de::{Deserializer, IgnoredAny, MapAccess, Visitor};
use std::{fmt, time::Duration};
use zeroize::Zeroizing;

const MAX_BODY: usize = 1 << 20;

pub(super) async fn body(
    request: Request,
    scope: Option<&ReadScope>,
) -> Result<Zeroizing<Vec<u8>>, ApiError> {
    let hint = query_value(request.uri().query(), "environment").filter(|v| !v.is_empty());
    if let Some(scope) = scope {
        scope.check_hint(hint.as_deref())?;
    }
    let probe = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.contains("application/json"));
    let bytes = tokio::time::timeout(
        Duration::from_secs(5),
        to_bytes(request.into_body(), MAX_BODY),
    )
    .await
    .map_err(|_| ApiError::InvalidInput)?
    .map_err(|_| ApiError::InvalidInput)?;
    let body = Zeroizing::new(Vec::from(bytes));
    if probe
        && hint.is_none()
        && let Some(scope) = scope
        && scope.environment.is_some()
    {
        scope.check_hint(json_environment(&body).as_deref())?;
    }
    Ok(body)
}

#[derive(Default)]
pub(super) struct Input {
    pub name: String,
    pub environment: String,
    pub value: Zeroizing<String>,
    pub expected: Option<i64>,
}

struct Fields {
    create: bool,
}
impl<'de> Visitor<'de> for Fields {
    type Value = Input;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("secret request object")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut fields: M) -> Result<Input, M::Error> {
        let mut input = Input::default();
        while let Some(field) = fields.next_key::<String>()? {
            // encoding/json applies matching aliases in wire order. A null
            // string leaves its previous value intact; a null pointer clears it.
            if field.eq_ignore_ascii_case("value") {
                if let Some(value) = fields.next_value::<Option<String>>()? {
                    input.value = Zeroizing::new(value);
                }
            } else if self.create && folded(&field, "key") {
                if let Some(name) = fields.next_value::<Option<String>>()? {
                    input.name = name;
                }
            } else if self.create && field.eq_ignore_ascii_case("environment") {
                if let Some(env) = fields.next_value::<Option<String>>()? {
                    input.environment = env;
                }
            } else if !self.create && folded(&field, "expected_revision") {
                input.expected = fields.next_value::<Option<i64>>()?;
            } else {
                fields.next_value::<IgnoredAny>()?;
            }
        }
        Ok(input)
    }
}

fn folded(field: &str, expected: &str) -> bool {
    field
        .chars()
        .map(|ch| match ch {
            'K' => 'k',
            'ſ' => 's',
            _ => ch.to_ascii_lowercase(),
        })
        .eq(expected.chars())
}

pub(super) fn parse(bytes: &[u8], create: bool) -> Result<Input, ApiError> {
    let value = serde_json::Deserializer::from_slice(bytes)
        .deserialize_map(Fields { create })
        .map_err(|_| ApiError::InvalidInput)?;
    if value.value.is_empty()
        || value.expected.is_some_and(|n| n <= 0)
        || (create
            && (value.name.is_empty()
                || value.name.chars().count() > 255
                || !matches!(value.environment.as_str(), "alpha" | "uat" | "prod")))
    {
        return Err(ApiError::InvalidInput);
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_revisions_are_positive_integers_only() {
        for bad in ["0", "-1", "1.5", "true", "\"1\"", "9223372036854775808"] {
            let body = format!(r#"{{"value":"x","expected_revision":{bad}}}"#);
            assert!(matches!(
                parse(body.as_bytes(), false),
                Err(ApiError::InvalidInput)
            ));
        }
        let body = br#"{"value":"x","expected_revision":3,"EXPECTED_REVISION":null}"#;
        assert!(parse(body, false).is_ok_and(|v| v.expected.is_none()));
    }

    #[test]
    fn create_and_update_bind_only_their_own_fields() {
        let body=br#"{"KEY":"K","environment":"uat","value":"first","Value":"second","expected_revision":-1}"#;
        assert!(
            parse(body, true).is_ok_and(|v| v.value.as_str() == "second" && v.expected.is_none())
        );
        assert!(parse(body, false).is_err());
        assert!(parse(br#"{"value":"x","environment":false,"key":12}"#, false).is_ok());
        assert!(parse(br#"{"value":""}"#, false).is_err());
    }
}
