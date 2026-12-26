//! PostgreSQL writer for the two human session revocation routes.
use std::{
    env,
    net::{IpAddr, SocketAddr},
    path::Path as FilePath,
    time::Duration,
};

use axum::{
    Router,
    extract::{ConnectInfo, Path, State, rejection::PathRejection},
    http::{HeaderMap, StatusCode},
    routing::{delete, post},
};
use sqlx::{
    PgPool, Postgres, Transaction,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    AppState, audit_chain,
    http::parse_uuid,
    local_database,
    session_auth::{ApiError, Human, authenticate},
};

pub(crate) struct SessionWriter {
    pool: PgPool,
    reader_login: String,
    audit_key: Zeroizing<[u8; 32]>,
}

#[cfg(not(unix))]
fn read_key(_: &FilePath) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    Err("session revocation requires a Unix key file")
}

#[cfg(unix)]
fn read_key(path: &FilePath) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    use rustix::fs::OFlags;
    use std::{
        fs::OpenOptions,
        io::Read,
        os::unix::fs::{MetadataExt, OpenOptionsExt},
    };
    const INVALID: &str = "expected a private, owner-only 32-byte audit key file";
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(path)
        .map_err(|_| INVALID)?;
    let meta = file.metadata().map_err(|_| INVALID)?;
    if !meta.is_file()
        || meta.uid() != rustix::process::geteuid().as_raw()
        || !matches!(meta.mode() & 0o7777, 0o400 | 0o600)
        || meta.len() != 32
    {
        return Err(INVALID);
    }
    let mut key = Zeroizing::new([0u8; 32]);
    file.read_exact(&mut *key).map_err(|_| INVALID)?;
    if file.read(&mut [0]).map_err(|_| INVALID)? != 0 {
        return Err(INVALID);
    }
    Ok(key)
}

