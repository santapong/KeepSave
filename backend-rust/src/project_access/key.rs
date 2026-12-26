//! Scope checks shared by metadata reads and secret operations.
use axum::{
    body::to_bytes,
    extract::Request,
    http::{StatusCode, header},
};
use serde::de::{Deserializer, IgnoredAny, MapAccess, Visitor};
use sha2::{Digest, Sha256};
use sqlx::{PgExecutor, PgPool};
use uuid::Uuid;

use super::Tx;
use crate::{
    agent_status::{read_allowed, write_allowed},
    http::parse_uuid,
    session_auth::ApiError,
};

const INVALID: ApiError = ApiError::Legacy(StatusCode::UNAUTHORIZED, "invalid api key");
const HIDDEN: ApiError = ApiError::Legacy(StatusCode::NOT_FOUND, "secret not found");

pub(crate) struct ApiKey {
    pub id: Uuid,
    pub user_id: Uuid,
    digest: String,
    pub scope: ReadScope,
}

pub(crate) struct ReadScope {
    pub project_id: Uuid,
    pub environment: Option<String>,
    pub scopes: Vec<String>,
}

impl ApiKey {
    pub async fn authenticate(pool: &PgPool, raw: &[u8]) -> Result<Self, ApiError> {
        Self::lookup(pool, hex::encode(Sha256::digest(raw))).await
    }

    async fn lookup(db: impl PgExecutor<'_>, digest: String) -> Result<Self, ApiError> {
        let (id, user_id, project_id, environment, scopes, expired) =
            sqlx::query_as::<_, (Uuid, Uuid, Uuid, Option<String>, Vec<String>, bool)>(
                "SELECT id, user_id, project_id, environment, scopes, expired
                 FROM keepsave_metadata.presented_key($1)",
            )
            .bind(&digest)
            .fetch_optional(db)
            .await
            .map_err(|_| INVALID)?
            .ok_or(INVALID)?;
        if expired {
            return Err(ApiError::Legacy(
                StatusCode::UNAUTHORIZED,
                "api key expired",
            ));
        }
        Ok(Self {
            id,
            user_id,
            digest,
            scope: ReadScope {
                project_id,
                environment,
                scopes,
            },
        })
    }

    pub async fn current(&self, tx: &mut Tx) -> Result<ReadScope, ApiError> {
        let current = Self::lookup(&mut **tx, self.digest.clone())
            .await
            .map_err(|_| ApiError::Forbidden)?;
        if current.id != self.id
            || current.user_id != self.user_id
            || current.scope.project_id != self.scope.project_id
        {
            return Err(ApiError::Forbidden);
        }
        Ok(current.scope)
    }

    pub async fn recheck(
        &self,
        tx: &mut Tx,
        environment: &str,
        name: &str,
    ) -> Result<(), ApiError> {
        let scope = self.current(tx).await?;
        if !scope.permits_environment(environment) || !read_allowed(&scope.scopes, name) {
            return Err(ApiError::Forbidden);
        }
        Ok(())
    }
}

impl ReadScope {
    pub fn permits_environment(&self, environment: &str) -> bool {
        self.environment
            .as_ref()
            .is_none_or(|bound| bound == environment)
    }

    pub fn allows_read(&self) -> bool {
        self.scopes
            .iter()
            .any(|s| s.split(':').next() == Some("read"))
    }

    pub fn allows_write(&self) -> bool {
        self.scopes
            .iter()
            .any(|s| s.split(':').next() == Some("write"))
    }

    pub fn check_hint(&self, target: Option<&str>) -> Result<(), ApiError> {
        if let Some(env) = &self.environment
            && let Some(target) = target.filter(|s| !s.is_empty())
            && !env.eq_ignore_ascii_case(target)
        {
            return Err(ApiError::Forbidden);
        }
        Ok(())
    }

    pub async fn check_request(&self, request: Request) -> Result<(), ApiError> {
        if !self.allows_read() {
            return Err(ApiError::Forbidden);
        }
        if self.environment.is_some() {
            self.check_hint(target_environment(request).await?.as_deref())?;
        }
        Ok(())
    }

    pub async fn admit_secret(
        &self,
        pool: &PgPool,
        raw: &str,
        request: Request,
    ) -> Result<Uuid, ApiError> {
        self.check_request(request).await?;
        self.check_resource(pool, raw, read_allowed).await
    }

    pub async fn admit_update(&self, pool: &PgPool, raw: &str) -> Result<Uuid, ApiError> {
        self.check_resource(pool, raw, write_allowed).await
    }

