//! PostgreSQL-only project detail and version summaries. Admission preserves
//! the Go middleware's error order. Authorization is repeated under row locks.
mod key;

use axum::{
    Json, Router,
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode},
    routing::get,
};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::{
    AppState,
    http::parse_uuid,
    metadata::{ProjectRow, project_json, timestamp},
    session_auth::{ApiError, Human, authenticate},
};
use key::ApiKey;

const MISSING_PROJECT: ApiError = ApiError::Legacy(StatusCode::NOT_FOUND, "project not found");
type Tx = Transaction<'static, Postgres>;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/projects/{id}", get(detail))
        .route("/api/v1/projects/{id}/", get(crate::canonical))
        .route(
            "/api/v1/projects/{id}/secrets/{secret}/versions",
            get(history),
        )
        .route(
            "/api/v1/projects/{id}/secrets/{secret}/versions/",
            get(crate::canonical),
        )
}

pub(crate) async fn ready(pool: &PgPool) -> bool {
    sqlx::query_scalar(include_str!("../sql/check-project-metadata.sql"))
        .fetch_one(pool)
        .await
        .unwrap_or(false)
}

enum Caller {
    Session(Human),
    Key(ApiKey),
}

impl Caller {
    async fn session(pool: &PgPool, headers: &HeaderMap) -> Result<Self, ApiError> {
        let (human, tx) = authenticate(pool, headers).await?;
        tx.commit().await.map_err(|_| ApiError::Storage)?;
        Ok(Self::Session(human))
    }

    fn actor(&self) -> Uuid {
        match self {
            Self::Session(human) => human.user_id,
            Self::Key(key) => key.user_id,
        }
    }
}

struct Project {
    id: Uuid,
    owner: Uuid,
    organization: Option<Uuid>,
}

impl Project {
    async fn admit(pool: &PgPool, raw: &str, caller: &Caller) -> Result<Self, ApiError> {
        let id = parse_uuid(raw).ok_or(ApiError::Legacy(
            StatusCode::BAD_REQUEST,
            "invalid project id",
        ))?;
        if let Caller::Key(key) = caller
            && key.project_id != id
        {
            return Err(ApiError::Legacy(
                StatusCode::FORBIDDEN,
                "api key not scoped to this project",
            ));
        }
        let (owner, organization, role) = sqlx::query_as::<_, (Uuid, Option<Uuid>, String)>(
            "SELECT p.owner_id, p.organization_id,
                    CASE WHEN p.organization_id IS NULL AND p.owner_id = $1 THEN 'admin'
                         ELSE COALESCE((SELECT role FROM public.organization_members m
                            WHERE m.organization_id = p.organization_id AND m.user_id = $1), '') END
             FROM public.projects p WHERE p.id = $2 AND p.deleted_at IS NULL",
        )
        .bind(caller.actor())
        .bind(id)
        .fetch_optional(pool)
        .await
        .map_err(|_| {
            ApiError::Legacy(
                StatusCode::INTERNAL_SERVER_ERROR,
                "project access check failed",
            )
        })?
        .ok_or(MISSING_PROJECT)?;
        if !matches!(role.as_str(), "viewer" | "editor" | "promoter" | "admin") {
            return Err(ApiError::Legacy(StatusCode::FORBIDDEN, "forbidden"));
        }
        Ok(Self {
            id,
            owner,
            organization,
        })
    }

