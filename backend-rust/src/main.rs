mod agent_status;
mod audit_chain;
mod embed;
mod http;
mod local_writer;
mod metadata;
mod project_access;
mod project_metadata;
mod secrets;
mod session_auth;
mod session_writer;
mod vault_crypto;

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
    writer: Option<Arc<session_writer::SessionWriter>>,
    project_metadata: bool,
    vault: Option<Arc<secrets::Vault>>,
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
    let check = async {
        sqlx::query("SELECT 1").execute(&state.pool).await.ok()?;
        let writer_ready = match &state.writer {
            Some(writer) => writer.ready().await,
            None => true,
        };
        let metadata_ready = !state.project_metadata || project_metadata::ready(&state.pool).await;
        let vault_ready = match &state.vault {
            Some(vault) => vault.ready().await,
            None => true,
        };
        let mutations_ready = match &state.vault {
            Some(vault) => vault.writes_ready().await,
            None => true,
        };
        Some((writer_ready, metadata_ready, vault_ready, mutations_ready))
    };
    match tokio::time::timeout(Duration::from_secs(2), check).await {
        Ok(Some((true, true, true, true))) => (StatusCode::OK, Json(health(&state, true))),
        Ok(Some((writer_ready, metadata_ready, vault_ready, mutations_ready))) => {
            let mut status = json!({"status":"unavailable", "database":"connected"});
            if !writer_ready {
                status["session_revocation"] = "unavailable".into();
            }
            if !metadata_ready {
                status["project_metadata"] = "unavailable".into();
            }
            if !vault_ready {
                status["secret_reads"] = "unavailable".into();
            }
            if !mutations_ready {
                status["secret_writes"] = "unavailable".into();
            }
            (StatusCode::SERVICE_UNAVAILABLE, Json(status))
        }
        _ => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"status":"unavailable", "database":"disconnected"})),
        ),
    }
}

async fn docs() -> impl IntoResponse {
    (
        [("content-type", "application/json; charset=utf-8")],
        include_bytes!("../../backend/internal/api/openapi/core.json").as_slice(),
    )
}

// Gin preserves the query and uses 307 for a write so the method survives.
async fn canonical(method: axum::http::Method, uri: axum::http::Uri) -> impl IntoResponse {
    let path = uri.path().trim_end_matches('/');
    let location = match uri.query() {
        Some(query) => format!("{path}?{query}"),
        None => path.to_owned(),
    };
    (
        if method == axum::http::Method::GET {
            StatusCode::MOVED_PERMANENTLY
        } else {
            StatusCode::TEMPORARY_REDIRECT
        },
        [(axum::http::header::LOCATION, location)],
    )
}

fn feature(name: &'static str) -> Result<bool, &'static str> {
    match env::var(name).as_deref() {
        Ok("1") => Ok(true),
        Err(env::VarError::NotPresent) | Ok("0") => Ok(false),
        _ => Err("Rust feature flags must be 0 or 1"),
    }
}

fn local_database(dsn: &str) -> Result<PgConnectOptions, &'static str> {
    let options: PgConnectOptions = dsn.parse().map_err(|_| "invalid database configuration")?;
    if options.get_socket().is_none()
        && !options
            .get_host()
            .parse::<IpAddr>()
            .is_ok_and(|host| host.is_loopback())
    {
        return Err("use a local Unix socket or numeric loopback database address");
    }
    Ok(options)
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
    let options = local_database(&dsn)?;
    let reads = feature("KEEPSAVE_RUST_AUTH_READS")?;
    let project_metadata = feature("KEEPSAVE_RUST_PROJECT_METADATA")?;
    if project_metadata && !reads {
        return Err("project metadata requires authenticated reads");
    }
    let secret_reads = feature("KEEPSAVE_RUST_SECRET_READS")?;
    if secret_reads && !project_metadata {
        return Err("secret reads require project metadata");
    }
    let batch_reads = feature("KEEPSAVE_RUST_BATCH_READS")?;
    let historical_reads = feature("KEEPSAVE_RUST_HISTORICAL_READS")?;
    if (batch_reads || historical_reads) && !secret_reads {
        return Err("batch and historical reads require secret reads");
    }
    let secret_writes = feature("KEEPSAVE_RUST_SECRET_WRITES")?;
    if secret_writes && !secret_reads {
        return Err("secret writes require secret reads");
    }
    let writes = feature("KEEPSAVE_RUST_SESSION_REVOCATION")?;
    if writes && !reads {
        return Err("session revocation requires authenticated reads");
    }
    let writer = if writes {
        Some(Arc::new(
            session_writer::SessionWriter::load(&options).await?,
        ))
    } else {
        None
    };
    let zone = env::var("KEEPSAVE_RUST_RESPONSE_TIMEZONE").unwrap_or_else(|_| "UTC".into());
    let vault = if secret_reads {
        Some(Arc::new(
            secrets::Vault::load(&options, &zone, historical_reads, secret_writes).await?,
        ))
    } else {
        None
    };
    let options = options.options([
        ("statement_timeout", "2000"),
        ("lock_timeout", "1000"),
        ("default_transaction_read_only", "on"),
    ]);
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
    if project_metadata && !project_metadata::ready(&pool).await {
        return Err("project metadata privileges are invalid");
    }
    let state = AppState {
        pool,
        started: Instant::now(),
        writer,
        project_metadata,
        vault,
        embed_limit: Arc::new(embed::PeerLimiter::default()),
    };
    let limits = Arc::new(embed::PeerLimiter::new(100, Duration::from_secs(1), 200));
    let policies = http::Policy::new(
        env::var("CORS_ORIGINS").unwrap_or_default(),
        limits,
        writes,
        batch_reads,
        secret_writes,
    )?;
    let app = Router::new()
        .route("/healthz", get(liveness))
        .route("/readyz", get(readiness))
        .route("/api/docs", get(docs))
        .route("/api/v1/embed-config/{id}", get(embed::get))
        .route("/healthz/", get(canonical))
        .route("/readyz/", get(canonical))
        .route("/api/docs/", get(canonical))
        .route("/api/v1/embed-config/{id}/", get(canonical));
    let app = if reads {
        app.route("/api/v1/projects", get(metadata::projects))
            .route("/api/v1/account/sessions", get(metadata::sessions))
            .route("/api/v1/projects/", get(canonical))
            .route("/api/v1/account/sessions/", get(canonical))
    } else {
        app
    };
    let app = if project_metadata {
        app.merge(project_metadata::routes())
    } else {
        app
    };
    let app = if secret_reads {
        app.merge(secrets::routes(
            batch_reads,
            historical_reads,
            secret_writes,
        ))
    } else {
        app
    };
    let app = if writes {
        app.merge(session_writer::routes())
    } else {
        app
    };
    let app = app
        .method_not_allowed_fallback(|| async { (StatusCode::NOT_FOUND, "404 page not found") })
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
