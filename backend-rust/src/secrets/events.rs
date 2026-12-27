//! All vault operations append the same chained fields and local job as Go.
//! The action selects a fixed, permission-checked pair of database views.
use crate::{audit_chain, local_writer::require_one, project_access::Tx, session_auth::ApiError};
use uuid::Uuid;

pub(super) enum Action {
    Read,
    Create,
    Update,
}

pub(super) struct Event<'a> {
    pub action: Action,
    pub project: Uuid,
    pub secret: Uuid,
    pub name: &'a str,
    pub environment: &'a str,
    pub revision: i64,
}

pub(super) struct Receipts {
    pub audit: Uuid,
    pub job: Uuid,
}

pub(super) async fn record(
    tx: &mut Tx,
    key: &[u8; 32],
    actor: Uuid,
    event: Event<'_>,
) -> Result<Receipts, ApiError> {
    let action = match event.action {
        Action::Read => "secret.read",
        Action::Create => "secret.created",
        Action::Update => "secret.updated",
    };
    let schema = match event.action {
        Action::Read => "keepsave_secret",
        Action::Create | Action::Update => "keepsave_mutate",
    };
    // The last shared lock serializes both implementations. Allocate record
    // IDs up front so a write can prove membership in this transaction.
    let (previous, audit, job) = sqlx::query_as::<_, (String, Uuid, Uuid)>(
        "SELECT entry_hash,gen_random_uuid(),gen_random_uuid()
         FROM public.audit_chain_head WHERE id=1 FOR UPDATE",
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|_| ApiError::Internal)?;
    let details = serde_json::json!({
        "secret_id":event.secret,"revision":event.revision,"key":event.name
    })
    .to_string();
    let hash = audit_chain::vault_hash(
        key,
        &previous,
        actor,
        event.project,
        action,
        event.environment,
        &details,
    )
    .map_err(|_| ApiError::Internal)?;
    let insert = format!(
        "INSERT INTO {schema}.audit_entries
        (id,user_id,project_id,action,environment,details,ip_address,prev_hash,entry_hash)
         VALUES($1,$2,$3,$4,$5,$6::text::jsonb,'',$7,$8)"
    );
    require_one(
        sqlx::query(&insert)
            .bind(audit)
            .bind(actor)
            .bind(event.project)
            .bind(action)
            .bind(event.environment)
            .bind(&details)
            .bind(&previous)
            .bind(&hash)
            .execute(&mut **tx)
            .await
            .map_err(|_| ApiError::Internal)?,
    )?;
    require_one(
        sqlx::query(
            "UPDATE public.audit_chain_head SET entry_hash=$1, revision=revision+1
         WHERE id=1 AND entry_hash=$2",
        )
        .bind(&hash)
        .bind(&previous)
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiError::Internal)?,
    )?;
    let enqueue = format!(
        "INSERT INTO {schema}.vault_jobs(id,kind,payload,effect,max_attempts)
        VALUES($1,'vault.event',jsonb_build_object('project_id',$2::uuid,
            'secret_id',$3::uuid,'revision',$4::bigint,'action',$5::text),'local',5)"
    );
    require_one(
        sqlx::query(&enqueue)
            .bind(job)
            .bind(event.project)
            .bind(event.secret)
            .bind(event.revision)
            .bind(action)
            .execute(&mut **tx)
            .await
            .map_err(|_| ApiError::Internal)?,
    )?;
    Ok(Receipts { audit, job })
}
