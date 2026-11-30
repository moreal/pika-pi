use std::collections::{HashMap, hash_map::Entry};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, put},
};
use pika_pi_queue::{LeaseKey, Queue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction, types::Json as DbJson};

use crate::{
    ApiError, Central, Reply, check_identifier, check_lease,
    implementation_tasks::{
        attempts::session_role, authenticate_executor, trace as implementation_trace,
    },
    registry::DeviceAccess,
    reviews,
    telemetry::{Span, span_id},
};

fn required_for_hold(output: &Value) -> Option<i64> {
    if output["reason"] != "model_budget_exceeded" {
        return None;
    }
    let value = output["requiredNanoUsd"].as_str()?;
    let amount: i64 = value.parse().ok()?;
    (amount >= 0 && amount.to_string() == value).then_some(amount)
}

pub(crate) fn validate_hold(output: &Value) -> Result<(), ApiError> {
    required_for_hold(output)
        .map(|_| ())
        .ok_or(ApiError::Invalid(
            "blocked attempts require a valid budget quote",
        ))
}

pub(crate) async fn resume_holds<Q: Queue>(pool: &PgPool, queue: &Q) -> Result<(), ApiError> {
    let mut after = String::new();
    let mut available = HashMap::new();
    loop {
        let blocked = queue.blocked(&after, 128).await?;
        if blocked.is_empty() {
            return Ok(());
        }
        for job in blocked {
            after.clone_from(&job.key.job);
            let Some(required) = required_for_hold(&job.output) else {
                continue;
            };
            let remaining = match available.entry(job.project) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => {
                    let remaining = sqlx::query_scalar::<_, Option<i64>>(
                        "SELECT CASE WHEN budget_nano_usd IS NOT NULL THEN
                            GREATEST(-1, budget_nano_usd - COALESCE((
                                SELECT SUM(COALESCE(cost_nano_usd,reserved_nano_usd))
                                FROM pika_model_requests WHERE project = $1
                            ), 0))::bigint END
                         FROM pika_projects WHERE id = $1",
                    )
                    .bind(entry.key())
                    .fetch_optional(pool)
                    .await?
                    .unwrap_or(Some(-1));
                    entry.insert(remaining)
                }
            };
            if remaining.is_none_or(|amount| amount >= required)
                && queue.resume(&job.key).await?
                && let Some(amount) = remaining
            {
                *amount -= required;
            }
        }
    }
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Units {
    pub(super) input: i64,
    pub(super) output: i64,
    pub(super) cache_read: i64,
    pub(super) cache_write: i64,
}

impl Units {
    fn values(self) -> [i64; 4] {
        [self.input, self.output, self.cache_read, self.cache_write]
    }

    fn validate(self) -> Result<(), ApiError> {
        if self
            .values()
            .iter()
            .all(|n| (0..=1_000_000_000).contains(n))
        {
            Ok(())
        } else {
            Err(ApiError::Invalid(
                "token counts and rates must be between zero and one billion",
            ))
        }
    }

    fn cost_at(self, rate: Self) -> i64 {
        self.values()
            .into_iter()
            .zip(rate.values())
            .map(|(count, rate)| count * rate)
            .sum()
    }
}

#[derive(Deserialize)]
struct RateKey {
    provider: String,
    model: String,
    version: String,
}

