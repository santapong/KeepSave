//! RS256 admission. Only the current-value routes can consume leased agents.
use axum::{
    Json,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use time::OffsetDateTime;
use uuid::Uuid;

pub(crate) struct Human {
    pub(crate) user_id: Uuid,
    pub(crate) session_id: Uuid,
    pub(crate) expiry: OffsetDateTime,
    pub(crate) token_hash: String,
    pub(crate) kid: String,
    pub(crate) public_key: Vec<u8>,
}

pub(crate) enum Identity {
    Human(Human),
    Agent(Agent),
}

pub(crate) struct Agent {
    pub user_id: Uuid,
    pub jti: String,
    pub lease_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub environment: Option<String>,
    pub keys: Vec<String>,
    pub expires: i64,
    pub kid: String,
    pub public_key: Vec<u8>,
}

#[derive(Deserialize)]
struct Claims {
    user_id: Uuid,
    token_type: String,
    exp: i64,
    nbf: Option<i64>,
    sid: Option<String>,
    jti: Option<String>,
    lease_id: Option<Uuid>,
    project_id: Option<Uuid>,
    env: Option<String>,
    secret_keys: Option<Vec<String>>,
}

#[derive(Clone, Copy)]
pub(crate) enum ApiError {
    Legacy(StatusCode, &'static str),
    NoBearer,
    BadFormat,
    Invalid,
    AgentForbidden,
    Forbidden,
    NotFound,
    Reauthentication,
    Storage,
    NotEnrolled,
    InvalidInput,
    Conflict,
    Internal,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::Legacy(status, message) => (status, message),
            Self::Forbidden => (StatusCode::FORBIDDEN, "forbidden"),
            Self::NoBearer => (StatusCode::UNAUTHORIZED, "authorization header required"),
            Self::BadFormat => (StatusCode::UNAUTHORIZED, "invalid authorization format"),
            Self::Invalid => (StatusCode::UNAUTHORIZED, "invalid or expired token"),
            Self::NotFound => (StatusCode::NOT_FOUND, "not found"),
            Self::Reauthentication => (StatusCode::UNAUTHORIZED, "authentication required"),
            Self::AgentForbidden => (
                StatusCode::FORBIDDEN,
                "agent token not permitted for this operation",
            ),
            Self::Internal => (StatusCode::INTERNAL_SERVER_ERROR, "internal error"),
            Self::InvalidInput => (StatusCode::BAD_REQUEST, "request was invalid"),
            Self::Conflict => (StatusCode::CONFLICT, "conflict with current state"),
            Self::NotEnrolled => (
                StatusCode::SERVICE_UNAVAILABLE,
                "project requires vault enrollment",
            ),
            Self::Storage => (
                StatusCode::SERVICE_UNAVAILABLE,
                "service temporarily unavailable",
            ),
        };
        let mut detail = json!({ "code": status.as_u16(), "message": message });
        let code = match self {
            Self::Internal => Some("INTERNAL"),
            Self::Forbidden => Some("FORBIDDEN"),
            Self::Storage | Self::NotEnrolled => Some("SERVICE_UNAVAILABLE"),
            Self::InvalidInput => Some("INVALID_INPUT"),
            Self::Conflict => Some("CONFLICT"),
            Self::NotFound => Some("NOT_FOUND"),
            Self::Reauthentication => Some("UNAUTHORIZED"),
            _ => None,
        };
        if let Some(code) = code {
            detail["error_code"] = code.into();
        }
        let mut response = (status, Json(json!({ "error": detail }))).into_response();
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        response
    }
}

pub(crate) async fn authenticate(
    pool: &PgPool,
    headers: &HeaderMap,
) -> Result<(Human, Transaction<'static, Postgres>), ApiError> {
    let (caller, tx) = identity(pool, headers).await?;
    match caller {
        Identity::Human(human) => Ok((human, tx)),
        Identity::Agent(_) => Err(ApiError::AgentForbidden),
    }
}