impl SessionWriter {
    pub(crate) async fn load(reader: &PgConnectOptions) -> Result<Self, &'static str> {
        let url = env::var("KEEPSAVE_RUST_WRITER_DATABASE_URL")
            .map_err(|_| "session revocation requires a dedicated writer database URL")?;
        let writer = local_database(&url)?;
        if reader.get_database().is_none()
            || reader.get_database() != writer.get_database()
            || reader.get_port() != writer.get_port()
            || reader.get_socket() != writer.get_socket()
            || (reader.get_socket().is_none() && reader.get_host() != writer.get_host())
            || reader.get_username() == writer.get_username()
        {
            return Err("the reader and writer need separate logins to the same local database");
        }
        let path = env::var_os("KEEPSAVE_RUST_AUDIT_KEY_FILE")
            .ok_or("session revocation requires KEEPSAVE_RUST_AUDIT_KEY_FILE")?;
        let audit_key = read_key(FilePath::new(&path))?;
        let pool = PgPoolOptions::new()
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(3))
            .connect_with(writer.options([
                ("statement_timeout", "5000"),
                ("lock_timeout", "3000"),
                ("idle_in_transaction_session_timeout", "10000"),
                ("default_transaction_read_only", "off"),
                ("search_path", "pg_catalog"),
            ]))
            .await
            .map_err(|_| "session writer database unavailable")?;
        let writer = Self {
            pool,
            reader_login: reader.get_username().to_owned(),
            audit_key,
        };
        if !writer.ready().await {
            return Err("session writer privileges are invalid");
        }
        audit_chain::verify(&writer.pool, &writer.audit_key).await?;
        Ok(writer)
    }

    pub(crate) async fn ready(&self) -> bool {
        sqlx::query_scalar::<_, bool>(include_str!("../sql/check-session-writer.sql"))
            .bind(&self.reader_login)
            .fetch_one(&self.pool)
            .await
            .unwrap_or(false)
    }

    async fn revoke(
        &self,
        human: &Human,
        target: Uuid,
        peer: IpAddr,
    ) -> Result<StatusCode, ApiError> {
        if target.is_nil() {
            return Err(ApiError::Reauthentication);
        }
        // READ COMMITTED lets the next statement see any revocation committed
        // while waiting on the Go-compatible user and ordered session locks.
        let mut tx = self
            .pool
            .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE")
            .await
            .map_err(|_| ApiError::Storage)?;
        let locked = sqlx::query_as::<_, (Uuid, bool)>(
            "SELECT session_id, revoked FROM keepsave_revoke.lock_targets($1, $2, $3)",
        )
        .bind(human.user_id)
        .bind(human.session_id)
        .bind(target)
        .fetch_all(&mut *tx)
        .await
        .map_err(|_| ApiError::Storage)?;
        if !locked.iter().any(|(id, _)| *id == human.session_id) {
            return Err(ApiError::NotFound);
        }
        let (_, already_revoked) = locked
            .iter()
            .find(|(id, _)| *id == target)
            .ok_or(ApiError::NotFound)?;
        let active = sqlx::query_scalar::<_, bool>(
            "SELECT keepsave_revoke.current_session($1, $2, $3, $4)
                AND EXISTS (SELECT 1 FROM public.jwt_keys
                    WHERE kid=$5 AND public_key=$6 AND alg='RS256' AND status IN ('signing','verifying'))",
        )
        .bind(human.user_id).bind(human.session_id)
        .bind(&human.token_hash).bind(human.expiry)
        .bind(&human.kid).bind(&human.public_key)
        .fetch_one(&mut *tx)
        .await.map_err(|_| ApiError::Storage)?;
        if !active {
            return Err(ApiError::Reauthentication);
        }
        if !already_revoked {
            let changed = sqlx::query(
                "UPDATE keepsave_revoke.active_sessions SET revoked=TRUE WHERE id=$1 AND user_id=$2",
            )
            .bind(target).bind(human.user_id)
            .execute(&mut *tx).await.map_err(|_| ApiError::Internal)?;
            require_one(changed)?;
            self.record_revocation(
                &mut tx,
                human.user_id,
                target,
                &peer.to_canonical().to_string(),
            )
            .await?;
        }
        tx.commit().await.map_err(|_| ApiError::Internal)?;
        Ok(StatusCode::NO_CONTENT)
    }

    async fn record_revocation(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        actor: Uuid,
        target: Uuid,
        ip: &str,
    ) -> Result<(), ApiError> {
        // This row is the last shared lock, also used by Go append and prune.
        let prev = sqlx::query_scalar::<_, String>(
            "SELECT entry_hash FROM public.audit_chain_head WHERE id=1 FOR UPDATE",
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|_| ApiError::Internal)?;
        let hash = audit_chain::revocation_hash(&self.audit_key, &prev, actor, target, ip);
        let event = sqlx::query(
            "INSERT INTO keepsave_revoke.audit_entries
             (id, user_id, project_id, action, environment, details, ip_address, prev_hash, entry_hash)
             VALUES (gen_random_uuid(), $1, NULL, 'auth.session_revoked', '',
                     jsonb_build_object('session_id', $2::uuid), $3, $4, $5)",
        ).bind(actor).bind(target).bind(ip).bind(&prev).bind(&hash)
            .execute(&mut **tx).await.map_err(|_| ApiError::Internal)?;
        require_one(event)?;
        let head = sqlx::query(
            "UPDATE public.audit_chain_head SET entry_hash=$1, revision=revision+1 WHERE id=1 AND entry_hash=$2",
        ).bind(&hash).bind(&prev).execute(&mut **tx).await.map_err(|_| ApiError::Internal)?;
        require_one(head)?;
        let job = sqlx::query(
            "INSERT INTO keepsave_revoke.identity_jobs(id, kind, payload, effect, max_attempts)
             VALUES (gen_random_uuid(), 'identity.event',
               jsonb_build_object('actor_id', $1::uuid, 'action', 'auth.session_revoked',
                                  'details', jsonb_build_object('session_id', $2::uuid)), 'local', 5)",
        ).bind(actor).bind(target).execute(&mut **tx).await.map_err(|_| ApiError::Internal)?;
        require_one(job)
    }
}

fn require_one(result: sqlx::postgres::PgQueryResult) -> Result<(), ApiError> {
    if result.rows_affected() != 1 {
        return Err(ApiError::Internal);
    }
    Ok(())
}

async fn caller(state: &AppState, headers: &HeaderMap) -> Result<Human, ApiError> {
    let (human, read) = authenticate(&state.pool, headers).await?;
    read.commit().await.map_err(|_| ApiError::Storage)?;
    Ok(human)
}

async fn logout(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let human = caller(&state, &headers).await?;
    state
        .writer
        .as_ref()
        .ok_or(ApiError::Storage)?
        .revoke(&human, human.session_id, peer.ip())
        .await
}

async fn revoke(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    path: Result<Path<String>, PathRejection>,
) -> Result<StatusCode, ApiError> {
    let human = caller(&state, &headers).await?;
    let target = path
        .ok()
        .and_then(|Path(id)| parse_uuid(&id))
        .ok_or(ApiError::NotFound)?;
    state
        .writer
        .as_ref()
        .ok_or(ApiError::Storage)?
        .revoke(&human, target, peer.ip())
        .await
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/auth/logout", post(logout))
        .route("/api/v1/auth/logout/", post(crate::canonical))
        .route("/api/v1/account/sessions/{id}", delete(revoke))
        .route("/api/v1/account/sessions/{id}/", delete(crate::canonical))
}