    async fn check_resource(
        &self,
        pool: &PgPool,
        raw: &str,
        allows: fn(&[String], &str) -> bool,
    ) -> Result<Uuid, ApiError> {
        let secret = parse_uuid(raw).ok_or(ApiError::Legacy(
            StatusCode::BAD_REQUEST,
            "invalid resource id",
        ))?;
        let (name, environment) = sqlx::query_as::<_, (String, String)>(
            "SELECT s.key, e.name FROM public.secrets s
             JOIN public.environments e ON e.id=s.environment_id AND e.project_id=s.project_id
             WHERE s.project_id=$1 AND s.id=$2",
        )
        .bind(self.project_id)
        .bind(secret)
        .fetch_optional(pool)
        .await
        .map_err(|_| ApiError::Internal)?
        .ok_or(HIDDEN)?;
        if !allows(&self.scopes, &name)
            || self
                .environment
                .as_ref()
                .is_some_and(|env| env.is_empty() || !env.eq_ignore_ascii_case(&environment))
        {
            return Err(HIDDEN);
        }
        Ok(secret)
    }
}
// net/url drops the individual malformed query pair. The form decoder
// alone would keep raw semicolons and broken percent escapes.
fn valid_query_pair(pair: &str) -> bool {
    let mut bytes = pair.bytes();
    while let Some(byte) = bytes.next() {
        match byte {
            b';' => return false,
            b'%' => {
                for _ in 0..2 {
                    if !bytes.next().is_some_and(|b| b.is_ascii_hexdigit()) {
                        return false;
                    }
                }
            }
            _ => {}
        }
    }
    true
}

pub(crate) fn query_value(query: Option<&str>, field: &str) -> Option<String> {
    query?
        .split('&')
        .filter(|pair| valid_query_pair(pair))
        .flat_map(|pair| form_urlencoded::parse(pair.as_bytes()))
        .find(|(name, _)| name == field)
        .map(|(_, value)| value.into_owned())
}

// Go considers the first query value before probing a JSON GET body. Do
// this before taking locks and never let an absent hint replace checking
// the actual environment from the database.
async fn target_environment(request: Request) -> Result<Option<String>, ApiError> {
    if let Some(target) =
        query_value(request.uri().query(), "environment").filter(|s| !s.is_empty())
    {
        return Ok(Some(target));
    }
    let json = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("application/json"));
    if !json {
        return Ok(None);
    }
    let probe = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        to_bytes(request.into_body(), 1024 * 1024),
    )
    .await
    .map_err(|_| ApiError::Forbidden)?;
    // Go ignores a failed/oversize probe. A caller still has to match the
    // live secret and the locked journal entry's environment and name.
    Ok(probe.ok().and_then(|bytes| json_environment(&bytes)))
}

// Go unmarshals into a struct. Matching names are case-insensitive, the
// last string wins, null leaves it alone, and type errors discard the probe.
// Reading a JSON object into a map would lose ordering and repeated fields.
struct EnvironmentProbe;

impl<'de> Visitor<'de> for EnvironmentProbe {
    type Value = Option<String>;

    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut fields: M) -> Result<Self::Value, M::Error> {
        let mut target = None;
        while let Some(key) = fields.next_key::<String>()? {
            if key.eq_ignore_ascii_case("environment") {
                if let Some(value) = fields.next_value::<Option<String>>()? {
                    target = Some(value);
                }
            } else {
                fields.next_value::<IgnoredAny>()?;
            }
        }
        Ok(target)
    }
}

pub(crate) fn json_environment(body: &[u8]) -> Option<String> {
    let mut decoder = serde_json::Deserializer::from_slice(body);
    let target = decoder.deserialize_map(EnvironmentProbe).ok()?;
    decoder.end().ok()?;
    target.filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;

    #[test]
    fn json_probe_applies_duplicate_fields_in_wire_order() {
        for (body, expected) in [
            (
                r#"{"environment":"alpha","environment":"uat"}"#,
                Some("uat"),
            ),
            (r#"{"Environment":"uat","environment":null}"#, Some("uat")),
            (r#"{"environment":"uat","ENVIRONMENT":""}"#, None),
            (r#"{"environment":"uat","environment":false}"#, None),
            (r#"{"ignore":{"environment":"prod"}}"#, None),
            (r#"{"environment":"uat"} junk"#, None),
        ] {
            assert_eq!(json_environment(body.as_bytes()).as_deref(), expected);
        }
    }

    #[tokio::test]
    async fn environment_uses_first_query_value_then_json() {
        let cases = [
            (
                "/?environment=u%61t&environment=prod",
                "application/json",
                Some("uat"),
            ),
            (
                "/?environment=&environment=prod",
                "application/json; charset=utf-8",
                Some("alpha"),
            ),
            ("/", "text/plain", None),
            ("/?env=prod", "application/json", Some("alpha")),
            (
                "/?environment=uat;ignored&environment=prod",
                "text/plain",
                Some("prod"),
            ),
            (
                "/?environment=uat%&environment=prod",
                "text/plain",
                Some("prod"),
            ),
            ("/?environment=uat%3Bother", "text/plain", Some("uat;other")),
        ];
        for (uri, content, expected) in cases {
            let req = Request::builder()
                .uri(uri)
                .header(header::CONTENT_TYPE, content)
                .body(Body::from(r#"{"Environment":"alpha"}"#))
                .unwrap();
            let actual = target_environment(req).await.ok();
            assert_eq!(actual.as_ref().map(|v| v.as_deref()), Some(expected));
        }
    }
}
