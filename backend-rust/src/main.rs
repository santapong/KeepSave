mod agent_status;
mod embed;
mod http;
mod metadata;
mod session_auth;

use axum::{Json, Router, http::StatusCode, middleware, response::IntoResponse, routing::get};
use serde_json::json;
use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use std::{
    env,
    io::{self, Write},
    net::{IpAddr, SocketAddr},
    process::ExitCode,
    sync::Arc,
    time::{Duration, Instant},
};

#[derive(Clone)]
struct AppState {
    pool: PgPool,
    started: Instant,
    embed_limit: Arc<embed::PeerLimiter>,
}

fn health(state: &AppState, ready: bool) -> serde_json::Value {
    let mut result = json!({
        "status": if ready { "ready" } else { "ok" },
        "version": env!("CARGO_PKG_VERSION"),
        "uptime": format!("{}ns", state.started.elapsed().as_nanos()),
    });
    if ready {
        result["database"] = "connected".into();
    }
    result
}

async fn liveness(
    axum::extract::State(state): axum::extract::State<AppState>,
) -> Json<serde_json::Value> {
    Json(health(&state, false))
}

async fn readiness(
    axum::extract::State(state): axum::extract::State<AppState>,
) -> impl IntoResponse {
    let ping = tokio::time::timeout(
        Duration::from_secs(2),
        sqlx::query("SELECT 1").execute(&state.pool),
    )
    .await;
    if matches!(ping, Ok(Ok(_))) {
        (StatusCode::OK, Json(health(&state, true)))
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"status":"unavailable","database":"disconnected"})),
        )
    }
}

async fn docs() -> impl IntoResponse {
    (
        [("content-type", "application/json; charset=utf-8")],
        include_bytes!("../../backend/internal/api/openapi/core.json").as_slice(),
    )
}

// Gin redirects the trailing slash on registered GET routes, preserving the query.
async fn canonical_get(uri: axum::http::Uri) -> impl IntoResponse {
    let path = uri.path().trim_end_matches('/');
    let location = match uri.query() {
        Some(query) => format!("{path}?{query}"),
        None => path.to_owned(),
    };
    (
        StatusCode::MOVED_PERMANENTLY,
        [(axum::http::header::LOCATION, location)],
    )
}

async fn run() -> Result<(), &'static str> {
    let addr: SocketAddr = env::var("KEEPSAVE_RUST_LISTEN")
        .unwrap_or_else(|_| "127.0.0.1:18080".to_owned())
        .parse()
        .map_err(|_| "invalid Rust listener address")?;
    if !addr.ip().is_loopback() {
        return Err("Rust listener requires a loopback address");
    }
    let dsn = env::var("KEEPSAVE_RUST_DATABASE_URL")
        .map_err(|_| "set KEEPSAVE_RUST_DATABASE_URL for the public read role")?;
    let options: PgConnectOptions = dsn.parse().map_err(|_| "invalid database configuration")?;
    if options.get_socket().is_none()
        && !options
            .get_host()
            .parse::<IpAddr>()
            .is_ok_and(|host| host.is_loopback())
    {
        return Err("use a local Unix socket or numeric loopback database address");
    }
    let options = options.options([
        ("statement_timeout", "2000"),
        ("lock_timeout", "1000"),
        ("default_transaction_read_only", "on"),
    ]);
    let zone = env::var("KEEPSAVE_RUST_RESPONSE_TIMEZONE").unwrap_or_else(|_| "UTC".into());
    let pool = PgPoolOptions::new()
        .after_connect(move |conn, _| {
            let zone = zone.clone();
            Box::pin(async move {
                sqlx::query("SELECT pg_catalog.set_config('TimeZone', $1, false)")
                    .bind(zone)
                    .execute(conn)
                    .await?;
                Ok(())
            })
        })
        .max_connections(4)
        .acquire_timeout(Duration::from_secs(2))
        .connect_lazy_with(options);
    let state = AppState {
        pool,
        started: Instant::now(),
        embed_limit: Arc::new(embed::PeerLimiter::default()),
    };
    let limits = Arc::new(embed::PeerLimiter::new(100, Duration::from_secs(1), 200));
    let policies = http::Policy::new(env::var("CORS_ORIGINS").unwrap_or_default(), limits)?;
    let app = Router::new()
        .route("/healthz", get(liveness))
        .route("/readyz", get(readiness))
        .route("/api/docs", get(docs))
        .route("/api/v1/embed-config/{id}", get(embed::get))
        .route("/healthz/", get(canonical_get))
        .route("/readyz/", get(canonical_get))
        .route("/api/docs/", get(canonical_get))
        .route("/api/v1/embed-config/{id}/", get(canonical_get));
    let app = match env::var("KEEPSAVE_RUST_AUTH_READS").as_deref() {
        Ok("1") => app
            .route("/api/v1/projects", get(metadata::projects))
            .route("/api/v1/account/sessions", get(metadata::sessions))
            .route("/api/v1/projects/", get(canonical_get))
            .route("/api/v1/account/sessions/", get(canonical_get)),
        Err(env::VarError::NotPresent) | Ok("0") => app,
        _ => return Err("KEEPSAVE_RUST_AUTH_READS must be 0 or 1"),
    };
    let app = app
        .layer(middleware::from_fn_with_state(policies, http::apply))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|_| "could not bind Rust listener")?;
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|_| "could not register shutdown signal")?;
    println!(
        "LISTENING http://{}",
        listener
            .local_addr()
            .map_err(|_| "could not inspect listener")?
    );
    io::stdout()
        .flush()
        .map_err(|_| "could not report listener")?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        #[cfg(unix)]
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
    .map_err(|_| "Rust HTTP server stopped unexpectedly")
}

#[tokio::main(worker_threads = 2)]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
