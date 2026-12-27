use crate::embed::{PeerLimiter, rate_limited};
use axum::{
    extract::{ConnectInfo, Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{net::SocketAddr, sync::Arc};
use uuid::Uuid;

pub(crate) fn parse_uuid(raw: &str) -> Option<Uuid> {
    // google/uuid v1.6.0 Parse accepts a case-insensitive URN prefix and
    // examines only the interior UUID for 38-byte legacy wrappers.
    let inner = match raw.len() {
        32 | 36 => raw,
        38 => raw.get(1..37)?,
        45 if raw.get(..9)?.eq_ignore_ascii_case("urn:uuid:") => raw.get(9..)?,
        _ => return None,
    };
    Uuid::parse_str(inner).ok()
}

#[derive(Clone)]
pub(crate) struct Policy {
    origins: Vec<HeaderValue>,
    limits: Arc<PeerLimiter>,
    session_writes: bool,
    batch_reads: bool,
    secret_writes: bool,
}

impl Policy {
    pub(crate) fn new(
        origins: String,
        limits: Arc<PeerLimiter>,
        session_writes: bool,
        batch_reads: bool,
        secret_writes: bool,
    ) -> Result<Self, &'static str> {
        let origins = origins
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|origin| {
                if origin.contains('*') {
                    return Err("use exact CORS origins for the Rust listener");
                }
                HeaderValue::from_str(origin).map_err(|_| "invalid CORS origin")
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            origins,
            limits,
            session_writes,
            batch_reads,
            secret_writes,
        })
    }
}

pub(crate) async fn apply(
    State(policy): State<Policy>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .filter(|value| policy.origins.contains(value))
        .cloned();
    let mut response = if request.method() == Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else if !policy.limits.allows(peer.ip()) {
        rate_limited()
    } else if !(request.method() == Method::GET
        || (policy.batch_reads && request.method() == Method::POST)
        || (policy.secret_writes && matches!(*request.method(), Method::POST | Method::PUT))
        || (policy.session_writes && matches!(*request.method(), Method::POST | Method::DELETE)))
    {
        (StatusCode::NOT_FOUND, "404 page not found").into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    // A shared cache can see different headers for the same resource on each origin.
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    for (name, value) in [
        (
            "access-control-allow-methods",
            if policy.secret_writes && policy.session_writes {
                "GET, POST, PUT, DELETE, OPTIONS"
            } else if policy.secret_writes {
                "GET, POST, PUT, OPTIONS"
            } else if policy.session_writes {
                "GET, POST, DELETE, OPTIONS"
            } else if policy.batch_reads {
                "GET, POST, OPTIONS"
            } else {
                "GET, OPTIONS"
            },
        ),
        (
            "access-control-allow-headers",
            "Content-Type, Authorization, X-API-Key, Idempotency-Key",
        ),
        ("access-control-max-age", "86400"),
        (
            "content-security-policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
        ),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("x-xss-protection", "1; mode=block"),
        ("referrer-policy", "strict-origin-when-cross-origin"),
        (
            "permissions-policy",
            "camera=(), microphone=(), geolocation=()",
        ),
        (
            "strict-transport-security",
            "max-age=31536000; includeSubDomains; preload",
        ),
        ("cache-control", "no-store"),
    ] {
        headers.insert(name, HeaderValue::from_static(value));
    }
    response
}
