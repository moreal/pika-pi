use std::collections::{BTreeMap, BTreeSet};

use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{PgExecutor, Postgres, Transaction};
use subtle::ConstantTimeEq;

use super::reviewer_assignment_id;
use crate::{
    ApiError, Central, Reply, StartupError, bearer, check_identifier, digest, model_check,
    workspace::require_project,
};

pub(crate) async fn presence<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let pool = central.reviews.pool();
    crate::workspace::require_project(pool, &project).await?;
    let configured = central.implementation_executors.0.get(&project);
    let active = sqlx::query_as::<_, (Option<i64>, bool, Option<sqlx::types::Json<serde_json::Value>>)>(
        "WITH active_grant AS (
            SELECT $1::text AS project,$2::text AS executor_id,$3::bytea AS credential_digest WHERE $2 IS NOT NULL
            UNION ALL
            SELECT project,executor_id,credential_digest FROM pika_implementation_executor_grants WHERE project=$1 AND $2 IS NULL
         )
         SELECT (extract(epoch FROM binding.last_poll_at)*1000)::bigint,
                COALESCE(binding.last_poll_at > clock_timestamp()-interval '120 seconds',false),
                CASE WHEN checkup.project IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
                    'outcome',checkup.outcome,'reason',checkup.reason,
                    'checkedAtMs',(extract(epoch FROM checkup.checked_at)*1000)::bigint)) END
         FROM active_grant
         LEFT JOIN pika_implementation_executor_bindings binding USING (project,executor_id)
         LEFT JOIN pika_implementation_executor_model_checks checkup
            ON (checkup.project,checkup.executor_id,checkup.credential_digest)=
               (active_grant.project,active_grant.executor_id,active_grant.credential_digest)",
    ).bind(&project).bind(configured.map(|executor| executor.id.as_str()))
        .bind(configured.map(|executor| executor.credential.as_slice())).fetch_optional(pool).await?;
    let (state, last_poll, model_check) = match active {
        None => ("unconfigured", None, None),
        Some((None, _, check)) => ("awaiting_connection", None, check),
        Some((poll, true, check)) => ("online", poll, check),
        Some((poll, false, check)) => ("stale", poll, check),
    };
    let mut result = json!({"state":state,"lastPollAtMs":last_poll});
    if let Some(sqlx::types::Json(check)) = model_check {
        result["modelCheck"] = check;
    }
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(result)).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelCheckReport {
    executor_id: String,
    outcome: model_check::Outcome,
    reason: Option<model_check::Reason>,
}

pub(crate) async fn report_model_check<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(report): Json<ModelCheckReport>,
) -> Reply {
    check_identifier(&project)?;
    check_identifier(&report.executor_id)?;
    let mut tx = central.reviews.pool().begin().await?;
    let authentication = central
        .implementation_executors
        .authorize(&mut *tx, &project, &report.executor_id, &headers)
        .await?;
    let credential = authentication.credential_digest();
    let (outcome, reason) = report.outcome.report(report.reason)?;
    let changed = sqlx::query(
        "INSERT INTO pika_implementation_executor_model_checks(project,executor_id,credential_digest,outcome,reason,checked_at)
         SELECT id,$2,$3,$4,$5,clock_timestamp() FROM pika_projects WHERE id=$1
         ON CONFLICT(project) DO UPDATE SET executor_id=EXCLUDED.executor_id,
             credential_digest=EXCLUDED.credential_digest,outcome=EXCLUDED.outcome,reason=EXCLUDED.reason,checked_at=EXCLUDED.checked_at",
    ).bind(project).bind(report.executor_id).bind(credential.as_slice()).bind(outcome).bind(reason).execute(&mut *tx).await?;
    if changed.rows_affected() == 0 {
        return Err(ApiError::NotFound);
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Clone, Default)]
pub(crate) struct Executors(BTreeMap<String, Executor>);

pub(crate) enum ExecutorAuthentication {
    File {
        credential: [u8; 32],
    },
    Workspace {
        credential: [u8; 32],
        billing_owner: [u8; 32],
        version: i32,
    },
}

impl ExecutorAuthentication {
    pub(super) fn credential_digest(&self) -> &[u8; 32] {
        match self {
            Self::File { credential } | Self::Workspace { credential, .. } => credential,
        }
    }

    pub(crate) fn billing_owner(&self) -> &[u8; 32] {
        match self {
            Self::File { credential } => credential,
            Self::Workspace { billing_owner, .. } => billing_owner,
        }
    }

    pub(super) async fn lock_poll_grant(
        &self,
        db: &mut Transaction<'_, Postgres>,
        project: &str,
        id: &str,
    ) -> Result<(), ApiError> {
        let Self::Workspace { version, .. } = self else {
            return Ok(());
        };
        sqlx::query_scalar::<_, i32>(
            "SELECT version FROM pika_implementation_executor_grants
             WHERE project=$1 AND executor_id=$2 AND version=$3 FOR SHARE",
        )
        .bind(project)
        .bind(id)
        .bind(version)
        .fetch_optional(&mut **db)
        .await?
        .ok_or(ApiError::Unauthorized)?;
        Ok(())
    }
}

