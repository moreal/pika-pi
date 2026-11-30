mod budget;
mod execution_resources;
mod implementation_tasks;
mod model_check;
mod model_checkpoints;
mod registry;
mod review_snapshots;
mod reviews;
mod runtime_checkpoints;
mod telemetry;
mod workspace;
mod workspace_auth;
mod workspace_ui;
mod workspace_task_updates;

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{HeaderMap, StatusCode, header::AUTHORIZATION},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use pika_pi_domain::trace_viewer::TraceViewer;
use pika_pi_queue::{
    Claim, CleanupConfirmation, Completion, ExecutionResources, Job, Lease, LeaseKey, PgQueue,
    Queue, QueueError, valid_capability,
};
use registry::{DeviceGrant, Registry};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

type Reply = Result<Response, ApiError>;
type StartupError = Box<dyn std::error::Error + Send + Sync>;

#[derive(Clone)]
pub struct Central<Q = PgQueue> {
    queue: Q,
    registry: Registry,
    reviews: reviews::Reviews,
    admin: [u8; 32],
    workspace_ui: Option<workspace_ui::WorkspaceUi>,
    trace_viewer: Option<TraceViewer>,
    implementation_executors: implementation_tasks::Executors,
    implementation_concurrency: u16,
    execution_concurrency: u16,
    execution_resource_policy: Option<execution_resources::Policy>,
    task_updates: Arc<workspace_task_updates::IssueTaskUpdates>,
    ttl: Duration,
}

impl Central<PgQueue> {
    pub async fn connect(url: &str, admin: &str, ttl: Duration) -> Result<Self, StartupError> {
        let admin = digest(admin).ok_or("admin token must be 64 hexadecimal characters")?;
        if !(Duration::from_millis(1)..=Duration::from_secs(86_400)).contains(&ttl) {
            return Err("lease duration must be between 1 ms and 24 hours".into());
        }
        let queue = PgQueue::connect(url).await?;
        let registry = Registry::connect(url).await?;
        let reviews = reviews::Reviews::connect(url).await?;
        Ok(Self {
            queue,
            registry,
            reviews,
            admin,
            workspace_ui: None,
            trace_viewer: None,
            implementation_executors: implementation_tasks::Executors::default(),
            implementation_concurrency: 8,
            execution_concurrency: 32,
            execution_resource_policy: None,
            task_updates: Arc::default(),
            ttl,
        })
    }

    pub fn with_workspace_ui(
        mut self,
        path: &std::path::Path,
        token: &str,
    ) -> Result<Self, StartupError> {
        let operator = digest(token).ok_or("operator token must be 64 hexadecimal characters")?;
        if self.privileged(&operator) {
            return Err("operator token must differ from other privileged tokens".into());
        }
        let oidc = self.workspace_ui.as_ref().and_then(|ui| ui.oidc.clone());
        self.workspace_ui = Some(workspace_ui::WorkspaceUi::open(path, Some(operator), oidc)?);
        Ok(self)
    }

    pub fn with_workspace_oidc(
        mut self,
        path: &std::path::Path,
        settings: &str,
        secret: &str,
    ) -> Result<Self, StartupError> {
        let oidc = workspace_auth::WorkspaceAuth::configure(settings, secret)?;
        let operator = self.workspace_ui.as_ref().and_then(|ui| ui.operator);
        self.workspace_ui = Some(workspace_ui::WorkspaceUi::open(path, operator, Some(oidc))?);
        Ok(self)
    }

    pub fn with_telemetry_from_env(mut self) -> Self {
        self.reviews.set_trace_sender(telemetry::from_env());
        self
    }

    pub fn with_trace_viewer(mut self, viewer: Option<TraceViewer>) -> Self {
        self.trace_viewer = viewer;
        self
    }

    pub fn with_review_swarm(mut self, config: &str) -> Result<Self, StartupError> {
        self.reviews.set_swarm(config)?;
        Ok(self)
    }

