//! Value admission includes leased agents. All three credential types first
//! pass the reader's middleware checks, then rebind to current locked authority.
use axum::http::HeaderMap;
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use super::HIDDEN;
use crate::{
    agent_status::lease_keys_allowed,
    project_access::{ApiKey, Project, ReadScope, Tx},
    session_auth::{Agent, ApiError, Human, Identity, identity},
};

#[derive(Clone, Copy)]
pub(super) enum Operation {
    Collection,
    Item,
    History,
    Write,
}

impl Operation {
    pub fn denied(&self) -> ApiError {
        match self {
            Self::Item => HIDDEN,
            _ => ApiError::Forbidden,
        }
    }

    pub fn not_found(&self) -> ApiError {
        match self {
            Self::Item => HIDDEN,
            _ => ApiError::NotFound,
        }
    }
}

pub(super) enum Agents {
    Allowed,
    Forbidden,
}

pub(super) enum Principal {
    Session(Human),
    Key(ApiKey),
    Agent(Agent, ReadScope),
}

// Locks prevent updates, but cannot stop a credential's clock. Go evaluates
// read authority again for each individual row of a collection.
pub(super) struct Grant {
    pub scope: Option<ReadScope>,
    deadline: Option<OffsetDateTime>,
}

impl Grant {
    pub fn expired(&self) -> bool {
        self.deadline
            .is_some_and(|until| until <= OffsetDateTime::now_utc())
    }
}

fn lease_scope(project_id: Uuid, environment: Option<String>, keys: &[String]) -> ReadScope {
    let scopes = if keys.is_empty() {
        vec!["read".to_owned()]
    } else {
        keys.iter().map(|s| format!("read:{s}")).collect()
    };
    ReadScope {
        project_id,
        environment,
        scopes,
    }
}

impl Principal {
    pub async fn authenticate(
        pool: &PgPool,
        headers: &HeaderMap,
        agents: Agents,
    ) -> Result<Self, ApiError> {
        if let Some(key) = headers.get("x-api-key").filter(|v| !v.is_empty()) {
            return ApiKey::authenticate(pool, key.as_bytes())
                .await
                .map(Self::Key);
        }
        let (identity, tx) = identity(pool, headers).await?;
        tx.commit().await.map_err(|_| ApiError::Storage)?;
        match identity {
            Identity::Human(human) => Ok(Self::Session(human)),
            Identity::Agent(_) if matches!(agents, Agents::Forbidden) => {
                Err(ApiError::AgentForbidden)
            }
            Identity::Agent(agent) => {
                let project = agent.project_id.ok_or(ApiError::Invalid)?;
                if project.is_nil()
                    || agent.user_id.is_nil()
                    || agent.lease_id.is_none_or(|id| id.is_nil())
                    || !Uuid::parse_str(&agent.jti).is_ok_and(|id| !id.is_nil())
                {
                    return Err(ApiError::Invalid);
                }
                let scope = lease_scope(project, agent.environment.clone(), &agent.keys);
                Ok(Self::Agent(agent, scope))
            }
        }
    }

    pub fn actor(&self) -> Uuid {
        match self {
            Self::Session(h) => h.user_id,
            Self::Key(k) => k.user_id,
            Self::Agent(a, _) => a.user_id,
        }
    }

    pub fn scope(&self) -> Option<&ReadScope> {
        match self {
            Self::Session(_) => None,
            Self::Key(key) => Some(&key.scope),
            Self::Agent(_, scope) => Some(scope),
        }
    }