#[derive(Clone)]
struct Executor {
    id: String,
    credential: [u8; 32],
    remote_review_workflows: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfiguredExecutor {
    executor_id: String,
    token: String,
    #[serde(default)]
    remote_review_workflows: BTreeSet<String>,
}

impl Executors {
    pub(crate) fn contains(&self, credential: &[u8; 32]) -> bool {
        self.0
            .values()
            .any(|entry| bool::from(entry.credential.ct_eq(credential)))
    }
    pub(crate) fn parse<Q>(config: &str, central: &Central<Q>) -> Result<Self, StartupError> {
        let records: BTreeMap<String, ConfiguredExecutor> = serde_json::from_str(config)?;
        let mut executors = BTreeMap::<String, Executor>::new();
        for (project, record) in records {
            if check_identifier(&project).is_err() || check_identifier(&record.executor_id).is_err()
            {
                return Err("Invalid implementation executor project or executor ID".into());
            }
            let credential =
                digest(&record.token).ok_or("Invalid implementation executor token")?;
            if !record
                .remote_review_workflows
                .iter()
                .all(|name| reviewer_assignment_id(name))
            {
                return Err("Invalid implementation executor remote review workflow name".into());
            }
            if central.privileged(&credential)
                || executors
                    .values()
                    .any(|other| bool::from(other.credential.ct_eq(&credential)))
            {
                return Err("Implementation executor tokens must be unique and distinct from workspace tokens".into());
            }
            executors.insert(
                project,
                Executor {
                    id: record.executor_id,
                    credential,
                    remote_review_workflows: record.remote_review_workflows,
                },
            );
        }
        Ok(Self(executors))
    }

    pub(crate) async fn id(
        &self,
        db: impl PgExecutor<'_>,
        project: &str,
    ) -> Result<Option<String>, ApiError> {
        if let Some(executor) = self.0.get(project) {
            return Ok(Some(executor.id.clone()));
        }
        Ok(sqlx::query_scalar(
            "SELECT executor_id FROM pika_implementation_executor_grants WHERE project=$1",
        )
        .bind(project)
        .fetch_optional(db)
        .await?)
    }

    pub(super) async fn model_check_blocks_task(
        &self,
        db: &sqlx::PgPool,
        project: &str,
        task: &str,
    ) -> Result<bool, ApiError> {
        let configured = self.0.get(project);
        Ok(sqlx::query_scalar(
            "SELECT COALESCE(pika_executor_model_check_blocks_dispatch(task.project, task.executor_id,
                CASE WHEN $3::text IS NOT NULL AND task.executor_id=$3 THEN $4::bytea
                     WHEN $3 IS NULL THEN grant_row.credential_digest END),false)
             FROM pika_implementation_tasks task
             LEFT JOIN pika_implementation_executor_grants grant_row USING (project,executor_id)
             WHERE task.project=$1 AND task.id=$2",
        )
        .bind(project)
        .bind(task)
        .bind(configured.map(|executor| executor.id.as_str()))
        .bind(configured.map(|executor| executor.credential.as_slice()))
        .fetch_optional(db)
        .await?
        .unwrap_or(false))
    }

    pub(super) fn permits_remote_review(&self, project: &str, workflow: &str) -> bool {
        self.0
            .get(project)
            .is_some_and(|executor| executor.remote_review_workflows.contains(workflow))
    }

    pub(crate) async fn authorize(
        &self,
        db: impl PgExecutor<'_>,
        project: &str,
        id: &str,
        headers: &HeaderMap,
    ) -> Result<ExecutorAuthentication, ApiError> {
        if let Some(executor) = self.0.get(project) {
            let credential = bearer(headers)?;
            return if executor.id == id && bool::from(executor.credential.ct_eq(&credential)) {
                Ok(ExecutorAuthentication::File { credential })
            } else {
                Err(ApiError::Unauthorized)
            };
        }
        let credential = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .and_then(unprefixed_digest)
            .map(grant_digest)
            .ok_or(ApiError::Unauthorized)?;
        let (stored, billing_owner, version) = sqlx::query_as::<_, (Vec<u8>, Vec<u8>, i32)>(
            "SELECT credential_digest, COALESCE(billing_owner_digest, credential_digest), version
             FROM pika_implementation_executor_grants
             WHERE project=$1 AND executor_id=$2 FOR SHARE",
        )
        .bind(project)
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or(ApiError::Unauthorized)?;
        if !bool::from(stored.as_slice().ct_eq(&credential)) {
            return Err(ApiError::Unauthorized);
        }
        Ok(ExecutorAuthentication::Workspace {
            credential,
            billing_owner: billing_owner.try_into().map_err(|_| ApiError::Storage)?,
            version,
        })
    }
}

const TOKEN_PREFIX: &str = "pxe_";

fn unprefixed_digest(token: &str) -> Option<[u8; 32]> {
    digest(token.strip_prefix(TOKEN_PREFIX)?)
}

