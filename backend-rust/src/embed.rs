use axum::{
    Json,
    extract::{ConnectInfo, Path, State, rejection::PathRejection},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

use crate::AppState;

const PEER_IDLE_TTL: Duration = Duration::from_secs(300);

struct Bucket {
    tokens: u32,
    last_fill: Instant,
    last_access: Instant,
}

struct Peers {
    buckets: HashMap<IpAddr, Bucket>,
    last_cleanup: Instant,
}

pub(crate) struct PeerLimiter {
    rate: u32,
    interval: Duration,
    burst: u32,
    peers: Mutex<Peers>,
}

impl Default for PeerLimiter {
    fn default() -> Self {
        Self::new(10, Duration::from_secs(60), 10)
    }
}

impl PeerLimiter {
    pub(crate) fn new(rate: u32, interval: Duration, burst: u32) -> Self {
        assert!(rate > 0 && !interval.is_zero() && burst > 0);
        Self {
            rate,
            interval,
            burst,
            peers: Mutex::new(Peers {
                buckets: HashMap::new(),
                last_cleanup: Instant::now(),
            }),
        }
    }

    pub(crate) fn allows(&self, ip: IpAddr) -> bool {
        self.allows_at(ip, Instant::now())
    }

    fn allows_at(&self, ip: IpAddr, now: Instant) -> bool {
        let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        if now.saturating_duration_since(peers.last_cleanup) >= PEER_IDLE_TTL {
            peers.buckets.retain(|_, bucket| {
                now.saturating_duration_since(bucket.last_access) <= PEER_IDLE_TTL
            });
            peers.last_cleanup = now;
        }
        let bucket = peers.buckets.entry(ip).or_insert(Bucket {
            tokens: self.burst,
            last_fill: now,
            last_access: now,
        });
        bucket.last_access = bucket.last_access.max(now);

        // The Go limiter replenishes in whole intervals and starts the next
        // interval at the request that triggered this refill.
        let elapsed = now.saturating_duration_since(bucket.last_fill);
        let periods = elapsed.as_nanos() / self.interval.as_nanos();
        if periods > 0 {
            let periods = u32::try_from(periods).unwrap_or(u32::MAX);
            let added = periods.saturating_mul(self.rate);
            bucket.tokens = bucket.tokens.saturating_add(added).min(self.burst);
            bucket.last_fill = now;
        }
        if bucket.tokens == 0 {
            return false;
        }
        bucket.tokens -= 1;
        true
    }
}

fn json_response(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

pub(crate) fn rate_limited() -> Response {
    let mut response = json_response(
        StatusCode::TOO_MANY_REQUESTS,
        json!({ "error": "rate limit exceeded, please retry later" }),
    );
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    response
}

fn project_id(raw: &str) -> Option<Uuid> {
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

fn embed_error(status: StatusCode, message: &str) -> Response {
    json_response(
        status,
        json!({ "error": { "code": status.as_u16(), "message": message } }),
    )
}

pub(crate) async fn get(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    path: Result<Path<String>, PathRejection>,
) -> Response {
    if !state.embed_limit.allows(peer.ip()) {
        return rate_limited();
    }
    let Some(id) = path.ok().and_then(|Path(id)| project_id(&id)) else {
        return embed_error(StatusCode::BAD_REQUEST, "invalid project id");
    };

    let origins = sqlx::query_scalar::<_, Vec<String>>(
        "SELECT allowed_origins FROM public.projects
         WHERE id = $1 AND deleted_at IS NULL AND embed_policy_enabled",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await;

    // Go's ProjectService.GetEmbedConfig maps every repository error to the
    // same public response as a missing or disabled project.
    let Ok(Some(mut origins)) = origins else {
        return embed_error(StatusCode::NOT_FOUND, "embed config not found");
    };
    origins.retain(|origin| origin != "*");
    json_response(
        StatusCode::OK,
        json!({
            "project_id": id.to_string(),
            "allowed_origins": origins,
            "embed_policy_enabled": true,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_ids_follow_the_existing_public_route() {
        let canonical = "2d8cbc54-75f4-4f1c-91d6-fb4c041bb720";
        let expected = Uuid::parse_str(canonical).unwrap();
        for value in [
            canonical.to_owned(),
            canonical.replace('-', ""),
            canonical.to_ascii_uppercase(),
            format!("URN:Uuid:{canonical}"),
            format!("{{{canonical}}}"),
            format!("[{canonical}]"),
        ] {
            assert_eq!(project_id(&value), Some(expected));
        }
        for value in [
            "".to_owned(),
            format!("/{canonical}"),
            format!("urn:guid:{canonical}"),
            "not-a-uuid".to_owned(),
            format!("ü{canonical}"),
        ] {
            assert_eq!(project_id(&value), None);
        }
    }

    #[test]
    fn bursts_are_per_ip_and_refill_only_after_whole_intervals() {
        let limiter = PeerLimiter::new(1, Duration::from_secs(60), 2);
        let now = Instant::now();
        let first = IpAddr::from([127, 0, 0, 1]);
        let second = IpAddr::from([127, 0, 0, 2]);
        assert!(limiter.allows_at(first, now));
        assert!(limiter.allows_at(first, now));
        assert!(!limiter.allows_at(first, now + Duration::from_secs(59)));
        assert!(limiter.allows_at(second, now + Duration::from_secs(59)));
        let refill = now + Duration::from_secs(65);
        assert!(limiter.allows_at(first, refill));
        assert!(!limiter.allows_at(first, refill));
        assert!(!limiter.allows_at(first, now + Duration::from_secs(120)));
        assert!(limiter.allows_at(first, now + Duration::from_secs(125)));
        assert!(limiter.allows_at(second, now + Duration::from_secs(500)));
        assert_eq!(limiter.peers.lock().unwrap().buckets.len(), 1);
    }
}
