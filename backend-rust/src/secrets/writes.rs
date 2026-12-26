//! Transactional POST and PUT for the existing Go vault journal.
mod input;

use axum::{
    Json,
    extract::{Path, Request, State},
    http::StatusCode,
};
use sqlx::{PgPool, postgres::PgConnectOptions};
use std::env;
use uuid::Uuid;

use super::{
    Individual, Secret, Vault, admit,
    authority::{Agents, Operation, Principal},
    batch::valid_key,
    events::{self, Action, Event},
};
use crate::{
    AppState,
    agent_status::write_allowed,
    http::parse_uuid,
    local_database,
    local_writer::separate_login,
    metadata::timestamp,
    project_access::{Project, Tx},
    session_auth::ApiError,
    vault_crypto,
};
use input::Input;

pub(super) struct Writer {
    pool: PgPool,
    reader: String,
    vault: String,
}

impl Writer {
    pub async fn load(
        reader: &PgConnectOptions,
        vault: &PgConnectOptions,
        zone: &str,
    ) -> Result<Self, &'static str> {
        let url = env::var("KEEPSAVE_RUST_SECRET_WRITER_DATABASE_URL")
            .map_err(|_| "secret writes require a dedicated writer database URL")?;
        let db = local_database(&url)?;
        if !separate_login(reader, &db) || !separate_login(vault, &db) {
            return Err("secret writes require separate logins to the same local database");
        }
        let writer = Self {
            pool: Vault::connect(db, zone).await?,
            reader: reader.get_username().to_owned(),
            vault: vault.get_username().to_owned(),
        };
        if !writer.ready().await {
            return Err("secret write privileges are invalid");
        }
        Ok(writer)
    }

    pub async fn ready(&self) -> bool {
        sqlx::query_scalar(include_str!("../../sql/check-secret-writer.sql"))
            .bind(&self.reader)
            .bind(&self.vault)
            .fetch_one(&self.pool)
            .await
            .unwrap_or(false)
    }
}

struct Change {
    id: Uuid,
    environment_id: Uuid,
    environment: String,
    name: String,
    previous: i64,
}

impl Change {
    async fn prepare(
        tx: &mut Tx,
        project: Uuid,
        id: Option<Uuid>,
        input: &mut Input,
    ) -> Result<Self, ApiError> {
        if let Some(id) = id {
            // Project authority is already locked. Never derive a new revision
            // from a row read before waiting, even for an unconditional PUT.
            let (environment_id, environment, name, previous) =
                sqlx::query_as::<_, (Uuid, String, String, i64)>(
                    "SELECT environment_id,environment,secret_key,revision
                 FROM keepsave_secret.entries WHERE project_id=$1 AND secret_id=$2",
                )
                .bind(project)
                .bind(id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|_| ApiError::Internal)?
                .ok_or(ApiError::NotFound)?;
            if input.expected.is_some_and(|expected| expected != previous) {
                return Err(ApiError::Conflict);
            }
            Ok(Self {
                id,
                environment_id,
                environment,
                name,
                previous,
            })
        } else {
            let (id,environment_id)=sqlx::query_as::<_,(Uuid,Uuid)>(
                "SELECT gen_random_uuid(),id FROM public.environments WHERE project_id=$1 AND name=$2",
            ).bind(project).bind(&input.environment).fetch_optional(&mut **tx).await
                .map_err(|_|ApiError::Internal)?.ok_or(ApiError::NotFound)?;
            Ok(Self {
                id,
                environment_id,
                environment: std::mem::take(&mut input.environment),
                name: std::mem::take(&mut input.name),
                previous: 0,
            })
        }
    }
}