    pub fn with_implementation_executors(mut self, config: &str) -> Result<Self, StartupError> {
        self.implementation_executors = implementation_tasks::Executors::parse(config, &self)?;
        Ok(self)
    }

    pub fn with_implementation_concurrency(
        mut self,
        concurrency: u16,
    ) -> Result<Self, StartupError> {
        if !(1..=1024).contains(&concurrency) {
            return Err("Implementation concurrency must be between 1 and 1024".into());
        }
        self.implementation_concurrency = concurrency;
        Ok(self)
    }

    pub fn with_execution_concurrency(mut self, concurrency: u16) -> Result<Self, StartupError> {
        if !(1..=1024).contains(&concurrency) {
            return Err("Execution concurrency must be between 1 and 1024".into());
        }
        self.execution_concurrency = concurrency;
        Ok(self)
    }

    pub fn with_execution_resource_policy(mut self, config: &str) -> Result<Self, StartupError> {
        self.execution_resource_policy = Some(execution_resources::Policy::parse(config)?);
        Ok(self)
    }
}

struct ExecutionSlots {
    shared_remaining: i64,
    implementation_remaining: i64,
}

async fn occupied_implementation_slots<'e>(
    db: impl sqlx::PgExecutor<'e>,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT count(*) FROM pika_implementation_tasks WHERE execution_slot")
        .fetch_one(db)
        .await
}

impl<Q: Queue> Central<Q> {
    fn execution_slots(&self, implementations: i64, leases: i64) -> ExecutionSlots {
        ExecutionSlots {
            shared_remaining: (i64::from(self.execution_concurrency) - implementations - leases)
                .max(0),
            implementation_remaining: (i64::from(self.implementation_concurrency) - implementations)
                .max(0),
        }
    }

    async fn live_execution_slots(&self) -> Result<ExecutionSlots, ApiError> {
        let implementations = occupied_implementation_slots(self.reviews.pool()).await?;
        let leases = self.queue.live_occupied_slots().await?;
        Ok(self.execution_slots(implementations, leases.unwrap_or(0)))
    }

    async fn execution_admission(
        &self,
    ) -> Result<
        (
            sqlx::Transaction<'static, sqlx::Postgres>,
            ExecutionSlots,
            Option<ExecutionResources>,
        ),
        ApiError,
    > {
        const EXECUTION_ADMISSION_LOCK: i64 = 24_780_915_617_490_373;
        let mut tx = self.reviews.pool().begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(EXECUTION_ADMISSION_LOCK)
            .execute(&mut *tx)
            .await?;
        let implementations = occupied_implementation_slots(&mut *tx).await?;
        let mut leases = self.queue.occupied_slots().await?;
        let limit = i64::from(self.execution_concurrency);
        if implementations + leases >= limit && leases > 0 && self.queue.reap_expired().await? > 0 {
            leases = self.queue.occupied_slots().await?;
        }
        let resources = if let Some(policy) = &self.execution_resource_policy {
            let executors = execution_resources::executor_usage(&mut tx).await?;
            let devices = self.queue.occupied_resources().await?;
            executors.zip(devices).map(|(executors, devices)| {
                execution_resources::subtract(
                    execution_resources::subtract(policy.limit, executors),
                    devices,
                )
            })
        } else {
            None
        };
        Ok((tx, self.execution_slots(implementations, leases), resources))
    }
}