impl RateKey {
    fn validate(&self) -> Result<(), ApiError> {
        check_identifier(&self.provider)?;
        check_identifier(&self.version)?;
        if !(1..=256).contains(&self.model.len())
            || !self.model.bytes().all(|byte| {
                byte.is_ascii_alphanumeric()
                    || matches!(byte, b'/' | b':' | b'@' | b'-' | b'_' | b'.')
            })
        {
            return Err(ApiError::Invalid("invalid model identifier"));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct Rate {
    #[serde(flatten)]
    key: RateKey,
    #[serde(rename = "nanoUsdPerToken")]
    units: Units,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limit {
    limit_nano_usd: Nullable<i64>,
}

#[derive(Deserialize)]
struct Reservation {
    run: String,
    #[serde(flatten)]
    terms: Terms,
}

#[derive(Deserialize)]
struct Terms {
    #[serde(flatten)]
    rate: RateKey,
    estimate: Units,
}

impl Terms {
    fn validate(&self) -> Result<(), ApiError> {
        self.rate.validate()?;
        self.estimate.validate()
    }
}

#[derive(Deserialize)]
struct DeviceReservation {
    key: LeaseKey,
    run: Option<String>,
    #[serde(flatten)]
    terms: Terms,
}

#[derive(Serialize)]
pub(super) struct LeaseOwner {
    key: LeaseKey,
    credential_digest: String,
}

impl LeaseOwner {
    pub(super) fn new(key: LeaseKey, credential: &[u8; 32]) -> Self {
        Self {
            key,
            credential_digest: hex::encode(credential),
        }
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(untagged)]
enum RequestOwner<'a> {
    Device(&'a LeaseOwner),
    Executor(&'a ExecutorOwner<'a>),
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ExecutorOwner<'a> {
    ProjectExecutor {
        executor_id: &'a str,
        local_instance: &'a str,
        local_request_id: &'a str,
        task_id: &'a str,
        credential_digest: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<&'a str>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecutorScope {
    executor_id: String,
    local_instance: String,
    local_request_id: String,
    session_id: Option<String>,
}

#[derive(Deserialize)]
struct ExecutorReservation {
    #[serde(flatten)]
    scope: ExecutorScope,
    #[serde(flatten)]
    terms: Terms,
}

#[derive(Deserialize)]
struct ExecutorSettlement {
    #[serde(flatten)]
    scope: ExecutorScope,
    usage: Nullable<Units>,
    telemetry: Option<Value>,
}

#[derive(Deserialize)]
struct Settlement {
    usage: Nullable<Units>,
}

#[derive(Deserialize)]
struct DeviceSettlement {
    key: LeaseKey,
    usage: Nullable<Units>,
    telemetry: Option<Value>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ModelCallOutcome {
    Succeeded,
    Failed,
    Cancelled,
}

impl ModelCallOutcome {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ModelCallTiming {
    pub(super) started_at_ms: f64,
    pub(super) duration_ms: f64,
    pub(super) outcome: ModelCallOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) first_output_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) last_output_ms: Option<f64>,
}

impl ModelCallTiming {
    fn parse(value: Value) -> Option<Self> {
        let timing: Self = serde_json::from_value(value).ok()?;
        ((1.0..10_000_000_000_000.0).contains(&timing.started_at_ms)
            && (0.0..=3_600_000.0).contains(&timing.duration_ms)
            && timing.started_at_ms + timing.duration_ms < 10_000_000_000_000.0
            && timing
                .first_output_ms
                .is_none_or(|first| (0.0..=timing.duration_ms).contains(&first))
            && timing.last_output_ms.is_none_or(|last| {
                last <= timing.duration_ms
                    && timing.first_output_ms.is_some_and(|first| last > first)
            }))
        .then_some(timing)
    }
}

pub(super) struct ModelCall {
    pub(super) request_id: String,
    pub(super) run: String,
    pub(super) provider: String,
    pub(super) model: String,
    pub(super) usage: Option<Units>,
    pub(super) timing: ModelCallTiming,
}

impl ModelCall {
    pub(super) fn span(
        &self,
        project: &str,
        trace: &str,
        parent: &str,
        context: &[(&str, &str)],
    ) -> Value {
        let id = span_id(
            trace,
            &format!("model-call:{project}:{}:{}", self.run, self.request_id),
            0,
        );
        let mut tags = context.to_vec();
        tags.extend([
            ("pika.run.id", self.run.as_str()),
            ("pika.model.request.id", self.request_id.as_str()),
            ("gen_ai.operation.name", "chat"),
            ("gen_ai.provider.name", self.provider.as_str()),
            ("gen_ai.request.model", self.model.as_str()),
        ]);
        let start = self.timing.started_at_ms;
        let mut span = Span {
            trace,
            id: &id,
            parent: Some(parent),
            name: "gen_ai.chat",
            start,
            end: start + self.timing.duration_ms,
            outcome: self.timing.outcome.as_str(),
        }
        .encode(&tags);
        span["kind"] = json!(3);
        let attributes = span["attributes"]
            .as_array_mut()
            .expect("encoded span has attributes");
        if let Some(usage) = self.usage {
            attributes.extend(
                [
                    (
                        "gen_ai.usage.input_tokens",
                        usage.input + usage.cache_read + usage.cache_write,
                    ),
                    ("gen_ai.usage.output_tokens", usage.output),
                    ("gen_ai.usage.cache_read.input_tokens", usage.cache_read),
                    ("gen_ai.usage.cache_write.input_tokens", usage.cache_write),
                ]
                .map(|(key, value)| json!({"key":key,"value":{"intValue":value.to_string()}})),
            );
        }
        if let Some(first) = self.timing.first_output_ms {
            attributes.push(json!({
                "key":"pika.model.time_to_first_output","value":{"doubleValue":first / 1_000.0}
            }));
            if let (Some(last), Some(usage)) = (self.timing.last_output_ms, self.usage) {
                let rate = usage.output as f64 * 1_000.0 / (last - first);
                if last > first && rate.is_finite() {
                    attributes.push(json!({
                        "key":"pika.model.output_tokens_per_second","value":{"doubleValue":rate}
                    }));
                }
            }
        }
        span
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Nullable<T> {
    Known(T),
    Null,
}

impl<T> Nullable<T> {
    fn value(self) -> Option<T> {
        match self {
            Self::Known(value) => Some(value),
            Self::Null => None,
        }
    }
}

#[derive(Deserialize)]
struct Scope {
    run: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RateCatalogQuery {
    q: Option<String>,
    after: Option<String>,
    provider: Option<String>,
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/admin/model-rates",
            get(list_rates::<Q>).put(put_rate::<Q>),
        )
        .route(
            "/v1/projects/{project}/budget",
            get(summary::<Q>).put(put_limit::<Q>),
        )
        .route(
            "/v1/projects/{project}/model-rate-options",
            get(list_rate_options::<Q>),
        )
        .route(
            "/v1/projects/{project}/model-requests/{id}/reservation",
            put(reserve::<Q>),
        )
        .route(
            "/v1/projects/{project}/model-requests/{id}/settlement",
            put(settle::<Q>),
        )
        .route(
            "/v1/devices/{device}/projects/{project}/model-requests/{id}/reservation",
            put(device_reserve::<Q>),
        )
        .route(
            "/v1/devices/{device}/projects/{project}/model-requests/{id}/settlement",
            put(device_settle::<Q>),
        )
        .route(
            "/v1/project-executor/{project}/model-requests/{id}/reservation",
            put(executor_reserve::<Q>),
        )
        .route(
            "/v1/project-executor/{project}/model-requests/{id}/settlement",
            put(executor_settle::<Q>),
        )
}

async fn list_rates<Q>(
    State(central): State<Central<Q>>,
    Query(query): Query<RateCatalogQuery>,
    headers: HeaderMap,
) -> Reply {
    central.require_model_manager(&headers)?;
    rate_catalog(central.reviews.pool(), query, true).await
}

async fn list_rate_options<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    Query(query): Query<RateCatalogQuery>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let pool = central.reviews.pool();
    crate::workspace::require_project(pool, &project).await?;
    rate_catalog(pool, query, false).await
}

async fn rate_catalog(pool: &PgPool, query: RateCatalogQuery, include_prices: bool) -> Reply {
    let provider = query.provider.as_deref();
    if let Some(provider) = provider {
        check_identifier(provider)?;
    }
    let search = query.q.as_deref().map(str::trim).unwrap_or_default();
    if search.chars().count() > 200 || search.chars().any(char::is_control) {
        return Err(ApiError::Invalid(
            "model rate search must contain at most 200 characters",
        ));
    }
    let after = query
        .after
        .as_deref()
        .map(|encoded| {
            let key: RateKey = serde_json::from_str(encoded)
                .map_err(|_| ApiError::Invalid("invalid model rate cursor"))?;
            key.validate()?;
            if provider.is_some_and(|provider| provider != key.provider) {
                return Err(ApiError::Invalid("model rate cursor does not match the provider"));
            }
            Ok::<_, ApiError>(key)
        })
        .transpose()?;
    let mut rates = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('provider', provider, 'model', model, 'version', version)
                || CASE WHEN $6::boolean THEN jsonb_build_object('nanoUsdPerToken', rates) ELSE '{}'::jsonb END
         FROM pika_model_rates
         WHERE ($1::text IS NULL OR (provider, model, version) > ($1, $2::text, $3::text))
           AND ($4='' OR strpos(lower(provider || ' ' || model || ' ' || version), lower($4))>0)
           AND ($5::text IS NULL OR provider=$5)
         ORDER BY provider, model, version LIMIT 51",
    )
    .bind(after.as_ref().map(|key| key.provider.as_str()))
    .bind(after.as_ref().map(|key| key.model.as_str()))
    .bind(after.as_ref().map(|key| key.version.as_str()))
    .bind(search)
    .bind(provider)
    .bind(include_prices)
    .fetch_all(pool)
    .await?;
    let next = if rates.len() > 50 {
        rates.pop();
        rates.last().map(|item| {
            json!({
                "provider": item.0["provider"],
                "model": item.0["model"],
                "version": item.0["version"],
            })
        })
    } else {
        None
    };
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "rates": rates.into_iter().map(|item| item.0).collect::<Vec<_>>(),
            "nextCursor": next,
        })),
    )
        .into_response())
}

async fn put_rate<Q>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Json(body): Json<Rate>,
) -> Reply {
    central.require_model_manager(&headers)?;
    body.key.validate()?;
    body.units.validate()?;
    let rate = sqlx::query_scalar::<_, bool>(
        "INSERT INTO pika_model_rates (provider,model,version,rates) VALUES ($1,$2,$3,$4)
         ON CONFLICT (provider,model,version) DO UPDATE SET rates = pika_model_rates.rates
         RETURNING rates = $4",
    )
    .bind(body.key.provider)
    .bind(body.key.model)
    .bind(body.key.version)
    .bind(DbJson(body.units))
    .fetch_one(central.reviews.pool())
    .await?;
    unchanged_or_conflict(rate)
}