impl Vault {
    async fn put(
        &self,
        caller: &Principal,
        project: &Project,
        id: Option<Uuid>,
        mut input: Input,
    ) -> Result<Secret, ApiError> {
        let writer = self.writer.as_ref().ok_or(ApiError::Storage)?;
        let mut tx = Project::begin(&writer.pool).await?;
        let current = caller.authorize(&mut tx, project, Operation::Write).await?;
        let change = Change::prepare(&mut tx, project.id, id, &mut input).await?;
        if current.expired()
            || current.scope.as_ref().is_some_and(|s| {
                !s.permits_environment(&change.environment)
                    || !write_allowed(&s.scopes, &change.name)
            })
        {
            return Err(ApiError::Forbidden);
        }
        let revision = change.previous.checked_add(1).ok_or(ApiError::Internal)?;
        let actor = caller.actor();
        let receipts = events::record(
            &mut tx,
            &self.audit_key,
            actor,
            Event {
                action: if id.is_none() {
                    Action::Create
                } else {
                    Action::Update
                },
                project: project.id,
                secret: change.id,
                environment: &change.environment,
                name: &change.name,
                revision,
            },
        )
        .await?;
        let (key_id,wrapped,nonce)=sqlx::query_as::<_,(Uuid,Vec<u8>,Vec<u8>)>(
            "SELECT key_id,encrypted_key,nonce FROM keepsave_mutate.active_keys WHERE project_id=$1",
        ).bind(project.id).fetch_optional(&mut *tx).await
            .map_err(|_|ApiError::Internal)?.ok_or(ApiError::NotEnrolled)?;
        let sealed =
            vault_crypto::seal_value(&self.master, &nonce, wrapped, input.value.as_bytes())
                .ok_or(ApiError::Internal)?;
        // Only authenticated ciphertext and structural metadata enter SQL.
        let stored = sqlx::query_scalar::<_, bool>(
            "SELECT keepsave_mutate.store_value($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        )
        .bind(project.id)
        .bind(change.id)
        .bind(change.environment_id)
        .bind(&change.name)
        .bind(change.previous)
        .bind(actor)
        .bind(key_id)
        .bind(sealed.ciphertext.as_slice())
        .bind(sealed.nonce.as_slice())
        .bind(receipts.audit)
        .bind(receipts.job)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| ApiError::Internal)?;
        if !stored {
            return Err(ApiError::Conflict);
        }
        let (created, updated) = sqlx::query_as::<_, (String, String)>(
            "SELECT to_json(created_at) #>> '{}',to_json(updated_at) #>> '{}'
             FROM keepsave_secret.entries WHERE project_id=$1 AND secret_id=$2 AND revision=$3",
        )
        .bind(project.id)
        .bind(change.id)
        .bind(revision)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| ApiError::Internal)?;
        tx.commit().await.map_err(|_| ApiError::Internal)?;
        Ok(Secret {
            id: change.id,
            project_id: project.id,
            environment_id: change.environment_id,
            key: change.name,
            revision,
            created_at: timestamp(&created),
            updated_at: timestamp(&updated),
            value: std::mem::take(&mut *input.value),
        })
    }
}

async fn execute(
    state: AppState,
    project: &str,
    raw: Option<&str>,
    req: Request,
) -> Result<Json<Individual>, ApiError> {
    let vault = state.vault.as_ref().ok_or(ApiError::Storage)?;
    let (caller, project) = admit(&state.pool, project, req.headers(), Agents::Forbidden).await?;
    let scope = caller.scope();
    if scope.is_some_and(|s| !s.allows_write()) {
        return Err(ApiError::Forbidden);
    }
    let body = input::body(req, scope).await?;
    // Key middleware protects the live resource before binding a PUT.
    // The human handler validates its JSON before parsing the secret id.
    let scoped_id = match (scope, raw) {
        (Some(grant), Some(raw)) => Some(grant.admit_update(&state.pool, raw).await?),
        _ => None,
    };
    let input = input::parse(&body, raw.is_none())?;
    let id = match raw {
        Some(raw) => Some(
            scoped_id
                .or_else(|| parse_uuid(raw))
                .ok_or(ApiError::Legacy(
                    StatusCode::BAD_REQUEST,
                    "invalid secret id",
                ))?,
        ),
        None => {
            if scope.is_some_and(|s| !write_allowed(&s.scopes, &input.name)) {
                return Err(ApiError::Forbidden);
            }
            if !valid_key(&input.name) {
                return Err(ApiError::InvalidInput);
            }
            None
        }
    };
    let secret = vault.put(&caller, &project, id, input).await?;
    Ok(Json(Individual { secret }))
}

pub(super) async fn create(
    State(state): State<AppState>,
    Path(project): Path<String>,
    req: Request,
) -> Result<(StatusCode, Json<Individual>), ApiError> {
    Ok((
        StatusCode::CREATED,
        execute(state, &project, None, req).await?,
    ))
}

pub(super) async fn update(
    State(state): State<AppState>,
    Path((project, id)): Path<(String, String)>,
    req: Request,
) -> Result<Json<Individual>, ApiError> {
    execute(state, &project, Some(&id), req).await
}

pub(super) async fn batch_as_id(
    State(state): State<AppState>,
    Path(project): Path<String>,
    req: Request,
) -> Result<Json<Individual>, ApiError> {
    execute(state, &project, Some("batch"), req).await
}
