use axum::{Json, extract::State, http::HeaderMap};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    AppState,
    session_auth::{ApiError, authenticate},
};

// PostgreSQL's JSON renderer retains the connection zone and trims fractional
// zeros. Go uses Z for a zero offset and the numeric offset otherwise.
pub(crate) fn timestamp(wire: &str) -> String {
    match wire.strip_suffix("+00:00") {
        Some(utc) => format!("{utc}Z"),
        None => wire.to_owned(),
    }
}

pub(crate) type ProjectRow = (
    Uuid,
    String,
    String,
    Uuid,
    Vec<String>,
    bool,
    String,
    String,
);

pub(crate) fn project_json(row: ProjectRow) -> Value {
    let (id, name, description, owner, origins, embed, created, updated) = row;
    json!({"id":id, "name":name, "description":description, "owner_id":owner,
           "allowed_origins":origins, "embed_policy_enabled":embed,
           "created_at":timestamp(&created), "updated_at":timestamp(&updated)})
}

pub(crate) async fn projects(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let (human, mut tx) = authenticate(&state.pool, &headers).await?;
    let rows = sqlx::query_as::<_, ProjectRow>(
        "SELECT p.id, p.name, p.description, p.owner_id, p.allowed_origins,
                p.embed_policy_enabled,
                to_json(p.created_at) #>> '{}', to_json(p.updated_at) #>> '{}'
         FROM public.projects p
         WHERE p.owner_id = $1 AND p.deleted_at IS NULL
           AND (p.organization_id IS NULL OR EXISTS (
               SELECT 1 FROM public.organization_members m
               WHERE m.organization_id = p.organization_id AND m.user_id = $1))
         ORDER BY p.created_at DESC",
    )
    .bind(human.user_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(|_| ApiError::Internal)?;
    tx.commit().await.map_err(|_| ApiError::Internal)?;
    let projects: Vec<Value> = rows.into_iter().map(project_json).collect();
    Ok(Json(json!({"projects":projects})))
}

pub(crate) async fn sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let (human, mut tx) = authenticate(&state.pool, &headers).await?;
    let rows = sqlx::query_as::<_, (Uuid, String, String, String, String, String)>(
        "SELECT id, to_json(created_at) #>> '{}', to_json(expires_at) #>> '{}',
                CASE WHEN revoked THEN 'revoked'
                     WHEN expires_at <= CURRENT_TIMESTAMP THEN 'expired' ELSE 'active' END,
                COALESCE(ip_address, ''), COALESCE(user_agent, '')
         FROM public.session_tokens WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100",
    )
    .bind(human.user_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(|_| ApiError::Internal)?;
    tx.commit().await.map_err(|_| ApiError::Internal)?;
    let sessions: Vec<Value> = rows.into_iter().map(|(id, created, expires, status, ip, ua)| {
        json!({"id":id,"current":id == human.session_id,"status":status,"created_at":timestamp(&created),
               "expires_at":timestamp(&expires),"ip_address":ip,"user_agent":ua})
    }).collect();
    Ok(Json(json!({"sessions":sessions})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_time_preserves_fraction_and_nonzero_offset() {
        assert_eq!(
            timestamp("2026-06-01T05:00:00.12345+07:00"),
            "2026-06-01T05:00:00.12345+07:00"
        );
        assert_eq!(
            timestamp("2026-06-01T00:00:00.12345+00:00"),
            "2026-06-01T00:00:00.12345Z"
        );
    }
}
