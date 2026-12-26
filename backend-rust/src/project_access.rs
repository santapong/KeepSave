//! Shared project admission and PostgreSQL authority lock ordering.
mod key;
use crate::{http::parse_uuid, session_auth::ApiError};
use axum::http::StatusCode;
pub(crate) use key::{ApiKey, ReadScope, json_environment, query_value};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;
pub(crate) const MISSING_PROJECT: ApiError =
    ApiError::Legacy(StatusCode::NOT_FOUND, "project not found");
pub(crate) type Tx = Transaction<'static, Postgres>;

pub(crate) enum Level {
    Metadata,
    Value,
}

pub(crate) struct Project {
    pub id: Uuid,
    owner: Uuid,
    pub organization: Option<Uuid>,
}

impl Project {
    pub async fn admit(
        pool: &PgPool,
        raw: &str,
        actor: Uuid,
        scope: Option<Uuid>,
        level: Level,
    ) -> Result<Self, ApiError> {
        let id = parse_uuid(raw).ok_or(ApiError::Legacy(
            StatusCode::BAD_REQUEST,
            "invalid project id",
        ))?;
        if scope.is_some_and(|bound| bound != id) {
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
        .bind(actor)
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
        if !(matches!(role.as_str(), "editor" | "promoter" | "admin")
            || (matches!(level, Level::Metadata) && role == "viewer"))
        {
            return Err(ApiError::Legacy(StatusCode::FORBIDDEN, "forbidden"));
        }
        Ok(Self {
            id,
            owner,
            organization,
        })
    }

    pub async fn begin(pool: &PgPool) -> Result<Tx, ApiError> {
        let mut tx = pool
            .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE")
            .await
            .map_err(|_| ApiError::Storage)?;
        sqlx::query(
            "SELECT set_config('lock_timeout','5s',true), set_config('statement_timeout','15s',true)"
        ).execute(&mut *tx).await.map_err(|_| ApiError::Internal)?;

        Ok(tx)
    }

    pub async fn lock_rows(
        &self,
        tx: &mut Tx,
        actor: Uuid,
        session: Option<Uuid>,
        key: Option<Uuid>,
    ) -> Result<bool, sqlx::Error> {
        sqlx::query_scalar::<_, bool>("SELECT keepsave_metadata.lock_project($1,$2,$3,$4,$5,$6)")
            .bind(actor)
            .bind(self.id)
            .bind(self.owner)
            .bind(self.organization)
            .bind(session)
            .bind(key)
            .fetch_one(&mut **tx)
            .await
    }
}