fn unchanged_or_conflict(identical: bool) -> Reply {
    if identical {
        Ok(StatusCode::NO_CONTENT.into_response())
    } else {
        Err(ApiError::Conflict)
    }
}

async fn put_limit<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Limit>,
) -> Reply {
    central.require_model_manager(&headers)?;
    check_identifier(&project)?;
    let limit = body.limit_nano_usd.value();
    if limit.is_some_and(|n| n < 0) {
        return Err(ApiError::Invalid("budget must be nonnegative"));
    }
    let found = sqlx::query("UPDATE pika_projects SET budget_nano_usd = $2 WHERE id = $1")
        .bind(project)
        .bind(limit)
        .execute(central.reviews.pool())
        .await?
        .rows_affected()
        == 1;
    if !found {
        return Err(ApiError::NotFound);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn lock_project(
    pool: &PgPool,
    project: &str,
) -> Result<Transaction<'static, Postgres>, ApiError> {
    let mut tx = pool.begin().await?;
    lock_project_in(&mut tx, project).await?;
    Ok(tx)
}

async fn lock_project_in(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
) -> Result<(), ApiError> {
    check_identifier(project)?;
    sqlx::query_scalar::<_, String>("SELECT id FROM pika_projects WHERE id = $1 FOR UPDATE")
        .bind(project)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(())
}

async fn reserve<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Reservation>,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&id)?;
    check_identifier(&body.run)?;
    body.terms.validate()?;
    let mut tx = lock_project(central.reviews.pool(), &project).await?;
    reserve_locked(&mut tx, &project, &id, &body.run, body.terms, None).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn lease_owner<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    device: &str,
    project: &str,
    key: LeaseKey,
) -> Result<(DeviceAccess, LeaseOwner), ApiError> {
    check_lease(device, &key)?;
    let digest = central.device_token(headers)?;
    let access = central.registry.authorize(device, &digest).await?;
    if !access
        .grant
        .projects
        .iter()
        .any(|allowed| allowed == project)
    {
        return Err(ApiError::Unauthorized);
    }
    Ok((access, LeaseOwner::new(key, &digest)))
}

