use crate::embed::{PeerLimiter, rate_limited};
use axum::{
    extract::{ConnectInfo, Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{net::SocketAddr, sync::Arc};

#[derive(Clone)]
pub(crate) struct Policy {
    origins: Vec<HeaderValue>,
    limits: Arc<PeerLimiter>,
}

impl Policy {
    pub(crate) fn new(origins: String, limits: Arc<PeerLimiter>) -> Result<Self, &'static str> {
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
        Ok(Self { origins, limits })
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
    } else if request.method() != Method::GET {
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
        ("access-control-allow-methods", "GET, OPTIONS"),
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