fn grant_digest(unprefixed: [u8; 32]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(TOKEN_PREFIX);
    hash.update(unprefixed);
    hash.finalize().into()
}

fn new_credential<Q>(central: &Central<Q>, token: &str) -> Result<[u8; 32], ApiError> {
    let unprefixed =
        unprefixed_digest(token).ok_or(ApiError::Invalid("invalid workspace executor token"))?;
    if central.privileged(&unprefixed) {
        return Err(ApiError::Invalid(
            "workspace executor token must differ from privileged tokens",
        ));
    }
    Ok(grant_digest(unprefixed))
}

async fn reserve_token(
    tx: &mut Transaction<'_, Postgres>,
    credential: &[u8; 32],
) -> Result<(), ApiError> {
    if sqlx::query(
        "INSERT INTO pika_implementation_executor_issued_tokens (digest)
         VALUES ($1) ON CONFLICT DO NOTHING",
    )
    .bind(credential.as_slice())
    .execute(&mut **tx)
    .await?
    .rows_affected()
        != 1
    {
        return Err(ApiError::Conflict);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RegisterGrant {
    executor_id: String,
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReplacementToken {
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GrantStatus {
    executor_id: String,
    version: i32,
    can_replace_token: bool,
}

pub(crate) async fn grant_status<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let grant = if central.implementation_executors.0.contains_key(&project) {
        None
    } else {
        sqlx::query_as::<_, (String, i32)>(
            "SELECT executor_id, version FROM pika_implementation_executor_grants WHERE project=$1",
        )
        .bind(&project)
        .fetch_optional(pool)
        .await?
        .map(|(executor_id, version)| GrantStatus {
            executor_id,
            version,
            can_replace_token: true,
        })
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(grant)).into_response())
}

pub(crate) async fn register_grant<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(input): Json<RegisterGrant>,
) -> Reply {
    central.require_device_grant_manager(&headers)?;
    check_identifier(&project)?;
    check_identifier(&input.executor_id)?;
    let credential = new_credential(&central, &input.token)?;
    if central.implementation_executors.0.contains_key(&project) {
        return Err(ApiError::Conflict);
    }
    let mut tx = central.reviews.pool().begin().await?;
    sqlx::query_scalar::<_, String>("SELECT id FROM pika_projects WHERE id=$1 FOR NO KEY UPDATE")
        .bind(&project)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ApiError::NotFound)?;
    let existing = sqlx::query_as::<_, (String, Vec<u8>)>(
        "SELECT executor_id, credential_digest FROM pika_implementation_executor_grants WHERE project=$1",
    )
    .bind(&project)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some((id, stored)) = existing {
        if id == input.executor_id && bool::from(stored.as_slice().ct_eq(&credential)) {
            return Ok(StatusCode::NO_CONTENT.into_response());
        }
        return Err(ApiError::Conflict);
    }
    reserve_token(&mut tx, &credential).await?;
    sqlx::query(
        "INSERT INTO pika_implementation_executor_grants (project, executor_id, credential_digest)
         VALUES ($1, $2, $3)",
    )
    .bind(project)
    .bind(input.executor_id)
    .bind(credential.as_slice())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::CREATED.into_response())
}

pub(crate) async fn replace_token<Q>(
    State(central): State<Central<Q>>,
    Path((project, expected_version)): Path<(String, i32)>,
    headers: HeaderMap,
    Json(input): Json<ReplacementToken>,
) -> Reply {
    central.require_device_grant_manager(&headers)?;
    check_identifier(&project)?;
    let replacement_version = expected_version
        .checked_add(1)
        .filter(|version| *version > 1)
        .ok_or(ApiError::Invalid("invalid executor grant version"))?;
    let credential = new_credential(&central, &input.token)?;
    if central.implementation_executors.0.contains_key(&project) {
        return Err(ApiError::Conflict);
    }
    let mut tx = central.reviews.pool().begin().await?;
    let (executor_id, version, stored) = sqlx::query_as::<_, (String, i32, Vec<u8>)>(
        "SELECT executor_id, version, credential_digest
         FROM pika_implementation_executor_grants WHERE project=$1 FOR UPDATE",
    )
    .bind(&project)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    if version == replacement_version && bool::from(stored.as_slice().ct_eq(&credential)) {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    if version != expected_version {
        return Err(ApiError::Conflict);
    }
    reserve_token(&mut tx, &credential).await?;
    sqlx::query(
        "UPDATE pika_implementation_executor_grants g SET
             billing_owner_digest=COALESCE(billing_owner_digest, CASE WHEN EXISTS(
                 SELECT 1 FROM pika_implementation_executor_bindings
                 WHERE project=g.project AND executor_id=g.executor_id
             ) THEN credential_digest END),
             credential_digest=$2, version=$3
         WHERE project=$1",
    )
    .bind(&project)
    .bind(credential.as_slice())
    .bind(replacement_version)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE pika_implementation_executor_bindings SET last_poll_at=NULL
         WHERE project=$1 AND executor_id=$2 AND last_poll_at IS NOT NULL",
    )
    .bind(&project)
    .bind(executor_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