impl<Q: Queue + Clone + 'static> Central<Q> {
    pub fn router(&self) -> Router {
        Router::new()
            .merge(budget::routes::<Q>())
            .merge(workspace::routes::<Q>())
            .merge(workspace_ui::routes::<Q>())
            .merge(reviews::tasks::routes::<Q>())
            .merge(implementation_tasks::groups::routes::<Q>())
            .merge(implementation_tasks::executor_routes::<Q>())
            .route("/v1/jobs", post(submit::<Q>))
            .route("/v1/jobs/{job}", get(inspect::<Q>))
            .route("/v1/jobs/{job}/events", get(events::<Q>))
            .route("/v1/jobs/{job}/cancel", post(cancel::<Q>))
            .route(
                "/v1/reviews",
                get(reviews::list::<Q>).post(reviews::submit::<Q>),
            )
            .route("/v1/reviews/{id}", get(reviews::get::<Q>))
            .route(
                "/v1/projects/{project}/issues/{issue}/implementations/{id}/input-artifacts/{name}",
                get(implementation_tasks::input_artifact::<Q>),
            )
            .route(
                "/v1/projects/{project}/issues/{issue}/implementations/{id}/retry",
                post(implementation_tasks::retry::<Q>),
            )
            .route(
                "/v1/projects/{project}/issues/{issue}/reviews/{id}/retry",
                post(reviews::retry::<Q>),
            )
            .route(
                "/v1/projects/{project}/review-workflows",
                get(reviews::workflows::<Q>),
            )
            .route(
                "/v1/projects/{project}/review-workflows/{workflow}/coverage",
                get(reviews::workflow_coverage::<Q>),
            )
            .route("/v1/reviews/{id}/cancel", post(reviews::cancel::<Q>))
            .route(
                "/v1/admin/devices/{device}",
                put(provision::<Q>).delete(revoke::<Q>),
            )
            .route(
                "/v1/admin/devices/{device}/grants/{version}",
                delete(revoke_grant::<Q>),
            )
            .route(
                "/v1/admin/devices/{device}/grants/{version}/enrollment-token",
                put(replace_enrollment_token::<Q>),
            )
            .route(
                "/v1/admin/devices/{device}/workers",
                get(device_workers::<Q>),
            )
            .route(
                "/v1/admin/devices/{device}/execution-cleanup",
                post(confirm_fenced_cleanup::<Q>),
            )
            .route("/v1/devices/{device}/enroll", post(enroll::<Q>))
            .route("/v1/devices/{device}/setup-status", post(registry::report_setup::<Q>))
            .route("/v1/devices/{device}/claim", post(claim::<Q>))
            .route("/v1/devices/{device}/renew", post(renew::<Q>))
            .route("/v1/devices/{device}/complete", post(complete::<Q>))
            .route("/v1/devices/{device}/cleanup", post(confirm_cleanup::<Q>))
            .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
            .merge(review_snapshots::routes::<Q>())
            .merge(model_checkpoints::routes::<Q>())
            .merge(runtime_checkpoints::routes::<Q>())
            .merge(reviews::sessions::routes::<Q>())
            .merge(reviews::transcript::routes::<Q>())
            .layer(middleware::from_fn_with_state(
                self.clone(),
                workspace_origin::<Q>,
            ))
            .with_state(self.clone())
    }

    pub async fn reap_expired(&self) -> Result<usize, QueueError> {
        self.queue.reap_expired().await
    }

    pub async fn prune_model_checkpoints(&self) -> Result<(), sqlx::Error> {
        model_checkpoints::prune(self.reviews.pool()).await
    }

    pub async fn prune_runtime_checkpoints(&self) -> Result<(), sqlx::Error> {
        runtime_checkpoints::prune(self.reviews.pool()).await
    }

    pub async fn prune_review_sessions(&self) -> Result<(), sqlx::Error> {
        reviews::sessions::prune(self.reviews.pool()).await
    }

    pub async fn advance_implementation_group_plans(&self) -> Result<(), &'static str> {
        implementation_tasks::group_plan::advance(self)
            .await
            .map_err(|_| "could not advance implementation group plans")
    }

    pub async fn advance_reviews(&self) -> Result<(), &'static str> {
        let advanced = self.reviews.advance(&self.queue).await;
        budget::resume_holds(self.reviews.pool(), &self.queue)
            .await
            .map_err(|_| "could not resume budget holds")?;
        advanced.map_err(|_| "could not advance reviews")
    }
}

