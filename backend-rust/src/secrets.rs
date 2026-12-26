//! Local PostgreSQL secret operations. Returning a value requires a
//! committed audit event and local vault job for the same revision.
mod authority;
mod batch;
mod events;
mod resolve;
mod writes;

use axum::{
    Json, Router,
    extract::{Path, Request, State},
    http::StatusCode,
    routing::get,
};
use serde::Serialize;
use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use std::{
    env,
    io::{self, Write},
    path::Path as FilePath,
    time::Duration,
};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::{
    AppState,
    agent_status::read_allowed,
    audit_chain,
    http::parse_uuid,
    local_database,
    local_writer::{read_key, separate_login},
    metadata::timestamp,
    project_access::{Level, Project, Tx, query_value},
    session_auth::ApiError,
    vault_crypto,
};
use authority::Principal;

const HIDDEN: ApiError = ApiError::Legacy(StatusCode::NOT_FOUND, "secret not found");
const MAX_READ_BYTES: usize = 4 << 20;

pub(crate) fn routes(
    batch_reads: bool,
    historical_reads: bool,
    secret_writes: bool,
) -> Router<AppState> {
    let mut collection = get(list);
    let mut individual = get(item);
    let mut collection_slash = get(crate::canonical);
    let mut item_slash = get(crate::canonical);
    if secret_writes {
        collection = collection.post(writes::create);
        individual = individual.put(writes::update);
        collection_slash = collection_slash.post(crate::canonical);
        item_slash = item_slash.put(crate::canonical);
    }
    let mut router = Router::new()
        .route("/api/v1/projects/{id}/secrets", collection)
        .route("/api/v1/projects/{id}/secrets/", collection_slash)
        .route("/api/v1/projects/{id}/secrets/{secret}", individual)
        .route("/api/v1/projects/{id}/secrets/{secret}/", item_slash);
    if batch_reads {
        // The static batch POST shadows the ordinary GET by id in Axum.
        // Dispatch GET /batch as the same invalid id Gin would receive.
        let mut route = get(batch::get_as_id).post(batch::read);
        let mut slash = get(crate::canonical).post(crate::canonical);
        if secret_writes {
            route = route.put(writes::batch_as_id);
            slash = slash.put(crate::canonical);
        }
        router = router
            .route("/api/v1/projects/{id}/secrets/batch", route)
            .route("/api/v1/projects/{id}/secrets/batch/", slash);
    }
    if historical_reads {
        router = router
            .route(
                "/api/v1/projects/{id}/secrets/{secret}/versions/{version}",
                get(historical),
            )
            .route(
                "/api/v1/projects/{id}/secrets/{secret}/versions/{version}/",
                get(crate::canonical),
            );
    }
    router
}

pub(crate) struct Vault {
    pool: PgPool,
    reader_login: String,
    master: Zeroizing<[u8; 32]>,
    audit_key: Zeroizing<[u8; 32]>,
    historical_reads: bool,
    writer: Option<writes::Writer>,
}