    pub async fn authorize(
        &self,
        tx: &mut Tx,
        project: &Project,
        target: Operation,
    ) -> Result<Grant, ApiError> {
        if matches!(target, Operation::Write | Operation::History)
            && matches!(self, Self::Agent(..))
        {
            return Err(ApiError::AgentForbidden);
        }
        let denied = target.denied();
        // Go wraps a failed authority lookup for a historical value as a
        // policy denial. Collection requests propagate a missing row.
        let missing = match target {
            Operation::History | Operation::Write => denied,
            _ => target.not_found(),
        };
        let (session, key) = match self {
            Self::Session(h) => (Some(h.session_id), None),
            Self::Key(k) => (None, Some(k.id)),
            Self::Agent(agent, _) => {
                let key = sqlx::query_scalar::<_, Uuid>(
                    "SELECT api_key_id FROM public.secret_leases WHERE id=$1",
                )
                .bind(agent.lease_id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|_| denied)?
                .ok_or(missing)?;
                (None, Some(key))
            }
        };
        let locked = project
            .lock_rows(tx, self.actor(), session, key)
            .await
            .map_err(|_| denied)?;
        if !locked {
            // Go loads key authority after waiting. A removed grant is a
            // missing resource on the collection, a hidden item on GET by id.
            if let Some(id) = key
                && !sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT 1 FROM public.api_keys WHERE id=$1)",
                )
                .bind(id)
                .fetch_one(&mut **tx)
                .await
                .map_err(|_| denied)?
            {
                return Err(missing);
            }
            return Err(denied);
        }
        if project.id.is_nil() || key.is_some_and(|id| id.is_nil()) {
            return Err(denied);
        }
        // The shared lock checks membership at viewer level for history.
        // Current values require editor or stronger after any wait.
        if let Some(org) = project.organization {
            let editor=sqlx::query_scalar::<_,bool>(
                "SELECT EXISTS(SELECT 1 FROM public.organization_members
                 WHERE organization_id=$1 AND user_id=$2 AND role IN ('editor','promoter','admin'))"
            ).bind(org).bind(self.actor()).fetch_one(&mut **tx).await.map_err(|_|denied)?;
            if !editor {
                return Err(denied);
            }
        }

        let (kid, public_key) = match self {
            Self::Session(h) => (&h.kid, &h.public_key),
            Self::Agent(a, _) => (&a.kid, &a.public_key),
            Self::Key(k) => {
                let scope = k.current(tx).await.map_err(|_| denied)?;
                let deadline =
                    sqlx::query_scalar("SELECT expires_at FROM public.api_keys WHERE id=$1")
                        .bind(k.id)
                        .fetch_one(&mut **tx)
                        .await
                        .map_err(|_| denied)?;
                return Ok(Grant {
                    scope: Some(scope),
                    deadline,
                });
            }
        };
        let valid = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM public.jwt_keys WHERE kid=$1 AND public_key=$2
                AND status IN ('signing','verifying') AND alg='RS256')",
        )
        .bind(kid)
        .bind(public_key)
        .fetch_one(&mut **tx)
        .await
        .map_err(|_| denied)?;
        if !valid {
            return Err(denied);
        }

        match self {
            Self::Session(h) => {
                let active = sqlx::query_scalar::<_, bool>(
                    "SELECT keepsave_secret.current_session($1,$2,$3,$4)",
                )
                .bind(h.user_id)
                .bind(h.session_id)
                .bind(&h.token_hash)
                .bind(h.expiry)
                .fetch_one(&mut **tx)
                .await
                .map_err(|_| denied)?;
                if !active {
                    return Err(denied);
                }
                Ok(Grant {
                    scope: None,
                    deadline: Some(h.expiry),
                })
            }
            Self::Agent(agent, _) => {
                type LeaseGrant = (String, Vec<String>, Vec<String>, bool, OffsetDateTime);
                let (environment, keys, scopes, valid, until) = sqlx::query_as::<_, LeaseGrant>(
                    "SELECT environment,keys,scopes,valid,valid_until
                     FROM keepsave_secret.lock_agent($1,$2,$3,$4,$5)",
                )
                .bind(agent.user_id)
                .bind(project.id)
                .bind(key)
                .bind(agent.lease_id)
                .bind(&agent.jti)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|_| denied)?
                .ok_or(missing)?;
                if agent.expires <= OffsetDateTime::now_utc().unix_timestamp() {
                    return Err(denied);
                }
                if !valid || !lease_keys_allowed(&scopes, &keys) {
                    return Err(if matches!(target, Operation::Item) {
                        denied
                    } else {
                        ApiError::Internal
                    });
                }
                let expiry =
                    OffsetDateTime::from_unix_timestamp(agent.expires).map_err(|_| denied)?;
                Ok(Grant {
                    scope: Some(lease_scope(project.id, Some(environment), &keys)),
                    deadline: Some(until.min(expiry)),
                })
            }
            Self::Key(_) => Err(denied),
        }
    }
}