impl<Q> Central<Q> {
    fn admin(&self, headers: &HeaderMap) -> Result<(), ApiError> {
        if bool::from(bearer(headers)?.ct_eq(&self.admin)) {
            Ok(())
        } else {
            Err(ApiError::Unauthorized)
        }
    }

    fn require_device_grant_manager(&self, headers: &HeaderMap) -> Result<(), ApiError> {
        if self.workspace_principal(headers)?.can_manage_device_grants() {
            Ok(())
        } else {
            Err(ApiError::Unauthorized)
        }
    }

    fn require_model_manager(&self, headers: &HeaderMap) -> Result<(), ApiError> {
        if self.workspace_principal(headers)?.can_manage_model_settings() {
            Ok(())
        } else {
            Err(ApiError::Unauthorized)
        }
    }

    fn workspace_access(&self, headers: &HeaderMap) -> Result<WorkspaceAccess, ApiError> {
        self.workspace_principal(headers)
            .map(|principal| match principal {
                WorkspacePrincipal::AdministratorToken => WorkspaceAccess::Administrator,
                WorkspacePrincipal::OperatorToken | WorkspacePrincipal::Account(_) => {
                    WorkspaceAccess::Operator
                }
            })
    }

    fn workspace_principal(&self, headers: &HeaderMap) -> Result<WorkspacePrincipal, ApiError> {
        if !headers.contains_key(AUTHORIZATION) {
            return self
                .workspace_ui
                .as_ref()
                .and_then(|ui| ui.oidc.as_ref())
                .and_then(|oidc| oidc.operator(headers))
                .map(WorkspacePrincipal::Account)
                .ok_or(ApiError::Unauthorized);
        }
        let token = bearer(headers)?;
        if bool::from(token.ct_eq(&self.admin)) {
            Ok(WorkspacePrincipal::AdministratorToken)
        } else if self
            .workspace_ui
            .as_ref()
            .is_some_and(|ui| ui.accepts(&token))
        {
            Ok(WorkspacePrincipal::OperatorToken)
        } else {
            Err(ApiError::Unauthorized)
        }
    }

    fn privileged(&self, token: &[u8; 32]) -> bool {
        bool::from(token.ct_eq(&self.admin))
            || self.implementation_executors.contains(token)
            || self
                .workspace_ui
                .as_ref()
                .is_some_and(|ui| ui.accepts(token))
    }

    fn device_token(&self, headers: &HeaderMap) -> Result<[u8; 32], ApiError> {
        let token = bearer(headers)?;
        if self.privileged(&token) {
            Err(ApiError::Unauthorized)
        } else {
            Ok(token)
        }
    }
}