async fn device_reserve<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((device, project, id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<DeviceReservation>,
) -> Reply {
    let (access, owner) = lease_owner(&central, &headers, &device, &project, body.key).await?;
    check_identifier(&id)?;
    body.terms.validate()?;
    if let Some(run) = &body.run {
        check_identifier(run)?;
    }
    let mut tx = lock_project(central.reviews.pool(), &project).await?;
    let run = if owner.key.job.starts_with(reviews::CHILD_PREFIX) {
        reviews::review_job_run(&mut tx, &project, &owner.key.job)
            .await?
            .ok_or(ApiError::Unauthorized)?
    } else if owner
        .key
        .job
        .starts_with(crate::implementation_tasks::group_plan::JOB_PREFIX)
    {
        crate::implementation_tasks::group_plan::job_run(&mut tx, &project, &owner.key.job)
            .await?
            .ok_or(ApiError::Unauthorized)?
    } else {
        owner.key.job.clone()
    };
    if body.run.as_ref().is_some_and(|requested| requested != &run) {
        return Err(ApiError::Unauthorized);
    }
    let lease = central
        .queue
        .lock_live_lease(&owner.key)
        .await?
        .ok_or(ApiError::Conflict)?;
    if lease.project != project || !access.grant.profiles.contains(&lease.profile) {
        return Err(ApiError::Unauthorized);
    }
    reserve_locked(
        &mut tx,
        &project,
        &id,
        &run,
        body.terms,
        Some(RequestOwner::Device(&owner)),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

impl ExecutorScope {
    async fn authorize<Q>(
        &self,
        central: &Central<Q>,
        project: &str,
        headers: &HeaderMap,
    ) -> Result<[u8; 32], ApiError> {
        let authentication = authenticate_executor(
            central,
            project,
            &self.executor_id,
            &self.local_instance,
            headers,
            false,
        )
        .await?;
        let valid_local_request =
            self.local_request_id
                .strip_prefix("central-")
                .is_some_and(|key| {
                    key.len() == 32
                        && key
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                });
        if !valid_local_request {
            return Err(ApiError::Invalid("invalid local implementation request ID"));
        }
        if self
            .session_id
            .as_deref()
            .is_some_and(|session| session_role(&self.local_request_id, session).is_none())
        {
            return Err(ApiError::Invalid("invalid implementation model session ID"));
        }
        Ok(*authentication.billing_owner())
    }

    async fn lock_task(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        project: &str,
    ) -> Result<(String, bool), ApiError> {
        let mut tasks = sqlx::query_as::<_, (String, bool)>(
            "SELECT id, dispatched AND execution_slot AND NOT cancel_requested
                        AND state IN ('queued','running','waiting')
             FROM pika_implementation_tasks
             WHERE project=$1 AND executor_id=$2 AND local_request->>'requestId'=$3
             LIMIT 2 FOR UPDATE",
        )
        .bind(project)
        .bind(&self.executor_id)
        .bind(&self.local_request_id)
        .fetch_all(&mut **tx)
        .await?;
        match tasks.len() {
            0 => Err(ApiError::NotFound),
            1 => Ok(tasks.pop().expect("one implementation task")),
            _ => Err(ApiError::Conflict),
        }
    }

    fn owner<'a>(&'a self, task_id: &'a str, billing_owner: &[u8; 32]) -> ExecutorOwner<'a> {
        ExecutorOwner::ProjectExecutor {
            executor_id: &self.executor_id,
            local_instance: &self.local_instance,
            local_request_id: &self.local_request_id,
            task_id,
            credential_digest: hex::encode(billing_owner),
            session_id: self.session_id.as_deref(),
        }
    }
}

async fn executor_reserve<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<ExecutorReservation>,
) -> Reply {
    let billing_owner = body.scope.authorize(&central, &project, &headers).await?;
    check_identifier(&id)?;
    body.terms.validate()?;
    let mut tx = central.reviews.pool().begin().await?;
    let (task_id, live) = body.scope.lock_task(&mut tx, &project).await?;
    if !live {
        return Err(ApiError::Conflict);
    }
    lock_project_in(&mut tx, &project).await?;
    let owner = body.scope.owner(&task_id, &billing_owner);
    reserve_locked(
        &mut tx,
        &project,
        &id,
        &task_id,
        body.terms,
        Some(RequestOwner::Executor(&owner)),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn reserve_locked(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    id: &str,
    run: &str,
    terms: Terms,
    owner: Option<RequestOwner<'_>>,
) -> Result<(), ApiError> {
    let RateKey {
        provider,
        model,
        version,
    } = terms.rate;
    let same = sqlx::query_scalar::<_, bool>(
        "SELECT (run,provider,model,version,estimate) = ($3,$4,$5,$6,$7)
            AND lease_owner IS NOT DISTINCT FROM $8
         FROM pika_model_requests WHERE project = $1 AND id = $2",
    )
    .bind(project)
    .bind(id)
    .bind(run)
    .bind(&provider)
    .bind(&model)
    .bind(&version)
    .bind(DbJson(terms.estimate))
    .bind(owner.map(DbJson))
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(same) = same {
        return if same {
            Ok(())
        } else {
            Err(ApiError::Conflict)
        };
    }
    let DbJson(rate) = sqlx::query_scalar::<_, DbJson<Units>>(
        "SELECT rates FROM pika_model_rates WHERE (provider,model,version) = ($1,$2,$3)",
    )
    .bind(&provider)
    .bind(&model)
    .bind(&version)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(ApiError::ModelRateMissing)?;
    let amount = terms.estimate.cost_at(rate);
    let allowed = sqlx::query_scalar::<_, bool>(
        "SELECT budget_nano_usd IS NULL OR budget_nano_usd >= $2::bigint + (
            SELECT COALESCE(sum(COALESCE(cost_nano_usd,reserved_nano_usd)),0)
            FROM pika_model_requests WHERE project = $1
         ) FROM pika_projects WHERE id = $1",
    )
    .bind(project)
    .bind(amount)
    .fetch_one(&mut **tx)
    .await?;
    if !allowed {
        return Err(ApiError::BudgetExceeded(amount));
    }
    sqlx::query(
        "INSERT INTO pika_model_requests (project,id,run,provider,model,version,estimate,reserved_nano_usd,lease_owner)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    ).bind(project).bind(id).bind(run).bind(provider).bind(model).bind(version).bind(DbJson(terms.estimate)).bind(amount)
        .bind(owner.map(DbJson)).execute(&mut **tx).await?;
    Ok(())
}

async fn settle<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Settlement>,
) -> Reply {
    central.admin(&headers)?;
    settle_request(
        lock_project(central.reviews.pool(), &project).await?,
        &project,
        &id,
        body.usage.value(),
        None,
        None,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn device_settle<Q>(
    State(central): State<Central<Q>>,
    Path((device, project, id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<DeviceSettlement>,
) -> Reply {
    let (_access, owner) = lease_owner(&central, &headers, &device, &project, body.key).await?;
    let call = settle_request(
        lock_project(central.reviews.pool(), &project).await?,
        &project,
        &id,
        body.usage.value(),
        Some(RequestOwner::Device(&owner)),
        body.telemetry.and_then(ModelCallTiming::parse),
    )
    .await?;
    if let Some(call) = call {
        if owner
            .key
            .job
            .starts_with(crate::implementation_tasks::group_plan::JOB_PREFIX)
        {
            crate::implementation_tasks::group_plan::export_model_call(
                &central, project, call, owner.key,
            );
        } else {
            central.reviews.export_model_call(project, call, owner.key);
        }
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn executor_settle<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<ExecutorSettlement>,
) -> Reply {
    let billing_owner = body.scope.authorize(&central, &project, &headers).await?;
    let mut tx = central.reviews.pool().begin().await?;
    let (task_id, _) = body.scope.lock_task(&mut tx, &project).await?;
    lock_project_in(&mut tx, &project).await?;
    let owner = body.scope.owner(&task_id, &billing_owner);
    let call = settle_request(
        tx,
        &project,
        &id,
        body.usage.value(),
        Some(RequestOwner::Executor(&owner)),
        body.telemetry.and_then(ModelCallTiming::parse),
    )
    .await?;
    if let Some(call) = call
        && let Some(session) = body.scope.session_id
        && let Some(role) = session_role(&body.scope.local_request_id, &session)
    {
        let role = role.to_owned();
        implementation_trace::export_model_call(&central, project, call, session, role);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn settle_request(
    mut tx: Transaction<'static, Postgres>,
    project: &str,
    id: &str,
    reported: Option<Units>,
    owner: Option<RequestOwner<'_>>,
    timing: Option<ModelCallTiming>,
) -> Result<Option<ModelCall>, ApiError> {
    check_identifier(id)?;
    if let Some(usage) = reported {
        usage.validate()?;
    }
    let (prior, DbJson(rate), run, provider, model, observed) = sqlx::query_as::<_, (
        Option<DbJson<Units>>, DbJson<Units>, String, String, String, bool,
    )>(
        "SELECT usage, rates, run, provider, model, trace_observation IS NOT NULL FROM pika_model_requests
         JOIN pika_model_rates USING (provider,model,version) WHERE project = $1 AND id = $2
           AND ($3::jsonb IS NULL OR lease_owner = $3)",
    )
    .bind(project)
    .bind(id)
    .bind(owner.map(DbJson))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    let timing = timing.filter(|_| !observed);
    if let Some(DbJson(prior)) = prior {
        if reported != Some(prior) {
            return Err(ApiError::Conflict);
        }
        if timing.is_none() {
            return Ok(None);
        }
    }
    sqlx::query(
        "UPDATE pika_model_requests SET reported = true, usage = $3, cost_nano_usd = $4,
         trace_observation = COALESCE(trace_observation, $5)
         WHERE project = $1 AND id = $2",
    )
    .bind(project)
    .bind(id)
    .bind(reported.map(DbJson))
    .bind(reported.map(|usage| usage.cost_at(rate)))
    .bind(timing.as_ref().map(DbJson))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(timing.map(|timing| ModelCall {
        request_id: id.to_owned(),
        run,
        provider,
        model,
        usage: reported,
        timing,
    }))
}

async fn summary<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Query(scope): Query<Scope>,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    if let Some(run) = &scope.run {
        check_identifier(run)?;
    }
    let summary = sqlx::query_scalar::<_, DbJson<Value>>(include_str!("budget_summary.sql"))
        .bind(project)
        .bind(scope.run)
        .fetch_optional(central.reviews.pool())
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(Json(summary.0).into_response())
}