impl Vault {
    pub async fn load(
        reader: &PgConnectOptions,
        zone: &str,
        historical_reads: bool,
        writes_enabled: bool,
    ) -> Result<Self, &'static str> {
        let url = env::var("KEEPSAVE_RUST_SECRET_DATABASE_URL")
            .map_err(|_| "secret reads require a dedicated vault database URL")?;
        let db = local_database(&url)?;
        if !separate_login(reader, &db) {
            return Err("the reader and vault need separate logins to the same local database");
        }
        let path = env::var_os("KEEPSAVE_RUST_MASTER_KEY_FILE")
            .ok_or("secret reads require KEEPSAVE_RUST_MASTER_KEY_FILE")?;
        let master = read_key(
            FilePath::new(&path),
            "expected a private, owner-only 32-byte master key file",
        )?;
        let audit_key = vault_crypto::audit_key(&master);
        let writer = if writes_enabled {
            Some(writes::Writer::load(reader, &db, zone).await?)
        } else {
            None
        };
        let pool = Self::connect(db, zone).await?;
        let vault = Self {
            pool,
            reader_login: reader.get_username().to_owned(),
            master,
            audit_key,
            historical_reads,
            writer,
        };
        if !vault.ready().await {
            return Err("secret read privileges are invalid");
        }
        audit_chain::verify(&vault.pool, &vault.audit_key).await?;
        Ok(vault)
    }

    async fn connect(db: PgConnectOptions, zone: &str) -> Result<PgPool, &'static str> {
        let zone = zone.to_owned();
        PgPoolOptions::new()
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(3))
            .after_connect(move |conn, _| {
                let zone = zone.clone();
                Box::pin(async move {
                    sqlx::query("SELECT pg_catalog.set_config('TimeZone',$1,false)")
                        .bind(zone)
                        .execute(conn)
                        .await?;
                    Ok(())
                })
            })
            .connect_with(db.options([
                ("statement_timeout", "15000"),
                ("lock_timeout", "5000"),
                ("idle_in_transaction_session_timeout", "10000"),
                ("default_transaction_read_only", "off"),
                ("search_path", "pg_catalog"),
            ]))
            .await
            .map_err(|_| "vault database unavailable")
    }

    pub async fn writes_ready(&self) -> bool {
        match &self.writer {
            Some(w) => w.ready().await,
            None => true,
        }
    }

    pub async fn ready(&self) -> bool {
        sqlx::query_scalar(include_str!("../sql/check-secret-reads.sql"))
            .bind(&self.reader_login)
            .bind(self.historical_reads)
            .fetch_one(&self.pool)
            .await
            .unwrap_or(false)
    }

    async fn read_entry(
        &self,
        tx: &mut Tx,
        actor: Uuid,
        entry: &mut Entry,
        revision: Option<i64>,
    ) -> Result<(), ApiError> {
        // Go records the requested revision, including when it predates
        // rotation. A missing or unreadable envelope aborts this transaction.
        let query = if let Some(number) = revision {
            entry.secret.revision = number;
            "SELECT encrypted_key,key_nonce,encrypted_value,value_nonce
             FROM keepsave_secret.read_revision($1,$2,$3)"
        } else {
            "SELECT encrypted_key,key_nonce,encrypted_value,value_nonce
             FROM keepsave_secret.current_values
             WHERE project_id=$1 AND secret_id=$2 AND revision=$3"
        };
        events::record(
            tx,
            &self.audit_key,
            actor,
            events::Event {
                action: events::Action::Read,
                project: entry.secret.project_id,
                secret: entry.secret.id,
                name: &entry.secret.key,
                environment: &entry.environment,
                revision: entry.secret.revision,
            },
        )
        .await?;
        let s = &mut entry.secret;
        let (wrapped, key_nonce, cipher, nonce) =
            sqlx::query_as::<_, (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>)>(query)
                .bind(s.project_id)
                .bind(s.id)
                .bind(s.revision)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|_| ApiError::Internal)?
                .ok_or(ApiError::NotFound)?;
        let plain = vault_crypto::open_value(&self.master, &key_nonce, wrapped, &nonce, cipher)
            .ok_or(ApiError::Internal)?;
        (s.value, entry.invalid_bytes) = decode_value(&plain);
        Ok(())
    }

    async fn read(
        &self,
        project: &Project,
        caller: &Principal,
        target: Target,
    ) -> Result<ReadResult, ApiError> {
        let (environment, id, keys, requested_revision) = match &target {
            Target::Collection(env) => (Some(env.as_str()), None, None, None),
            Target::Batch(env, names) => (Some(env.as_str()), None, Some(names.as_slice()), None),
            Target::Item(id) => (None, Some(*id), None, None),
            Target::Historical(id, number) => (None, Some(*id), None, Some(*number)),
        };
        let mut tx = Project::begin(&self.pool).await?;
        let operation = match &target {
            Target::Item(_) => authority::Operation::Item,
            Target::Historical(..) => authority::Operation::History,
            _ => authority::Operation::Collection,
        };
        let current = caller.authorize(&mut tx, project, operation).await?;
        if let Some(env) = environment {
            if current.expired()
                || current
                    .scope
                    .as_ref()
                    .is_some_and(|s| !s.allows_read() || !s.permits_environment(env))
            {
                return Err(ApiError::Forbidden);
            }
            check_collection(&mut tx, project.id, env).await?;
        }
        // Only metadata is loaded here. Out-of-scope rows must never be
        // decrypted, counted towards the byte limit, or recorded as reads.
        let rows = sqlx::query_as::<
            _,
            (
                Uuid,
                Uuid,
                String,
                String,
                i64,
                Option<String>,
                Option<String>,
            ),
        >(
            "SELECT secret_id,environment_id,environment,secret_key,revision,
                    to_json(created_at) #>> '{}',to_json(updated_at) #>> '{}'
             FROM keepsave_secret.entries WHERE project_id=$1
               AND ($2::text IS NULL OR environment=$2)
               AND ($3::uuid IS NULL OR secret_id=$3)
               AND ($4::text[] IS NULL OR secret_key = ANY($4))
             ORDER BY array_position($4::text[], secret_key::text), secret_key",
        )
        .bind(project.id)
        .bind(environment)
        .bind(id)
        .bind(keys)
        .fetch_all(&mut *tx)
        .await
        .map_err(|_| ApiError::Internal)?;
        if id.is_some() && rows.is_empty() {
            return Err(operation.not_found());
        }
        let mut secrets = Vec::new();
        let mut size = 0;
        // Go's batch handler admits API keys by action and environment.
        // It authorizes each name against the key reloaded under lock.
        // Keep the signed name restriction for agents, and retain the
        // original per-name filter on the other endpoints.
        let original_names = match (&target, caller) {
            (Target::Batch(..), Principal::Key(_)) => None,
            _ => caller.scope(),
        };
        for (secret_id, environment_id, env, key, revision, created, updated) in rows {
            if current.expired()
                || current
                    .scope
                    .as_ref()
                    .is_some_and(|s| !s.permits_environment(&env) || !read_allowed(&s.scopes, &key))
                || original_names.is_some_and(|s| !read_allowed(&s.scopes, &key))
            {
                if id.is_some() {
                    return Err(operation.denied());
                }
                continue;
            }
            let mut entry = Entry {
                environment: env,
                deleted: false,
                invalid_bytes: 0,
                secret: Secret {
                    id: secret_id,
                    environment_id,
                    project_id: project.id,
                    key,
                    revision,
                    created_at: wire_time(created),
                    updated_at: wire_time(updated),
                    value: String::new(),
                },
            };
            if let Err(e) = self
                .read_entry(&mut tx, caller.actor(), &mut entry, requested_revision)
                .await
            {
                return Err(if matches!(e, ApiError::NotFound) {
                    operation.not_found()
                } else {
                    e
                });
            }
            if environment.is_some() {
                size += entry.encoded_size()? + 1;
                if size > MAX_READ_BYTES {
                    return Err(ApiError::InvalidInput);
                }
            }
            secrets.push(entry);
        }
        let mut result = ReadResult {
            secrets,
            missing_keys: Vec::new(),
        };
        if let Target::Batch(_, names) = target {
            result.finish_batch(names)?;
        }
        tx.commit().await.map_err(|_| ApiError::Internal)?;
        Ok(result)
    }
}