async fn workspace_origin<Q>(
    State(central): State<Central<Q>>,
    request: Request,
    next: Next,
) -> Reply
where
    Q: Send + Sync,
{
    if !request.method().is_safe()
        && !request.headers().contains_key(AUTHORIZATION)
        && let Some(oidc) = central
            .workspace_ui
            .as_ref()
            .and_then(|ui| ui.oidc.as_ref())
        && oidc.operator(request.headers()).is_some()
        && !oidc.same_origin(request.headers())
    {
        return Err(ApiError::Unauthorized);
    }
    Ok(next.run(request).await)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkspaceAccess {
    Administrator,
    Operator,
}

enum WorkspacePrincipal {
    AdministratorToken,
    OperatorToken,
    Account(std::sync::Arc<workspace_auth::OperatorIdentity>),
}

impl WorkspacePrincipal {
    fn can_manage_model_settings(&self) -> bool {
        match self {
            Self::AdministratorToken => true,
            Self::OperatorToken => false,
            Self::Account(identity) => identity.can_manage_model_settings,
        }
    }

    fn can_manage_device_grants(&self) -> bool {
        match self {
            Self::AdministratorToken => true,
            Self::OperatorToken => false,
            Self::Account(identity) => identity.can_manage_device_grants,
        }
    }

    fn activity_actor(&self) -> serde_json::Value {
        let mut actor = self.public_profile();
        if let Self::Account(identity) = self {
            actor["accountKey"] = serde_json::json!(identity.key);
        }
        actor
    }

    fn public_profile(&self) -> serde_json::Value {
        match self {
            Self::Account(identity) => serde_json::json!({"kind":"account", "name":identity.name}),
            Self::AdministratorToken => serde_json::json!({"kind":"administrator_token"}),
            Self::OperatorToken => serde_json::json!({"kind":"operator_token"}),
        }
    }
}

#[derive(Deserialize)]
struct Register {
    enrollment_token: String,
    #[serde(flatten)]
    grant: DeviceGrant,
}

#[derive(Deserialize)]
struct Enrollment {
    credential: String,
}

#[derive(Deserialize)]
struct EnrollmentToken {
    enrollment_token: String,
}

#[derive(Deserialize)]
struct Worker {
    worker: String,
    profiles: Vec<String>,
    capacity: i32,
    #[serde(default)]
    profile_capabilities: BTreeMap<String, Vec<String>>,
}

impl Worker {
    fn validate(&self) -> Result<(), ApiError> {
        check_identifier(&self.worker)?;
        check_names(&self.profiles)?;
        check_capacity(self.capacity)?;
        for (profile, capabilities) in &self.profile_capabilities {
            let distinct = capabilities.iter().collect::<BTreeSet<_>>();
            if !self.profiles.contains(profile)
                || capabilities.len() > 32
                || distinct.len() != capabilities.len()
                || !capabilities.iter().all(|name| valid_capability(name))
            {
                return Err(ApiError::Invalid("invalid worker profile capabilities"));
            }
        }
        Ok(())
    }
}

#[derive(Serialize)]
struct Assignment {
    #[serde(flatten)]
    lease: Lease,
    lease_for_ms: u64,
}

#[derive(Deserialize)]
struct Report {
    key: LeaseKey,
    result: Completion,
}

#[derive(Deserialize)]
struct Cursor {
    #[serde(default)]
    after: i64,
}

async fn provision<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(mut request): Json<Register>,
) -> Reply {
    central.require_device_grant_manager(&headers)?;
    check_identifier(&device)?;
    check_names(&request.grant.projects)?;
    check_names(&request.grant.profiles)?;
    check_capacity(request.grant.capacity)?;
    let token = enrollment_token(&central, &request.enrollment_token)?;
    request.grant.projects.sort_unstable();
    request.grant.projects.dedup();
    request.grant.profiles.sort_unstable();
    request.grant.profiles.dedup();
    let created = central
        .registry
        .provision(&device, &token, &request.grant)
        .await?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::NO_CONTENT
    };
    Ok(status.into_response())
}

fn enrollment_token<Q>(central: &Central<Q>, token: &str) -> Result<[u8; 32], ApiError> {
    let token = digest(token).ok_or(ApiError::Invalid("invalid enrollment token"))?;
    if central.privileged(&token) {
        return Err(ApiError::Invalid(
            "enrollment token must differ from privileged tokens",
        ));
    }
    Ok(token)
}

async fn replace_enrollment_token<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((device, version)): Path<(String, i32)>,
    headers: HeaderMap,
    Json(request): Json<EnrollmentToken>,
) -> Reply {
    central.require_device_grant_manager(&headers)?;
    check_identifier(&device)?;
    if version <= 0 {
        return Err(ApiError::Invalid("invalid Device grant version"));
    }
    let token = enrollment_token(&central, &request.enrollment_token)?;
    central
        .registry
        .replace_enrollment_token(&device, version, &token)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn revoke<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.admin(&headers)?;
    revoke_device(&central, &device, None).await
}

async fn revoke_grant<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((device, version)): Path<(String, i32)>,
    headers: HeaderMap,
) -> Reply {
    central.require_device_grant_manager(&headers)?;
    revoke_device(&central, &device, Some(version)).await
}