pub(crate) async fn identity(
    pool: &PgPool,
    headers: &HeaderMap,
) -> Result<(Identity, Transaction<'static, Postgres>), ApiError> {
    let header = headers
        .get(header::AUTHORIZATION)
        .filter(|value| !value.as_bytes().is_empty())
        .ok_or(ApiError::NoBearer)?;
    let bytes = header
        .as_bytes()
        .strip_prefix(b"Bearer ")
        .ok_or(ApiError::BadFormat)?;
    let raw_token = std::str::from_utf8(bytes).map_err(|_| ApiError::Invalid)?;
    let header = decode_header(raw_token).map_err(|_| ApiError::Invalid)?;
    if header.alg != Algorithm::RS256 {
        return Err(ApiError::Invalid);
    }
    let kid = header
        .kid
        .filter(|kid| !kid.is_empty())
        .ok_or(ApiError::Invalid)?;

    // List reads select from this snapshot. Operations that must wait for
    // authority locks recheck the session in a fresh transaction afterwards.
    let mut tx = pool
        .begin_with("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await
        .map_err(|_| ApiError::Storage)?;
    let public_key = sqlx::query_scalar::<_, Vec<u8>>(
        "SELECT public_key FROM public.jwt_keys WHERE kid = $1 AND alg = 'RS256'
         AND status IN ('signing', 'verifying') AND public_key IS NOT NULL",
    )
    .bind(&kid)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::Storage)?
    .ok_or(ApiError::Invalid)?;
    let mut policy = Validation::new(Algorithm::RS256);
    policy.leeway = 0;
    policy.validate_nbf = true;
    // KeepSave's human/agent JWT profile does not bind a transport audience.
    policy.validate_aud = false;
    let claims = decode::<Claims>(raw_token, &DecodingKey::from_rsa_der(&public_key), &policy)
        .map_err(|_| ApiError::Invalid)?
        .claims;
    let now = OffsetDateTime::now_utc().unix_timestamp();
    // Go rejects expiration at the current second, including for agent credentials.
    if claims.exp <= now || claims.nbf.is_some_and(|nbf| nbf > now) {
        return Err(ApiError::Invalid);
    }
    if claims.token_type == "agent" {
        if let Some(jti) = claims.jti.as_deref().filter(|jti| !jti.is_empty()) {
            let active = crate::agent_status::active(&mut tx, jti, claims.lease_id)
                .await
                .map_err(|_| ApiError::Invalid)?;
            if !active {
                return Err(ApiError::Invalid);
            }
        }
        return Ok((
            Identity::Agent(Agent {
                user_id: claims.user_id,
                jti: claims.jti.unwrap_or_default(),
                project_id: claims.project_id,
                lease_id: claims.lease_id,
                environment: claims.env.filter(|s| !s.is_empty()),
                keys: claims.secret_keys.unwrap_or_default(),
                expires: claims.exp,
                kid,
                public_key,
            }),
            tx,
        ));
    }
    let sid = claims.sid.as_deref().ok_or(ApiError::Invalid)?;
    if claims.token_type != "human" || claims.user_id.is_nil() || claims.jti.as_deref() != Some(sid)
    {
        return Err(ApiError::Invalid);
    }
    let session_id = Uuid::parse_str(sid).map_err(|_| ApiError::Invalid)?;
    if session_id.is_nil() {
        return Err(ApiError::Invalid);
    }
    let expiry = OffsetDateTime::from_unix_timestamp(claims.exp).map_err(|_| ApiError::Invalid)?;
    let token_hash = format!("{:x}", Sha256::digest(raw_token.as_bytes()));
    let active = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (
            SELECT 1 FROM public.session_tokens s JOIN public.users u ON u.id = s.user_id
            WHERE s.id = $1 AND s.user_id = $2 AND s.token_hash = $3
              AND NOT s.revoked AND s.expires_at = $4 AND s.expires_at > clock_timestamp()
        )",
    )
    .bind(session_id)
    .bind(claims.user_id)
    .bind(&token_hash)
    .bind(expiry)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::Storage)?;
    if !active {
        return Err(ApiError::Invalid);
    }

    Ok((
        Identity::Human(Human {
            user_id: claims.user_id,
            session_id,
            token_hash,
            expiry,
            kid,
            public_key,
        }),
        tx,
    ))
}

#[cfg(test)]
mod tests {
    use super::Claims;
    use serde_json::json;

    #[test]
    fn session_timestamps_require_integer_seconds() {
        let input = json!({
            "user_id": "00000000-0000-4000-8000-000000000001",
            "token_type": "human",
            "exp": 1_800_000_000,
            "nbf": 1_700_000_000
        });
        let claims = serde_json::from_value::<Claims>(input.clone()).unwrap();
        assert_eq!(claims.exp, 1_800_000_000);
        assert_eq!(claims.nbf, Some(1_700_000_000));
        for field in ["exp", "nbf"] {
            for value in [json!("1800000000"), json!(true), json!(1.5), json!([])] {
                let mut invalid = input.clone();
                invalid[field] = value;
                assert!(serde_json::from_value::<Claims>(invalid).is_err());
            }
        }
        let mut missing = input;
        missing.as_object_mut().unwrap().remove("exp");
        assert!(serde_json::from_value::<Claims>(missing).is_err());
    }
}