    // FOR UPDATE needs a read-write transaction even though the reader has
    // no DML grants. Each query after the lock sees the latest committed state.
    async fn lock(&self, pool: &PgPool, caller: &Caller, denied: ApiError) -> Result<Tx, ApiError> {
        let mut tx = pool
            .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE")
            .await
            .map_err(|_| ApiError::Storage)?;
        sqlx::query(
            "SELECT set_config('lock_timeout','5s',true), set_config('statement_timeout','15s',true)"
        ).execute(&mut *tx).await.map_err(|_| ApiError::Internal)?;
        let (session, key) = match caller {
            Caller::Session(human) => (Some(human.session_id), None),
            Caller::Key(key) => (None, Some(key.id)),
        };
        let locked = sqlx::query_scalar::<_, bool>(
            "SELECT keepsave_metadata.lock_project($1,$2,$3,$4,$5,$6)",
        )
        .bind(caller.actor())
        .bind(self.id)
        .bind(self.owner)
        .bind(self.organization)
        .bind(session)
        .bind(key)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| denied)?;
        if !locked || self.id.is_nil() || key.is_some_and(|id| id.is_nil()) {
            return Err(denied);
        }
        if let Caller::Session(human) = caller {
            let current = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM public.session_tokens s
                    WHERE s.user_id = $1 AND s.id = $2 AND s.token_hash = $3 AND s.expires_at = $4
                      AND NOT s.revoked AND s.expires_at > clock_timestamp())
                    AND EXISTS (SELECT 1 FROM public.jwt_keys
                    WHERE kid=$5 AND public_key=$6 AND alg='RS256' AND status IN ('signing','verifying'))",
            )
            .bind(human.user_id)
            .bind(human.session_id)
            .bind(&human.token_hash)
            .bind(human.expiry)
            .bind(&human.kid)
            .bind(&human.public_key)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| denied)?;
            if !current {
                return Err(denied);
            }
        }
        Ok(tx)
    }
}

async fn detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let caller = Caller::session(&state.pool, &headers).await?;
    let project = Project::admit(&state.pool, &id, &caller).await?;
    let mut tx = project.lock(&state.pool, &caller, MISSING_PROJECT).await?;
    let row = sqlx::query_as::<_, ProjectRow>(
        "SELECT id, name, description, owner_id, allowed_origins, embed_policy_enabled,
                to_json(created_at) #>> '{}', to_json(updated_at) #>> '{}'
         FROM public.projects WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(project.id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| MISSING_PROJECT)?;
    tx.commit().await.map_err(|_| MISSING_PROJECT)?;
    Ok(Json(json!({"project": project_json(row)})))
}

#[derive(serde::Serialize)]
struct Revision {
    revision: i64,
    operation: String,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    actor_id: Option<Uuid>,
}

async fn history(
    State(state): State<AppState>,
    Path((id, secret)): Path<(String, String)>,
    request: Request,
) -> Result<Json<Vec<Revision>>, ApiError> {
    let pool = &state.pool;
    let caller = match request.headers().get("x-api-key").filter(|v| !v.is_empty()) {
        Some(raw) => Caller::Key(ApiKey::authenticate(pool, raw.as_bytes()).await?),
        None => Caller::session(pool, request.headers()).await?,
    };
    let project = Project::admit(pool, &id, &caller).await?;
    let secret = match &caller {
        Caller::Key(key) => key.admit_secret(pool, &secret, request).await?,
        Caller::Session(_) => parse_uuid(&secret).ok_or(ApiError::Legacy(
            StatusCode::BAD_REQUEST,
            "invalid secret ID",
        ))?,
    };
    let mut tx = project.lock(pool, &caller, ApiError::Forbidden).await?;
    // The journal retains tombstones. Only the API-key middleware requires
    // a live entry in secrets. Never join a payload into this projection.
    let (environment, name) = sqlx::query_as::<_, (String, String)>(
        "SELECT e.name, v.secret_key FROM public.vault_entries v
         JOIN public.environments e ON e.id=v.environment_id AND e.project_id=v.project_id
         WHERE v.project_id=$1 AND v.secret_id=$2",
    )
    .bind(project.id)
    .bind(secret)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::Internal)?
    .ok_or(ApiError::NotFound)?;
    if let Caller::Key(key) = caller {
        key.recheck(&mut tx, &environment, &name).await?;
    }
    let rows = sqlx::query_as::<_, (i64, String, String, Option<Uuid>)>(
        "SELECT revision, operation, to_json(created_at) #>> '{}', actor_id
         FROM public.vault_revisions WHERE secret_id=$1 AND project_id=$2
         ORDER BY revision DESC LIMIT 100",
    )
    .bind(secret)
    .bind(project.id)
    .fetch_all(&mut *tx)
    .await
    .map_err(|_| ApiError::Internal)?;
    tx.commit().await.map_err(|_| ApiError::Internal)?;
    let revisions = rows
        .into_iter()
        .map(|(revision, operation, created, actor_id)| Revision {
            revision,
            operation,
            created_at: timestamp(&created),
            actor_id,
        })
        .collect();
    Ok(Json(revisions))
}