async fn revoke_device<Q: Queue + Clone>(
    central: &Central<Q>,
    device: &str,
    expected_grant_version: Option<i32>,
) -> Reply {
    check_identifier(device)?;
    if let Some(revocation) = central
        .registry
        .begin_revocation(device, expected_grant_version)
        .await?
    {
        central.queue.release_device(device).await?;
        revocation.commit().await?;
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn enroll<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(request): Json<Enrollment>,
) -> Reply {
    let token = central.device_token(&headers)?;
    check_identifier(&device)?;
    let credential =
        digest(&request.credential).ok_or(ApiError::Invalid("invalid Device credential"))?;
    if central.privileged(&credential) {
        return Err(ApiError::Unauthorized);
    }
    central
        .registry
        .enroll(&device, &token, &credential)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn device_workers<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&device)?;
    Ok(Json(central.registry.workers(&device).await?).into_response())
}

async fn claim<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(mut worker): Json<Worker>,
) -> Reply {
    let mut access = central
        .registry
        .authorize(&device, &central.device_token(&headers)?)
        .await?;
    worker.validate()?;
    worker
        .profiles
        .retain(|profile| access.grant.profiles.contains(profile));
    worker
        .profile_capabilities
        .retain(|profile, _| worker.profiles.contains(profile));
    for profile in &worker.profiles {
        worker
            .profile_capabilities
            .entry(profile.clone())
            .or_default()
            .sort_unstable();
    }
    let (admission, slots, resources) = central.execution_admission().await?;
    access
        .record_worker(&device, &worker.worker, &worker.profile_capabilities, worker.capacity)
        .await?;
    if slots.shared_remaining == 0 {
        access.commit().await?;
        admission.commit().await?;
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let mut profiles = worker
        .profiles
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    let uses_broker = |profile: &str| {
        worker.profile_capabilities.get(profile)
            .is_some_and(|capabilities| registry::uses_model_broker(capabilities))
    };
    if profiles.iter().any(|profile| uses_broker(profile))
        && access.model_check_blocks_claim(&device).await?
    {
        profiles.retain(|profile| !uses_broker(profile));
    }
    let weights = central.execution_resource_policy.as_ref().map(|policy| {
        profiles
            .iter()
            .filter_map(|profile| {
                let cost = *policy.device(&device)?.get(*profile)?;
                resources.filter(|remaining| execution_resources::fits(cost, *remaining))?;
                Some(((*profile).to_owned(), cost))
            })
            .collect::<BTreeMap<_, _>>()
    });
    if let Some(weights) = &weights {
        profiles.retain(|profile| weights.contains_key(*profile));
    }
    let projects = access
        .grant
        .projects
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    let request = Claim {
        device: &device,
        worker: &worker.worker,
        capacity: i64::from(worker.capacity.min(access.grant.capacity)),
        projects: &projects,
        profiles: &profiles,
        profile_capabilities: &worker.profile_capabilities,
        ttl: central.ttl,
    };
    let lease = match &weights {
        _ if profiles.is_empty() => None,
        Some(weights) => central.queue.claim_with_resources(request, weights).await?,
        None => central.queue.claim(request).await?,
    };
    access.commit().await?;
    admission.commit().await?;
    Ok(match lease {
        Some(lease) => Json(Assignment {
            lease,
            lease_for_ms: central.ttl.as_millis() as u64,
        })
        .into_response(),
        None => StatusCode::NO_CONTENT.into_response(),
    })
}

async fn renew<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(key): Json<LeaseKey>,
) -> Reply {
    let mut access = central
        .registry
        .authorize(&device, &central.device_token(&headers)?)
        .await?;
    check_lease(&device, &key)?;
    if !central.queue.renew(&key, central.ttl).await? {
        return Err(ApiError::Conflict);
    }
    access.renew_worker(&device, &key.worker).await?;
    access.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn complete<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(report): Json<Report>,
) -> Reply {
    let access = central
        .registry
        .authorize(&device, &central.device_token(&headers)?)
        .await?;
    check_lease(&device, &report.key)?;
    if let Completion::Blocked(output) = &report.result {
        budget::validate_hold(output)?;
    }
    let completed = central.queue.complete(&report.key, &report.result).await?;
    drop(access);
    if completed {
        runtime_checkpoints::trace::export(&central, &report.key, &report.result).await;
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn confirm_cleanup<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(key): Json<LeaseKey>,
) -> Reply {
    let _access = central
        .registry
        .authorize(&device, &central.device_token(&headers)?)
        .await?;
    if device != key.device {
        return Ok(StatusCode::GONE.into_response());
    }
    check_lease(&device, &key)?;
    confirm_attempt_cleanup(&central.queue, &key).await
}

async fn confirm_fenced_cleanup<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(key): Json<LeaseKey>,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&device)?;
    if device != key.device {
        return Ok(StatusCode::GONE.into_response());
    }
    check_lease(&device, &key)?;
    confirm_attempt_cleanup(&central.queue, &key).await
}