// Go's env-import can store arbitrary bytes from quoted escapes. Its JSON
// encoder consumes one byte for each decoding failure, even on truncation.
fn decode_value(bytes: &[u8]) -> (String, usize) {
    let invalid: usize = bytes.utf8_chunks().map(|c| c.invalid().len()).sum();
    let mut value = String::with_capacity(bytes.len() + 2 * invalid);
    for chunk in bytes.utf8_chunks() {
        value.push_str(chunk.valid());
        value.extend(std::iter::repeat_n(
            char::REPLACEMENT_CHARACTER,
            chunk.invalid().len(),
        ));
    }
    (value, invalid)
}

fn wire_time(value: Option<String>) -> String {
    value
        .as_deref()
        .map(timestamp)
        .unwrap_or_else(|| "0001-01-01T00:00:00Z".to_owned())
}

async fn check_collection(tx: &mut Tx, project: Uuid, environment: &str) -> Result<(), ApiError> {
    let (enrolled, exists) = sqlx::query_as::<_, (bool, bool)>(
        "SELECT EXISTS(SELECT 1 FROM public.vault_projects WHERE project_id=$1),
                EXISTS(SELECT 1 FROM public.environments WHERE project_id=$1 AND name=$2)",
    )
    .bind(project)
    .bind(environment)
    .fetch_one(&mut **tx)
    .await
    .map_err(|_| ApiError::Internal)?;
    if !enrolled {
        return Err(ApiError::NotEnrolled);
    }
    if !exists {
        return Err(ApiError::NotFound);
    }
    Ok(())
}

#[derive(Serialize)]
struct Secret {
    id: Uuid,
    project_id: Uuid,
    environment_id: Uuid,
    key: String,
    revision: i64,
    created_at: String,
    updated_at: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    value: String,
}

impl Drop for Secret {
    fn drop(&mut self) {
        self.value.zeroize();
    }
}

// Go measures the internal vault.Record before reference expansion. Its
// environment and deleted fields are present only on historical responses.
#[derive(Serialize)]
struct Entry {
    #[serde(flatten)]
    secret: Secret,
    environment: String,
    deleted: bool,
    #[serde(skip)]
    invalid_bytes: usize,
}

