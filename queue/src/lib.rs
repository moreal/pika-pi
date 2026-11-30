mod postgres;

use std::{collections::BTreeMap, error::Error, fmt, future::Future, time::Duration};

pub use postgres::PgQueue;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Job {
    pub id: String,
    pub project: String,
    pub profile: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub required_capabilities: Vec<String>,
    pub input: Value,
    pub max_attempts: i32,
}

#[derive(Clone, Copy, Debug)]
pub struct Claim<'a> {
    pub device: &'a str,
    pub worker: &'a str,
    pub capacity: i64,
    pub projects: &'a [&'a str],
    pub profiles: &'a [&'a str],
    pub profile_capabilities: &'a BTreeMap<String, Vec<String>>,
    pub ttl: Duration,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionResources {
    pub cpu_percent: i64,
    pub memory_bytes: i64,
    pub max_processes: i64,
}

pub fn valid_capability(name: &str) -> bool {
    name.len() <= 64
        && name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && name.split('.').all(|segment| {
            segment
                .as_bytes()
                .first()
                .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
                && segment.bytes().all(|byte| {
                    byte.is_ascii_lowercase()
                        || byte.is_ascii_digit()
                        || matches!(byte, b'-' | b'_')
                })
        })
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct LeaseKey {
    pub job: String,
    pub generation: i32,
    pub device: String,
    pub worker: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Lease {
    pub job: Job,
    pub key: LeaseKey,
}

pub struct LockedLease<G> {
    pub project: String,
    pub profile: String,
    pub required_capabilities: Vec<String>,
    _guard: G,
}

impl<G> LockedLease<G> {
    pub fn new(project: String, profile: String, guard: G) -> Self {
        Self {
            project,
            profile,
            required_capabilities: Vec::new(),
            _guard: guard,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum JobState {
    Queued,
    Leased,
    Blocked,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptState {
    Leased,
    Blocked,
    Succeeded,
    Failed,
    Cancelled,
    Expired,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Attempt {
    pub key: LeaseKey,
    pub state: AttemptState,
    pub output: Option<Value>,
    pub started_at_ms: i64,
    pub expires_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub resumed_at_ms: Option<i64>,
    pub cleanup_confirmed_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct JobSnapshot {
    pub job: Job,
    pub state: JobState,
    pub attempts: Vec<Attempt>,
    pub submitted_at_ms: i64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct BlockedJob {
    pub project: String,
    pub key: LeaseKey,
    pub output: Value,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "state", content = "output", rename_all = "snake_case")]
pub enum Completion {
    Blocked(Value),
    Succeeded(Value),
    Failed(Value),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CleanupConfirmation {
    Confirmed,
    Pending,
    Rejected,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Event {
    pub cursor: i64,
    pub generation: i32,
    pub kind: String,
}

#[derive(Debug)]
pub enum QueueError {
    Conflict,
    Invalid(&'static str),
    Storage(Box<dyn Error + Send + Sync>),
}

impl fmt::Display for QueueError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict => write!(output, "queue request conflicts with stored state"),
            Self::Invalid(message) => write!(output, "{message}"),
            Self::Storage(error) => write!(output, "queue storage error: {error}"),
        }
    }
}

impl Error for QueueError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Storage(error) => Some(error.as_ref()),
            Self::Conflict | Self::Invalid(_) => None,
        }
    }
}

pub trait Queue: Send + Sync {
    type LeaseGuard: Send;

    fn lock_live_lease(
        &self,
        key: &LeaseKey,
    ) -> impl Future<Output = Result<Option<LockedLease<Self::LeaseGuard>>, QueueError>> + Send;

    fn submit(&self, job: &Job) -> impl Future<Output = Result<bool, QueueError>> + Send;
    fn inspect(
        &self,
        job: &str,
    ) -> impl Future<Output = Result<Option<JobSnapshot>, QueueError>> + Send;
    fn claim(
        &self,
        worker: Claim<'_>,
    ) -> impl Future<Output = Result<Option<Lease>, QueueError>> + Send;
    fn claim_with_resources(
        &self,
        _worker: Claim<'_>,
        _profile_resources: &BTreeMap<String, ExecutionResources>,
    ) -> impl Future<Output = Result<Option<Lease>, QueueError>> + Send {
        async {
            Err(QueueError::Invalid(
                "queue backend lacks resource accounting",
            ))
        }
    }
    fn occupied_resources(
        &self,
    ) -> impl Future<Output = Result<Option<ExecutionResources>, QueueError>> + Send {
        async {
            Err(QueueError::Invalid(
                "queue backend lacks resource accounting",
            ))
        }
    }
    fn occupied_slots(&self) -> impl Future<Output = Result<i64, QueueError>> + Send;
    fn live_occupied_slots(&self) -> impl Future<Output = Result<Option<i64>, QueueError>> + Send {
        async { Ok(None) }
    }
    fn active_workers(
        &self,
        devices: &[&str],
        project: &str,
    ) -> impl Future<Output = Result<Vec<(String, String, bool)>, QueueError>> + Send;
    fn renew(
        &self,
        key: &LeaseKey,
        ttl: Duration,
    ) -> impl Future<Output = Result<bool, QueueError>> + Send;
    fn complete(
        &self,
        key: &LeaseKey,
        result: &Completion,
    ) -> impl Future<Output = Result<bool, QueueError>> + Send;
    fn resume(&self, key: &LeaseKey) -> impl Future<Output = Result<bool, QueueError>> + Send;
    fn blocked(
        &self,
        after: &str,
        limit: i64,
    ) -> impl Future<Output = Result<Vec<BlockedJob>, QueueError>> + Send;
    fn cancel(&self, job: &str) -> impl Future<Output = Result<bool, QueueError>> + Send;
    /// Records cleanup of a matching cancelled or expired attempt, preserving the first timestamp.
    /// A matching leased attempt is pending until the queue transitions it. Other attempts are rejected.
    fn confirm_cleanup(
        &self,
        key: &LeaseKey,
    ) -> impl Future<Output = Result<CleanupConfirmation, QueueError>> + Send;
    fn release_device(
        &self,
        device: &str,
    ) -> impl Future<Output = Result<usize, QueueError>> + Send;
    fn reap_expired(&self) -> impl Future<Output = Result<usize, QueueError>> + Send;
    fn events(
        &self,
        job: &str,
        after: i64,
    ) -> impl Future<Output = Result<Vec<Event>, QueueError>> + Send;
}