async fn confirm_attempt_cleanup<Q: Queue>(queue: &Q, key: &LeaseKey) -> Reply {
    let status = match queue.confirm_cleanup(key).await? {
        CleanupConfirmation::Confirmed => StatusCode::NO_CONTENT,
        CleanupConfirmation::Pending => return Err(ApiError::Conflict),
        CleanupConfirmation::Rejected => StatusCode::GONE,
    };
    Ok(status.into_response())
}

async fn submit<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Json(job): Json<Job>,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&job.id)?;
    if job.id.starts_with(reviews::CHILD_PREFIX) {
        return Err(ApiError::Invalid("job ID is reserved for review workflows"));
    }
    if job
        .id
        .starts_with(implementation_tasks::group_plan::JOB_PREFIX)
    {
        return Err(ApiError::Invalid(
            "job ID is reserved for implementation group planning",
        ));
    }
    check_identifier(&job.project)?;
    check_identifier(&job.profile)?;
    if !(1..=32).contains(&job.max_attempts) {
        return Err(ApiError::Invalid("max_attempts must be between 1 and 32"));
    }
    let created = central.queue.submit(&job).await?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(serde_json::json!({"id":job.id}))).into_response())
}

async fn inspect<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(job): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&job)?;
    let snapshot = central
        .queue
        .inspect(&job)
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(Json(snapshot).into_response())
}

async fn events<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(job): Path<String>,
    Query(cursor): Query<Cursor>,
    headers: HeaderMap,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&job)?;
    if cursor.after < 0 {
        return Err(ApiError::Invalid("event cursor must be nonnegative"));
    }
    Ok(Json(central.queue.events(&job, cursor.after).await?).into_response())
}

