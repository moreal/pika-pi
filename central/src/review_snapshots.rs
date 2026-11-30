use std::{collections::HashMap, sync::OnceLock};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{post, put},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use pika_pi_queue::{LeaseKey, Queue};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgExecutor};

use crate::{ApiError, Central, Reply, check_identifier, check_lease};

pub(crate) const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u32,
    revision: String,
    files: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(tag = "mode", deny_unknown_fields)]
enum Entry {
    #[serde(rename = "100644", alias = "100755")]
    Blob {
        path: String,
        #[serde(rename = "contentBase64")]
        content: String,
    },
    #[serde(rename = "120000")]
    Symlink {
        path: String,
        #[serde(rename = "contentBase64")]
        content: String,
    },
    #[serde(rename = "160000")]
    Gitlink {
        path: String,
        #[serde(rename = "objectId")]
        object_id: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, remote = "LeaseKey")]
struct LeaseKeyFields {
    job: String,
    generation: i32,
    device: String,
    worker: String,
}

#[derive(Deserialize)]
#[serde(transparent)]
struct DownloadLease(#[serde(with = "LeaseKeyFields")] LeaseKey);

pub fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/projects/{project}/review-snapshots/{sha256}",
            put(upload::<Q>).layer(DefaultBodyLimit::max(MAX_SNAPSHOT_BYTES)),
        )
        .route(
            "/v1/devices/{device}/review-snapshots/{sha256}",
            post(download::<Q>),
        )
}

pub fn is_full_revision(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && is_lower_hex(value)
}

fn is_lower_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn check_digest(value: &str) -> Result<(), ApiError> {
    if value.len() != 64 || !is_lower_hex(value) {
        return Err(ApiError::Invalid("invalid review snapshot SHA-256"));
    }
    Ok(())
}

impl Manifest {
    fn validate(&self) -> Result<(), ApiError> {
        if self.version != 1 || !is_full_revision(&self.revision) {
            return Err(ApiError::Invalid(
                "invalid review snapshot version or revision",
            ));
        }
        let mut paths = Vec::with_capacity(self.files.len());
        for entry in &self.files {
            let path = match entry {
                Entry::Blob { path, content } | Entry::Symlink { path, content } => {
                    STANDARD
                        .decode(content)
                        .map_err(|_| ApiError::Invalid("invalid review snapshot blob"))?;
                    path
                }
                Entry::Gitlink { path, object_id } => {
                    if object_id.len() != self.revision.len() || !is_lower_hex(object_id) {
                        return Err(ApiError::Invalid(
                            "invalid review snapshot Gitlink object ID",
                        ));
                    }
                    path
                }
            };
            if path.contains(['\\', '\0'])
                || path.split('/').any(|component| {
                    matches!(component, "" | "." | "..") || component.eq_ignore_ascii_case(".git")
                })
            {
                return Err(ApiError::Invalid("invalid review snapshot path"));
            }
            paths.push(path.as_str());
        }
        paths.sort_unstable_by(|left, right| left.split('/').cmp(right.split('/')));
        if paths.windows(2).any(|pair| {
            pair[1]
                .strip_prefix(pair[0])
                .is_some_and(|suffix| suffix.is_empty() || suffix.starts_with('/'))
        }) {
            return Err(ApiError::Invalid(
                "duplicate or overlapping review snapshot paths",
            ));
        }
        Ok(())
    }
}

pub(crate) struct ValidatedSnapshot<'a> {
    sha256: &'a str,
    content: &'a [u8],
    revision: String,
}

impl<'a> ValidatedSnapshot<'a> {
    pub(crate) fn new(sha256: &'a str, content: &'a [u8]) -> Result<Self, ApiError> {
        check_digest(sha256)?;
        if content.len() > MAX_SNAPSHOT_BYTES {
            return Err(ApiError::Invalid("review snapshot exceeds 32 MiB"));
        }
        if hex::encode(Sha256::digest(content)) != sha256 {
            return Err(ApiError::Invalid(
                "review snapshot does not match its SHA-256",
            ));
        }
        let manifest: Manifest = serde_json::from_slice(content)
            .map_err(|_| ApiError::Invalid("invalid review snapshot manifest"))?;
        manifest.validate()?;
        Ok(Self {
            sha256,
            content,
            revision: manifest.revision,
        })
    }

    pub(crate) fn revision(&self) -> &str {
        &self.revision
    }
}

pub(crate) async fn require_snapshot(
    executor: impl PgExecutor<'_>,
    project: &str,
    revision: &str,
    sha256: &str,
) -> Result<(), ApiError> {
    check_digest(sha256)?;
    let exists = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM pika_review_snapshots WHERE project = $1 AND sha256 = $2 AND revision = $3)",
    )
    .bind(project)
    .bind(sha256)
    .bind(revision)
    .fetch_one(executor)
    .await?;
    if !exists {
        return Err(ApiError::NotFound);
    }
    Ok(())
}

const LINE_STRIDE: usize = 256;

pub(crate) struct SnapshotLines(HashMap<String, SnapshotFile>);

struct SnapshotFile {
    base64: String,
    text: OnceLock<Option<IndexedText>>,
}