struct ByteCount(usize);
impl Write for ByteCount {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 += bytes.len();
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
fn encoded_size(record: &impl Serialize, invalid_bytes: usize) -> Result<usize, ApiError> {
    let mut serializer = serde_json::Serializer::with_formatter(ByteCount(0), audit_chain::GoJson);
    record
        .serialize(&mut serializer)
        .map_err(|_| ApiError::Internal)?;
    // Go uses a 6-byte escape per malformed byte. The serializer already
    // counted three bytes for each replacement character.
    Ok(serializer.into_inner().0 + 3 * invalid_bytes)
}

impl Entry {
    fn encoded_size(&self) -> Result<usize, ApiError> {
        encoded_size(self, self.invalid_bytes)
    }
}

// This is Go's internal BatchResult, used for the transaction's size limit.
// Its extra metadata belongs only on the historical HTTP route.
#[derive(Serialize)]
struct ReadResult {
    secrets: Vec<Entry>,
    missing_keys: Vec<String>,
}

impl ReadResult {
    fn finish_batch(&mut self, names: Vec<String>) -> Result<(), ApiError> {
        let returned: std::collections::HashSet<_> = self
            .secrets
            .iter()
            .map(|entry| entry.secret.key.as_str())
            .collect();
        self.missing_keys = names
            .into_iter()
            .filter(|name| !returned.contains(name.as_str()))
            .collect();
        let invalid = self.secrets.iter().map(|entry| entry.invalid_bytes).sum();
        if encoded_size(self, invalid)? > MAX_READ_BYTES {
            return Err(ApiError::InvalidInput);
        }
        Ok(())
    }

    fn into_secrets(self) -> Vec<Secret> {
        self.secrets.into_iter().map(|entry| entry.secret).collect()
    }
}

enum Target {
    Collection(String),
    Batch(String, Vec<String>),
    Item(Uuid),
    Historical(Uuid, i64),
}

async fn admit(
    pool: &PgPool,
    raw: &str,
    headers: &axum::http::HeaderMap,
    agents: authority::Agents,
) -> Result<(Principal, Project), ApiError> {
    let caller = Principal::authenticate(pool, headers, agents).await?;
    let project = Project::admit(
        pool,
        raw,
        caller.actor(),
        caller.scope().map(|s| s.project_id),
        Level::Value,
    )
    .await?;
    Ok((caller, project))
}

#[derive(Serialize)]
struct Collection {
    secrets: Vec<Secret>,
}

async fn list(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Result<Json<Collection>, ApiError> {
    let vault = state.vault.as_ref().ok_or(ApiError::Storage)?;
    let (caller, project) =
        admit(&state.pool, &id, req.headers(), authority::Agents::Allowed).await?;
    let env = query_value(req.uri().query(), "environment");
    let resolve = query_value(req.uri().query(), "resolve").as_deref() == Some("true");
    if let Some(scope) = caller.scope() {
        scope.check_request(req).await?;
    }
    let env = env.filter(|s| !s.is_empty()).ok_or(ApiError::Legacy(
        StatusCode::BAD_REQUEST,
        "environment query parameter is required",
    ))?;
    let mut secrets = vault
        .read(&project, &caller, Target::Collection(env))
        .await?
        .into_secrets();
    // Just as in Go, a raw value read has already committed at this point.
    if resolve {
        resolve::resolve(&mut secrets)?;
    }
    Ok(Json(Collection { secrets }))
}

#[derive(Serialize)]
struct Individual {
    secret: Secret,
}

async fn item(
    State(state): State<AppState>,
    Path((id, raw)): Path<(String, String)>,
    req: Request,
) -> Result<Json<Individual>, ApiError> {
    let vault = state.vault.as_ref().ok_or(ApiError::Storage)?;
    let (caller, project) =
        admit(&state.pool, &id, req.headers(), authority::Agents::Allowed).await?;
    let secret_id = match caller.scope() {
        Some(scope) => scope.admit_secret(&state.pool, &raw, req).await?,
        None => parse_uuid(&raw).ok_or(ApiError::Legacy(
            StatusCode::BAD_REQUEST,
            "invalid secret id",
        ))?,
    };
    let secret = vault
        .read(&project, &caller, Target::Item(secret_id))
        .await?
        .secrets
        .pop()
        .ok_or(HIDDEN)?
        .secret;
    Ok(Json(Individual { secret }))
}

// The versioned PostgreSQL handler returns a bare vault.Record, including
// the live entry's timestamps and environment, rather than a Secret wrapper.
async fn historical(
    State(state): State<AppState>,
    Path((id, raw, version)): Path<(String, String, String)>,
    req: Request,
) -> Result<Json<Entry>, ApiError> {
    let vault = state
        .vault
        .as_ref()
        .filter(|v| v.historical_reads)
        .ok_or(ApiError::Storage)?;
    let (caller, project) = admit(
        &state.pool,
        &id,
        req.headers(),
        authority::Agents::Forbidden,
    )
    .await?;
    let secret = match caller.scope() {
        Some(scope) => scope.admit_secret(&state.pool, &raw, req).await?,
        None => parse_uuid(&raw).ok_or(ApiError::Legacy(
            StatusCode::BAD_REQUEST,
            "invalid secret ID",
        ))?,
    };
    let number = version
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or(ApiError::Legacy(
            StatusCode::BAD_REQUEST,
            "invalid version number",
        ))?;
    let mut result = vault
        .read(&project, &caller, Target::Historical(secret, number))
        .await?;
    Ok(Json(result.secrets.pop().ok_or(ApiError::NotFound)?))
}