async fn cancel<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(job): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.admin(&headers)?;
    check_identifier(&job)?;
    if job.starts_with(reviews::CHILD_PREFIX) {
        return Err(ApiError::Invalid("cancel the parent review workflow"));
    }
    if job.starts_with(implementation_tasks::group_plan::JOB_PREFIX) {
        return Err(ApiError::Invalid(
            "cancel the parent implementation task group",
        ));
    }
    if !central.queue.cancel(&job).await? {
        use pika_pi_queue::JobState;
        let snapshot = central
            .queue
            .inspect(&job)
            .await?
            .ok_or(ApiError::NotFound)?;
        if snapshot.state != JobState::Cancelled {
            return Err(ApiError::Conflict);
        }
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn digest(token: &str) -> Option<[u8; 32]> {
    let mut bytes = [0; 32];
    hex::decode_to_slice(token, &mut bytes).ok()?;
    Some(Sha256::digest(bytes).into())
}

fn bearer(headers: &HeaderMap) -> Result<[u8; 32], ApiError> {
    headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .and_then(digest)
        .ok_or(ApiError::Unauthorized)
}

fn check_identifier(id: &str) -> Result<(), ApiError> {
    if !(1..=128).contains(&id.len())
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        || matches!(id, "." | "..")
    {
        return Err(ApiError::Invalid("invalid identifier"));
    }
    Ok(())
}

fn check_names(names: &[String]) -> Result<(), ApiError> {
    if !(1..=128).contains(&names.len()) {
        return Err(ApiError::Invalid("expected between 1 and 128 identifiers"));
    }
    names.iter().try_for_each(|name| check_identifier(name))
}

fn check_capacity(capacity: i32) -> Result<(), ApiError> {
    if !(1..=256).contains(&capacity) {
        return Err(ApiError::Invalid("capacity must be between 1 and 256"));
    }
    Ok(())
}

fn check_lease(device: &str, key: &LeaseKey) -> Result<(), ApiError> {
    if device != key.device {
        return Err(ApiError::Unauthorized);
    }
    if key.generation < 1 {
        return Err(ApiError::Invalid("lease generation must be positive"));
    }
    check_identifier(&key.job)?;
    check_identifier(&key.worker)
}

#[derive(Debug)]
enum ApiError {
    Invalid(&'static str),
    OidcUnavailable,
    ImplementationExecutorUnavailable,
    Unauthorized,
    ReviewSwarmForbidden,
    NotFound,
    Conflict,
    DeviceGrantChanged,
    DeviceEnrollmentClosed,
    ModelRateMissing,
    IssueDependencyCycle,
    IssueDuplicateConflict(&'static str),
    IssueTemplateNameConflict,
    CheckpointCapacity,
    BudgetExceeded(i64),
    Storage,
}

impl From<QueueError> for ApiError {
    fn from(error: QueueError) -> Self {
        match error {
            QueueError::Conflict => Self::Conflict,
            QueueError::Invalid(message) => Self::Invalid(message),
            QueueError::Storage(_) => Self::Storage,
        }
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(_: sqlx::Error) -> Self {
        Self::Storage
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::Invalid(message) => (StatusCode::BAD_REQUEST, message),
            Self::OidcUnavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "operator sign-in unavailable",
            ),
            Self::ImplementationExecutorUnavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "no implementation executor is configured for this project",
            ),
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "invalid credentials"),
            Self::ReviewSwarmForbidden => (
                StatusCode::FORBIDDEN,
                "review swarm is unavailable for this project",
            ),
            Self::NotFound => (StatusCode::NOT_FOUND, "record not found"),
            Self::Conflict => (StatusCode::CONFLICT, "request conflicts with stored state"),
            Self::IssueDependencyCycle => (
                StatusCode::CONFLICT,
                "This link would create a circular issue dependency.",
            ),
            Self::IssueDuplicateConflict(message) => (StatusCode::CONFLICT, message),
            Self::IssueTemplateNameConflict => (
                StatusCode::CONFLICT,
                "An issue template with this name already exists in the project.",
            ),
            Self::DeviceGrantChanged => (
                StatusCode::PRECONDITION_FAILED,
                "Device grant changed. Refresh Devices and try again.",
            ),
            Self::DeviceEnrollmentClosed => (
                StatusCode::CONFLICT,
                "Only Devices awaiting enrollment can receive a replacement token.",
            ),
            Self::ModelRateMissing => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({
                        "code": "model_rate_missing",
                        "error": "No rate is registered for the configured model version.",
                    })),
                )
                    .into_response();
            }
            Self::CheckpointCapacity => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "review job reached its model checkpoint capacity",
            ),
            Self::BudgetExceeded(amount) => {
                return (
                    StatusCode::PAYMENT_REQUIRED,
                    Json(serde_json::json!({
                        "error":"project budget cannot reserve this model request",
                        "requiredNanoUsd":amount.to_string(),
                    })),
                )
                    .into_response();
            }
            Self::Storage => (
                StatusCode::SERVICE_UNAVAILABLE,
                "central storage unavailable",
            ),
        };
        (status, Json(serde_json::json!({"error":message}))).into_response()
    }
}
