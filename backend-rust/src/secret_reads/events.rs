//! Go's audit and durable vault job are part of each read transaction.
use super::Entry;
use crate::{audit_chain, local_writer::require_one, project_access::Tx, session_auth::ApiError};
use uuid::Uuid;

pub(super) async fn record(
    tx: &mut Tx,
    key: &[u8; 32],
    actor: Uuid,
    entry: &Entry,
) -> Result<(), ApiError> {
    // The audit head is the final lock. A failed decrypt, insert, or limit
    // check rolls this back along with all preceding rows in the list.
    let previous = sqlx::query_scalar::<_, String>(
        "SELECT entry_hash FROM public.audit_chain_head WHERE id=1 FOR UPDATE",
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|_| ApiError::Internal)?;
    let secret = &entry.secret;
    let details = serde_json::json!({
        "secret_id":secret.id, "revision":secret.revision, "key":secret.key
    })
    .to_string();
    let hash = audit_chain::read_hash(
        key,
        &previous,
        actor,
        secret.project_id,
        &entry.environment,
        &details,
    )
    .map_err(|_| ApiError::Internal)?;
    require_one(
        sqlx::query(
            "INSERT INTO keepsave_secret.audit_entries
            (id,user_id,project_id,action,environment,details,ip_address,prev_hash,entry_hash)
         VALUES(gen_random_uuid(),$1,$2,'secret.read',$3,$4::text::jsonb,'',$5,$6)",
        )
        .bind(actor)
        .bind(secret.project_id)
        .bind(&entry.environment)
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
    require_one(
        sqlx::query(
            "INSERT INTO keepsave_secret.vault_jobs(id,kind,payload,effect,max_attempts)
         VALUES(gen_random_uuid(),'vault.event',
            jsonb_build_object('project_id',$1::uuid,'secret_id',$2::uuid,
                               'revision',$3::bigint,'action','secret.read'),'local',5)",
        )
        .bind(secret.project_id)
        .bind(secret.id)
        .bind(secret.revision)
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiError::Internal)?,
    )
}