struct IndexedText {
    content: String,
    offsets: Vec<usize>,
}

impl SnapshotLines {
    pub(crate) async fn load(
        db: &mut PgConnection,
        project: &str,
        revision: &str,
        digest: &str,
    ) -> Result<Self, ApiError> {
        let bytes: Vec<u8> = sqlx::query_scalar(
            "SELECT content FROM pika_review_snapshots WHERE project = $1 AND revision = $2 AND sha256 = $3",
        )
        .bind(project)
        .bind(revision)
        .bind(digest)
        .fetch_one(db)
        .await?;
        Self::from_manifest(&bytes)
    }

    fn from_manifest(bytes: &[u8]) -> Result<Self, ApiError> {
        let manifest: Manifest = serde_json::from_slice(bytes).map_err(|_| ApiError::Storage)?;
        Ok(Self(
            manifest
                .files
                .into_iter()
                .filter_map(|entry| match entry {
                    Entry::Blob { path, content } => Some((
                        path,
                        SnapshotFile {
                            base64: content,
                            text: OnceLock::new(),
                        },
                    )),
                    _ => None,
                })
                .collect(),
        ))
    }

    pub(crate) fn line(&self, path: &str, number: u32) -> Option<&str> {
        let index = number.checked_sub(1)? as usize;
        let file = self.0.get(path)?;
        let text = file
            .text
            .get_or_init(|| IndexedText::decode(&file.base64))
            .as_ref()?;
        let start = *text.offsets.get(index / LINE_STRIDE)?;
        text.content[start..].lines().nth(index % LINE_STRIDE)
    }
}

impl IndexedText {
    fn decode(base64: &str) -> Option<Self> {
        let bytes = STANDARD.decode(base64).ok()?;
        let content = String::from_utf8(bytes).ok()?;
        if content.contains('\0') {
            return None;
        }
        let offsets = std::iter::once(0)
            .chain(
                content
                    .match_indices('\n')
                    .skip(LINE_STRIDE - 1)
                    .step_by(LINE_STRIDE)
                    .map(|(i, _)| i + 1),
            )
            .collect();
        Some(Self { content, offsets })
    }
}

pub(crate) async fn store(
    connection: &mut PgConnection,
    project: &str,
    snapshot: &ValidatedSnapshot<'_>,
) -> Result<bool, ApiError> {
    let inserted = sqlx::query(
        "INSERT INTO pika_review_snapshots (project, sha256, revision, content) VALUES ($1, $2, $3, $4)
         ON CONFLICT (project, sha256) DO NOTHING",
    )
    .bind(project)
    .bind(snapshot.sha256)
    .bind(snapshot.revision())
    .bind(snapshot.content)
    .execute(&mut *connection)
    .await?
    .rows_affected()
        == 1;
    if inserted {
        return Ok(true);
    }

    let same = sqlx::query_scalar::<_, bool>(
        "SELECT revision = $3 AND content = $4 FROM pika_review_snapshots WHERE project = $1 AND sha256 = $2",
    )
    .bind(project)
    .bind(snapshot.sha256)
    .bind(snapshot.revision())
    .bind(snapshot.content)
    .fetch_one(connection)
    .await?;
    if !same {
        return Err(ApiError::Conflict);
    }
    Ok(false)
}

async fn upload<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((project, sha256)): Path<(String, String)>,
    request: Request,
) -> Reply {
    central.admin(request.headers())?;
    check_identifier(&project)?;
    check_digest(&sha256)?;
    let content = match Bytes::from_request(request, &central).await {
        Ok(content) => content,
        Err(rejection) => return Ok(rejection.into_response()),
    };
    let snapshot = ValidatedSnapshot::new(&sha256, &content)?;
    let mut connection = central.reviews.pool().acquire().await?;
    let inserted = store(&mut connection, &project, &snapshot).await?;
    Ok(if inserted {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    }
    .into_response())
}

async fn download<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((device, sha256)): Path<(String, String)>,
    headers: HeaderMap,
    Json(DownloadLease(key)): Json<DownloadLease>,
) -> Reply {
    let access = central
        .registry
        .authorize(&device, &central.device_token(&headers)?)
        .await?;
    check_lease(&device, &key)?;
    check_digest(&sha256)?;

    let job = central.queue.inspect(&key.job).await?.map(|row| row.job);
    let mut db = central.reviews.pool().acquire().await?;
    let lease = central
        .queue
        .lock_live_lease(&key)
        .await?
        .ok_or(ApiError::Conflict)?;
    let allowed = access.grant.projects.contains(&lease.project)
        && access.grant.profiles.contains(&lease.profile)
        && job.is_some_and(|job| {
            job.project == lease.project
                && job.profile == lease.profile
                && job.input["sourceSnapshotSha256"] == sha256
        });
    if !allowed {
        return Err(ApiError::Unauthorized);
    }

    let content = sqlx::query_scalar::<_, Vec<u8>>(
        "SELECT content FROM pika_review_snapshots WHERE project = $1 AND sha256 = $2",
    )
    .bind(&lease.project)
    .bind(&sha256)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        content,
    )
        .into_response())
}
